import { PiciBuildApiError } from '../client/errors.js';
import { redactSecrets } from '../logger.js';

export interface ToolTextResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export function jsonToolResult(data: unknown): ToolTextResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function errorToolResult(err: unknown, apiKey?: string): ToolTextResult {
  let message: string;
  if (err instanceof PiciBuildApiError) {
    message = err.message;
  } else if (err instanceof Error) {
    message = redactSecrets(err.message, apiKey);
  } else {
    message = redactSecrets(String(err), apiKey);
  }
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: message,
      },
    ],
  };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KiB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MiB`;
}
