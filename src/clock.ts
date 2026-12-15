/** 内置时钟：给模型/页面/脚本共用的时间读数。 */
export interface ClockInfo {
  epoch: number;
  iso: string;
  local: string;
  date: string;
  time: string;
  weekday: string;
  timezone: string;
  offsetMinutes: number;
}

const WEEK = '日一二三四五六';
const pad = (n: number) => String(n).padStart(2, '0');

export function clockInfo(now = new Date()): ClockInfo {
  return {
    epoch: now.getTime(),
    iso: now.toISOString(),
    local: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
    weekday: WEEK[now.getDay()] as string,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    offsetMinutes: -now.getTimezoneOffset(),
  };
}

/** 一句话时间，用于注入/工具返回。 */
export function clockLine(now = new Date()): string {
  const c = clockInfo(now);
  return `现在 ${c.local} 周${c.weekday}（${c.timezone}）`;
}

/** 消息里提到时间就自动带一行时钟；未提及返回空串。 */
export function timeHintFor(text: string): string {
  const t = String(text ?? '');
  if (!/(几点|现在|今天|明天|昨天|前天|后天|时间|日期|星期|周几|礼拜|什么时候|多久|刚才|上次|几点钟|现在几点|几点钟了)/.test(t)) return '';
  return `[${clockLine()}]`;
}
