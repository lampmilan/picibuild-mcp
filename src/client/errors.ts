import { redactSecrets } from '../logger.js';

export interface ApiErrorOptions {
  status: number;
  detail: string;
  retryAfterSeconds?: number;
  dashboardUrl?: string;
  apiKey?: string;
}

export class PiciBuildApiError extends Error {
  public readonly status: number;
  public readonly detail: string;
  public readonly retryAfterSeconds?: number;
  public readonly dashboardUrl: string;

  constructor(options: ApiErrorOptions) {
    const safeDetail = redactSecrets(options.detail, options.apiKey);
    const dashboardUrl = options.dashboardUrl ?? 'https://picibuild.com';
    const message = formatActionableError(
      options.status,
      safeDetail,
      dashboardUrl,
      options.retryAfterSeconds,
    );
    super(message);
    this.name = 'PiciBuildApiError';
    this.status = options.status;
    this.detail = safeDetail;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.dashboardUrl = dashboardUrl;
  }
}

export function parseRetryAfterHeader(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const numeric = Number.parseFloat(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return Math.max(0, diffSec);
  }
  return undefined;
}

export function formatActionableError(
  status: number,
  detail: string,
  dashboardUrl: string,
  retryAfterSeconds?: number,
): string {
  switch (status) {
    case 401:
      return `Authentication failed (401): ${detail}. Set PICIBUILD_API_KEY (or GODOT_OPTIMIZER_API_KEY) to a valid personal API key (gwo_...) from ${dashboardUrl}.`;
    case 402:
      return `Insufficient credits (402): ${detail}. Top up your credit balance in the PiciBuild web dashboard at ${dashboardUrl} and retry.`;
    case 403:
      return `Permission denied (403): ${detail}. Check that your API key has the required scope (templates:read, templates:download, or builds:write). Note that API key management and billing checkout are interactive-only in the web dashboard (${dashboardUrl}).`;
    case 404:
      return `Resource not found (404): ${detail}. Verify the schema_id, build_id, template_id, or project_id.`;
    case 409:
      return `Conflict (409): ${detail}. The build may not be completed yet or is no longer cancellable.`;
    case 422:
      return `Validation error (422): ${detail}. Use get_schema_info to inspect valid build_options, runtime_options, and disabled_classes.`;
    case 429: {
      const retryHint =
        retryAfterSeconds !== undefined
          ? ` Retry after ${retryAfterSeconds} second(s).`
          : ' Please slow down and retry shortly.';
      return `Rate limit exceeded (429): ${detail}.${retryHint}`;
    }
    case 503: {
      const retryHint =
        retryAfterSeconds !== undefined
          ? ` Retry after ${retryAfterSeconds} second(s).`
          : ' The backend is temporarily unavailable; retry shortly.';
      return `Service unavailable (503): ${detail}.${retryHint}`;
    }
    default:
      return `PiciBuild API error (${status}): ${detail}`;
  }
}
