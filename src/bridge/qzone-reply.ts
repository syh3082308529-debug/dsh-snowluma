/**
 * QQ 空间评论区互动：轮询自己说说下的新评论，挑出来让模型回一句。
 *
 * 数据来自 `get_qzone_msg_detail`（comments + replies），回复走 `comment_qzone`
 * 的楼中楼参数（comment_id + comment_uin，target_uin 仍是说说所属 QQ）。
 *
 * 去重：用「tid + comment_id + uin + time」做键，落盘到本地状态文件，
 * 重启后不会把旧评论重新回一遍。
 */

/** 空间评论（一级）。 */
export interface QzoneComment {
  comment_id?: string;
  uin?: number;
  name?: string;
  time?: number;
  content?: string;
}

/** 去重键：同一 tid 下同一条评论。 */
export function commentKey(tid: string, comment: QzoneComment): string {
  return `${tid}:${comment.comment_id ?? ''}:${comment.uin ?? 0}:${comment.time ?? 0}`;
}

/** 从详情里挑出「别人发的、还没回过」的一级评论。 */
export function collectNewComments(
  tid: string,
  comments: QzoneComment[] | undefined,
  seen: Set<string>,
  selfUin: number | undefined,
): Array<QzoneComment & { key: string }> {
  const result: Array<QzoneComment & { key: string }> = [];
  for (const comment of comments ?? []) {
    if (!comment?.comment_id || !comment.content) continue;
    if (selfUin !== undefined && comment.uin === selfUin) continue;
    const key = commentKey(tid, comment);
    if (seen.has(key)) continue;
    result.push({ ...comment, key });
  }
  return result;
}

/** 解析模型给出的回复：第一行有效内容，去掉引号，最多 60 字；「沉默」/空返回 undefined。 */
export function parseCommentReply(text: string): string | undefined {
  const first = (text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return undefined;
  if (/^沉默[。.!！]?$/.test(first)) return undefined;
  const cleaned = first
    .replace(/^(回复|内容)\s*[:：]\s*/, '')
    .replace(/^["'「『]|["'」』]$/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 60);
}

/** 状态文件结构。 */
export interface QzoneReplyState {
  seen: string[];
}

/** 把已回过的键裁剪到上限（保留最近）。 */
export function trimSeen(keys: string[], cap = 500): string[] {
  return keys.slice(-cap);
}
