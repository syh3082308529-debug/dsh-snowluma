/**
 * 插件日志抽象。
 *
 * DSH 宿主通过 `ctx.logger` 提供结构化日志；没有时退化为 console。
 * 这里只暴露真正用到的方法，方便测试注入假 logger。
 */
export interface PluginLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

/** 把可选 logger 归一成必可调用的对象。 */
export function normalizeLogger(logger: PluginLogger | undefined): Required<PluginLogger> {
  const target = logger ?? console;
  const call = (level: keyof PluginLogger, message: string): void => {
    const fn = (target as PluginLogger)[level];
    if (typeof fn === 'function') {
      fn.call(target, message);
      return;
    }
    (console as unknown as Record<string, (m: string) => void>)[level]?.(message);
  };
  return {
    debug: (message) => call('debug', message),
    info: (message) => call('info', message),
    warn: (message) => call('warn', message),
    error: (message) => call('error', message),
  };
}

/** 前缀格式化：所有日志都带插件名，便于在 DSH 日志里过滤。 */
export function createLogger(logger: PluginLogger | undefined): Required<PluginLogger> {
  const base = normalizeLogger(logger);
  const prefix = '[dsh-snowluma]';
  return {
    debug: (message) => base.debug(`${prefix} ${message}`),
    info: (message) => base.info(`${prefix} ${message}`),
    warn: (message) => base.warn(`${prefix} ${message}`),
    error: (message) => base.error(`${prefix} ${message}`),
  };
}
