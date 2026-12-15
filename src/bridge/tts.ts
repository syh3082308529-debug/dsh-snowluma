/**
 * 文本转语音（TTS）。
 *
 * 目前两种后端：
 * - `sapi`：Windows 自带语音（离线、零依赖），默认音色 Microsoft Huihui Desktop；
 * - `http`：任意 OpenAI 兼容的 `/audio/speech` 接口（Fish Audio、SiliconFlow、自建 GPT-SoVITS 网关等），
 *   想换「鲸鱼娘」这类二创音色就靠它。
 *
 * 输出给 OneBot 的 `record` 段用 base64，SnowLuma 会自行转码成 QQ 语音格式。
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

/** TTS 配置。 */
export interface TtsConfig {
  provider: 'sapi' | 'edge' | 'http' | 'baidu' | 'gptsovits';
  /** sapi 音色名（完整名，如 "Microsoft Huihui Desktop"）/ edge 音色名（如 zh-CN-XiaoyiNeural）。 */
  voiceName: string;
  /** http 模式：接口基址，默认 https://api.openai.com/v1。 */
  apiBase: string;
  apiKey: string;
  /** http 模式：模型 id。 */
  apiModel: string;
  /** http 模式：音色/voice id。 */
  apiVoice: string;
  /** 单次语音最大字符数（超出截断）。 */
  maxChars: number;
  /** gptsovits：参考音频路径（3~10 秒干净人声）。 */
  refAudio: string;
  /** gptsovits：参考音频对应的文本。 */
  refText: string;
  /** gptsovits：参考/合成语言（zh/en/ja/ko/yue）。 */
  lang: string;
  /** edge 语速/音高（如 +15% / -2Hz）。 */
  rate: string;
  pitch: string;
}

/** 合成结果。 */
export interface TtsResult {
  data: Uint8Array;
  mediaType: string;
}

/** 把待朗读文本预处理：去掉表情包标记、空白压缩、截断。 */
export function normalizeSpeechText(text: string, maxChars: number): string {
  const cleaned = text
    .replace(/\[sticker:[^\]]*\]/gi, '')
    .replace(/\[voice:[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const limit = Math.max(1, maxChars);
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

/** Windows SAPI 合成（PowerShell 调 System.Speech）。 */
function synthesizeSapi(text: string, voiceName: string): Promise<TtsResult> {
  return new Promise((resolve, reject) => {
    void (async () => {
      let dir: string | undefined;
      try {
        dir = await mkdtemp(join(tmpdir(), 'dsh-tts-'));
        const wavPath = join(dir, 'out.wav');
        const script = [
          'Add-Type -AssemblyName System.Speech',
          '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
          'if ($env:DSH_TTS_VOICE) { try { $s.SelectVoice($env:DSH_TTS_VOICE) } catch {} }',
          '$s.SetOutputToWaveFile($env:DSH_TTS_OUT)',
          '$s.Speak($env:DSH_TTS_TEXT)',
          '$s.Dispose()',
        ].join('; ');
        await writeFile(join(dir, 'tts.ps1'), script, 'utf8');
        await new Promise<void>((done, fail) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(dir!, 'tts.ps1')],
            {
              timeout: 30_000,
              windowsHide: true,
              env: { ...process.env, DSH_TTS_TEXT: text, DSH_TTS_OUT: wavPath, DSH_TTS_VOICE: voiceName },
            },
            (error) => (error ? fail(error) : done()),
          );
        });
        const bytes = new Uint8Array(await readFile(wavPath));
        resolve({ data: bytes, mediaType: 'audio/wav' });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    })();
  });
}

/** OpenAI 兼容的 /audio/speech 合成。 */
async function synthesizeHttp(text: string, config: TtsConfig): Promise<TtsResult> {  const base = (config.apiBase || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const response = await fetch(`${base}/audio/speech`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.apiModel || 'tts-1',
      voice: config.apiVoice || 'alloy',
      input: text,
      response_format: 'mp3',
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`TTS HTTP ${response.status}: ${detail.slice(0, 200)}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { data: bytes, mediaType: 'audio/mpeg' };
}

/** 按配置合成一段语音。 */
export async function synthesize(text: string, config: TtsConfig): Promise<TtsResult> {
  const speech = normalizeSpeechText(text, config.maxChars);
  if (!speech) throw new Error('没有可朗读的文本');
  if (config.provider === 'http') return synthesizeHttp(speech, config);
  if (config.provider === 'edge') return synthesizeEdge(speech, config.voiceName, config.rate, config.pitch);
  if (config.provider === 'baidu') return synthesizeBaidu(speech);
  if (config.provider === 'gptsovits') {
    // 本地引擎可能没启动/正在重启：失败时退回百度音色，保证语音不哑
    try {
      return await synthesizeGptSovits(speech, config);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[dsh-snowluma] gptsovits 不可用，退回 baidu: ${detail.slice(0, 160)}`);
      return synthesizeBaidu(speech);
    }
  }
  return synthesizeSapi(speech, config.voiceName);
}

