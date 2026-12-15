/**
 * 识图缓存：先把图落到 qqdp\识图，识别完这一轮再删掉，只留一条元信息。
 *
 * 目的：不把聊天图片无限堆在附件库里，也不让它们散落在临时目录；
 * 需要时还能在 index.jsonl 里查到「谁在什么时候发过一张什么图」。
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile, appendFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface VisionMeta {
  /** private / group。 */
  scope?: string;
  /** 群号或对方 QQ。 */
  peerId?: string;
  /** 发送者 QQ。 */
  senderId?: string;
  /** message = 聊天图，avatar = 头像。 */
  kind?: string;
  /** 图片来源（URL 或本地路径）。 */
  source?: string;
}

export interface SavedVision {
  path: string;
  sha: string;
}

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** 识图缓存目录管理。 */
export class VisionCache {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  get indexPath(): string {
    return join(this.dir, 'index.jsonl');
  }

  /** 存一张图，返回路径和摘要；失败返回 undefined（不影响识别）。 */
  async save(data: Uint8Array, mediaType: string, meta: VisionMeta): Promise<SavedVision | undefined> {
    try {
      const sha = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const ext = EXT[mediaType] ?? 'bin';
      await mkdir(this.dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const path = join(this.dir, `${stamp}_${sha}.${ext}`);
      await writeFile(path, data);
      await appendFile(
        this.indexPath,
        `${JSON.stringify({
          time: new Date().toISOString(),
          sha,
          ext,
          ...meta,
        })}\n`,
        'utf8',
      );
      return { path, sha };
    } catch {
      return undefined;
    }
  }

  /** 识别完把这一轮的图删掉（元信息已在 index.jsonl 里）。 */
  async sweep(paths: string[]): Promise<void> {
    for (const path of paths) {
      try {
        await unlink(path);
      } catch {
        /* 已删/被占用就算了 */
      }
    }
  }
}
