/**
 * 抓图：把群友/对方发来的图片存成可复用表情包。
 *
 * 存进一个目录（默认 `~/.dsh-snowluma/stickers-grab`），文件名就是表情包名字，
 * 启动时会被 StickerLibrary 扫进来，所以重启后还能用。
 *
 * 另外记住「每个会话最近一张图」，支持 `[sticker:last]` 直接把刚看到的那张图发回去
 * ——这是群里最自然的接法：别人发个表情包，她接话时顺手回一张。
 */
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** 媒体类型 → 扩展名。 */
function extOf(mediaType: string): string {
  switch (mediaType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return 'png';
  }
}

/** 生成一个不会重名的表情包名字。 */
function makeName(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  return `grab_${stamp}_${rand}`;
}

interface RecentEntry {
  path: string;
  time: number;
}

/** 抓图仓库。 */
export class GrabStore {
  private readonly recents = new Map<string, RecentEntry[]>();
  private readonly saved: string[] = [];

  constructor(
    private readonly dir: string,
    private readonly options: { maxPerChat?: number; ttlMs?: number; maxFiles?: number } = {},
  ) {}

  /** 实际使用的目录（配置为空时落到 `~/.dsh-snowluma/stickers-grab`）。 */
  get directory(): string {
    return this.dir || join(homedir(), '.dsh-snowluma', 'stickers-grab');
  }

  /** 保存一张图，返回表情包名字与落盘路径。 */
  async save(
    chatKey: string,
    bytes: Uint8Array,
    mediaType: string,
  ): Promise<{ name: string; path: string } | undefined> {
    const name = makeName(Date.now());
    const file = `${name}.${extOf(mediaType)}`;
    const path = join(this.directory, file);
    try {
      await mkdir(this.directory, { recursive: true });
      await writeFile(path, bytes);
    } catch {
      return undefined;
    }
    this.saved.push(name);
    const list = this.recents.get(chatKey) ?? [];
    list.push({ path, time: Date.now() });
    const max = this.options.maxPerChat ?? 3;
    while (list.length > max) list.shift();
    this.recents.set(chatKey, list);
    void this.prune(Object.keys(this.recents));
    return { name, path };
  }

  /** 本会话最近一张图（TTL 内）。 */
  recentPath(chatKey: string): string | undefined {
    const list = this.recents.get(chatKey);
    if (!list || list.length === 0) return undefined;
    const ttl = this.options.ttlMs ?? 30 * 60 * 1000;
    const last = list[list.length - 1];
    if (!last) return undefined;
    if (Date.now() - last.time > ttl) return undefined;
    return last.path;
  }

  /** 本次抓到的名字（给 prompt 用）。 */
  names(limit = 5): string[] {
    return this.saved.slice(-limit);
  }

  /** 超过上限时删掉最旧的文件。 */
  private async prune(keys: string[]): Promise<void> {
    const max = this.options.maxFiles ?? 100;
    try {
      const files = (await readdir(this.directory)).filter((f) => f.startsWith('grab_'));
      if (files.length <= max) return;
      const sorted = await Promise.all(
        files.map(async (f) => ({ f, t: (await stat(join(this.directory, f))).mtimeMs })),
      );
      sorted.sort((a, b) => a.t - b.t);
      for (const item of sorted.slice(0, files.length - max)) {
        await unlink(join(this.directory, item.f)).catch(() => {});
      }
    } catch {
      /* 目录还不存在或不可读，忽略 */
    }
    // keys 参数保留给未来按会话清理
    void keys;
  }
}
