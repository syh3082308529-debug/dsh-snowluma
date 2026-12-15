/**
 * 出站消息记录：把「我说过的话」写进 记忆/记录/<昵称>-<QQ>.md。
 *
 * 格式与既有记录保持一致：`MM/dd HH:mm 我：内容`；发送失败写成
 * `MM/dd HH:mm 我（发送失败）：内容`，不静默吞掉。
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface RecordTarget {
  scope: 'private' | 'group';
  peerId: string;
}

/** 由外部提供的「名字解析器」：把 peerId 变成文件名里的人类可读名。 */
export type NameResolver = (target: RecordTarget) => Promise<string>;

function stamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export class OutgoingRecords {
  constructor(
    private readonly dir: string,
    private readonly resolveName: NameResolver,
  ) {}

  /** 记录一条出站文本；失败只写日志，不抛出。 */
  async append(target: RecordTarget, text: string, ok = true): Promise<void> {
    const body = text.trim();
    if (!body) return;
    try {
      await mkdir(this.dir, { recursive: true });
      const name = await this.resolveName(target);
      const path = join(this.dir, `${name}.md`);
      const line = `${stamp()} ${ok ? '我' : '我（发送失败）'}：${body.replace(/\s*\n\s*/g, ' ')}\n`;
      await appendFile(path, line, 'utf8');
    } catch {
      /* 记录失败不能影响发送 */
    }
  }
}