// ── GPT-SoVITS（本地零样本克隆：给参考音频就能用她的音色）──────
async function synthesizeGptSovits(text: string, config: TtsConfig): Promise<TtsResult> {
  const base = (config.apiBase || 'http://127.0.0.1:9880').replace(/\/+$/, '');
  const lang = config.lang || 'zh';
  const response = await fetch(`${base}/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      text_lang: lang,
      ref_audio_path: config.refAudio,
      prompt_text: config.refText,
      prompt_lang: lang,
      text_split_method: 'cut5',
      batch_size: 1,
      media_type: 'wav',
      streaming_mode: false,
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`GPT-SoVITS HTTP ${response.status}: ${detail.slice(0, 200)}`);
  }
  const mediaType = response.headers.get('content-type') ?? 'audio/wav';
  return { data: new Uint8Array(await response.arrayBuffer()), mediaType };
}

// ── 百度翻译 TTS（免 key，国内可用；音色比 Windows 自带自然）────
async function synthesizeBaidu(text: string): Promise<TtsResult> {
  const url = `https://fanyi.baidu.com/gettts?lan=zh&text=${encodeURIComponent(text)}&spd=5&source=web`;
  const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
  if (!response.ok) throw new Error(`baidu-tts HTTP ${response.status}`);
  const mediaType = response.headers.get('content-type') ?? '';
  if (!mediaType.includes('audio')) throw new Error(`baidu-tts 返回非音频: ${mediaType}`);
  return { data: new Uint8Array(await response.arrayBuffer()), mediaType: 'audio/mpeg' };
}

// ── Edge TTS（免费、自然，基于微软在线语音）────────────────────

const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_WIN_EPOCH = 11644473600;

/** 微软要求的反滥用 token：5 分钟一跳的 SHA-256。 */
function edgeSecMsGec(): string {
  let ticks = Math.floor(Date.now() / 1000) + EDGE_WIN_EPOCH;
  ticks -= ticks % 300;
  return createHash('sha256').update(`${ticks}${EDGE_TRUSTED_TOKEN}`).digest('hex').toUpperCase();
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Edge 在线语音合成（输出 mp3）。 */
export function synthesizeEdge(text: string, voice: string, rate = '+0%', pitch = '+0Hz'): Promise<TtsResult> {
  const connectionId = randomUUID().replace(/-/g, '');
  const url =
    'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1' +
    `?TrustedClientToken=${EDGE_TRUSTED_TOKEN}` +
    `&ConnectionId=${connectionId}` +
    `&Sec-MS-GEC=${edgeSecMsGec()}` +
    '&Sec-MS-GEC-Version=1-130.0.2849.68';

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const ws = new WebSocket(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      },
    });
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error('edge-tts 超时'));
    }, 25_000);
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      fn();
    };

    ws.on('open', () => {
      const stamp = new Date().toISOString();
      ws.send(
        `X-Timestamp:${stamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}',
      );
      const ssml =
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
        `<voice name='${escapeXml(voice || 'zh-CN-XiaoyiNeural')}'><prosody rate='${escapeXml(rate)}' pitch='${escapeXml(pitch)}'>${escapeXml(text)}</prosody></voice></speak>`;
      ws.send(
        `X-RequestId:${randomUUID().replace(/-/g, '')}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp}\r\nPath:ssml\r\n\r\n${ssml}`,
      );
    });

    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        if (data.toString().includes('Path:turn.end')) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          finish(() => resolve({ data: new Uint8Array(Buffer.concat(chunks)), mediaType: 'audio/mpeg' }));
        }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (buf.length < 2) return;
      const headerLength = buf.readUInt16BE(0);
      const audio = buf.subarray(2 + headerLength);
      if (audio.length > 0) chunks.push(Buffer.from(audio));
    });

    ws.on('error', (error) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))));
    ws.on('close', () => finish(() => reject(new Error('edge-tts 连接关闭但没拿到音频'))));
  });
}

