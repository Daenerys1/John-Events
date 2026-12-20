const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof levels;
const min = levels[(process.env.LOG_LEVEL as Level) ?? 'info'] ?? levels.info;

function out(level: Level, msg: string, extra?: unknown) {
  if (levels[level] < min) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}`;
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  extra === undefined ? fn(line) : fn(line, extra);
}

export const log = {
  debug: (m: string, e?: unknown) => out('debug', m, e),
  info: (m: string, e?: unknown) => out('info', m, e),
  warn: (m: string, e?: unknown) => out('warn', m, e),
  error: (m: string, e?: unknown) => out('error', m, e),
};
