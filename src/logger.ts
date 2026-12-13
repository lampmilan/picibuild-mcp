import type { LogLevel } from './config.js';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const API_KEY_PATTERN = /\bgwo_[A-Za-z0-9._-]{4,}\b/g;

export function redactSecrets(input: string, apiKey?: string): string {
  let result = input.replace(API_KEY_PATTERN, '[REDACTED_API_KEY]');
  if (apiKey && apiKey.length >= 4) {
    result = result.split(apiKey).join('[REDACTED_API_KEY]');
  }
  return result;
}

export class Logger {
  private readonly minPriority: number;
  private readonly apiKey?: string;

  constructor(level: LogLevel = 'info', apiKey?: string) {
    this.minPriority = LEVEL_PRIORITY[level];
    this.apiKey = apiKey;
  }

  private emit(level: Exclude<LogLevel, 'silent'>, message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[level] < this.minPriority) {
      return;
    }
    const timestamp = new Date().toISOString();
    let line = `[${timestamp}] [picibuild-mcp] [${level.toUpperCase()}] ${message}`;
    if (meta !== undefined) {
      try {
        line += ` ${JSON.stringify(meta)}`;
      } catch {
        line += ` ${String(meta)}`;
      }
    }
    // Stdout hygiene: ALWAYS write logs to stderr, never stdout (which carries JSON-RPC frames).
    process.stderr.write(`${redactSecrets(line, this.apiKey)}\n`);
  }

  debug(message: string, meta?: unknown): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: unknown): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: unknown): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: unknown): void {
    this.emit('error', message, meta);
  }
}
