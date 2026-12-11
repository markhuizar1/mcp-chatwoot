const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 } as const;

type LogLevel = keyof typeof LOG_LEVELS;

// An unknown LOG_LEVEL falls back to info (an unknown name would otherwise silence every line).
const requestedLevel = process.env.LOG_LEVEL;
const currentLevel: LogLevel =
  requestedLevel && Object.prototype.hasOwnProperty.call(LOG_LEVELS, requestedLevel) ? (requestedLevel as LogLevel) : 'info';

function shouldLog(level: LogLevel): boolean {
  return LOG_LEVELS[level] >= LOG_LEVELS[currentLevel];
}

const MAX_ERROR_MESSAGE = 500;

/**
 * Error properties are not enumerable, so JSON.stringify(error) prints "{}". Log the name, the
 * message (truncated) and a numeric status code when present; never the stack, request config or
 * response body, which can carry headers or customer data.
 */
function serialize(data: unknown): unknown {
  if (!(data instanceof Error)) return data;
  const out: { name: string; message: string; statusCode?: number } = {
    name: data.name,
    message: data.message.slice(0, MAX_ERROR_MESSAGE),
  };
  const statusCode = (data as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === 'number') out.statusCode = statusCode;
  return out;
}

function formatMessage(level: string, message: string, data?: unknown): string {
  const timestamp = new Date().toISOString();
  const base = `[${timestamp}] [${level.toUpperCase()}] ${message}`;
  if (data !== undefined) {
    return `${base} ${JSON.stringify(serialize(data))}`;
  }
  return base;
}

/** Path of a URL without its query string or fragment: queries can carry phone numbers and emails. */
export function pathOnly(url: string | undefined): string | undefined {
  return url?.split(/[?#]/)[0];
}

export const logger = {
  debug(message: string, data?: unknown) {
    if (shouldLog('debug')) {
      console.error(formatMessage('debug', message, data));
    }
  },
  info(message: string, data?: unknown) {
    if (shouldLog('info')) {
      console.error(formatMessage('info', message, data));
    }
  },
  warn(message: string, data?: unknown) {
    if (shouldLog('warn')) {
      console.error(formatMessage('warn', message, data));
    }
  },
  error(message: string, data?: unknown) {
    if (shouldLog('error')) {
      console.error(formatMessage('error', message, data));
    }
  },
};
