/**
 * QQ 头像识别：把「谁的头像」变成一张能看的图片。
 *
 * 触发条件：消息里问到头像/长相（"我头像咋样""看看你长啥样""发张照片"），
 * 或者 @ 了某人一起问。头像用 QQ 头像 CDN（qlogo）直接取，不依赖 QQ 客户端。
 */

/** 头像 CDN 地址（size: 40/100/140/240/640）。 */
export function avatarUrl(uin: string, size = 640): string {
  const u = String(uin).replace(/[^0-9]/g, '');
  return `https://q1.qlogo.cn/g?b=qq&nk=${u}&s=${size}`;
}

/** 备选 CDN（q1 取不到时用）。 */
export function avatarUrlFallback(uin: string, size = 640): string {
  const u = String(uin).replace(/[^0-9]/g, '');
  return `https://q2.qlogo.cn/headimg_dl?dst_uin=${u}&spec=${size}`;
}

const INTENT = /头像|长相|长啥样|长得怎么样|长什么样|你的样子|照片|自拍|爆照|颜值/;

/** 这条消息是不是在聊头像/长相。 */
export function detectAvatarIntent(text: string): boolean {
  if (!text) return false;
  return INTENT.test(text);
}

/** 从消息里挑出要取头像的 QQ：说话者 + 被 @ 的人，去重、限量。 */
export function avatarTargets(senderId: string, mentionIds: string[] | undefined, limit = 2): string[] {
  const list: string[] = [];
  const push = (id: string | undefined) => {
    if (!id || !/^[1-9]\d*$/.test(id) || list.includes(id) || list.length >= limit) return;
    list.push(id);
  };
  push(senderId);
  for (const id of mentionIds ?? []) push(id);
  return list;
}
