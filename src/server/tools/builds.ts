import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import { PiciBuildApiError } from '../../client/errors.js';
import type { SchemaCache } from '../../client/schema-cache.js';
import { errorToolResult, formatBytes, jsonToolResult } from '../tool-helpers.js';
import { runtimeOptionsSchema } from './catalog.js';

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const defaultSleep: SleepFn = (ms: number, signal?: AbortSignal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const STATUS_PROGRESS: Record<string, number> = {
  queued: 10,
  dispatching: 25,
  compiling: 60,
  verifying: 90,
  completed: 100,
  failed: 100,
  cancelled: 100,
};

export interface BuildsDeps {
  apiClient: PiciBuildApiClient;
  schemaCache: SchemaCache;
  apiKey?: string;
  sleep?: SleepFn;
}

export function registerBuildTools(server: McpServer, deps: BuildsDeps): void {
  const sleep = deps.sleep ?? defaultSleep;

  server.registerTool(
    'submit_build',
    {
      title: 'Submit Custom Web Template Build',
      description:
        'Submit a custom Godot Web template compilation (POST /v1/builds). SEARCH FIRST via search_templates before calling this! Returns immediately on 200 (cache_hit: true, 0 credits charged on submit) or 202 (status: "queued", 10 credits debited, takes 2-10+ min, auto-refunded on failure or cancellation, grants permanent ownership on completion). Requires builds:write API key scope.',
      inputSchema: {
        schema_id: z
          .string()
          .optional()
          .describe('Target schema_id (defaults to the server\'s default schema).'),
        build_options: z
          .record(z.string(), z.boolean())
          .optional()
          .describe('Map of Godot SCons build options.'),
        disabled_classes: z
          .array(z.string())
          .optional()
          .describe('List of Godot class names to strip from the build.'),
        runtime_options: runtimeOptionsSchema.optional(),
        alias: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe('Optional human-readable dashboard alias for this build (MCP builds also appear on your dashboard automatically).'),
        project_ids: z
          .array(z.string())
          .optional()
          .describe('Optional list of PiciBuild project_ids to link this build to on your dashboard.'),
        notes: z
          .string()
          .max(2000)
          .optional()
          .describe('Optional notes to attach to the dashboard build alias.'),
        confirm_credit_spend: z
          .boolean()
          .optional()
          .describe('Optional explicit confirmation from the user acknowledging that an uncached compilation costs 10 credits.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      try {
        const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const { statusCode, build } = await deps.apiClient.submitBuild({
          schema_id: schemaId,
          build_options: args.build_options,
          disabled_classes: args.disabled_classes,
          runtime_options: args.runtime_options,
          alias: args.alias,
          project_ids: args.project_ids,
          notes: args.notes,
        });

        const isCacheHit = statusCode === 200 || build.cache_hit === true;
        return jsonToolResult({
          http_status: statusCode,
          cache_hit: isCacheHit,
          ...build,
          wasm_size_human: formatBytes(build.wasm_size_bytes),
          zip_size_human: formatBytes(build.zip_size_bytes),
          credit_note: isCacheHit
            ? 'Cache hit (200): 0 credits charged on submit. Download is 0 credits if already owned, or 10 credits for first-time download (grants permanent ownership).'
            : 'Compilation queued (202): 10 credits debited (auto-refunded on failure or cancellation; grants permanent ownership on completion and appears on your PiciBuild dashboard).',
          next_step: isCacheHit
            ? `Call download_template with build_id="${build.build_id}".`
            : `Call wait_for_build with build_id="${build.build_id}".`,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'get_build_status',
    {
      title: 'Get Build Status (Free)',
      description:
        'Check the current status of a submitted build (GET /v1/builds/{build_id}): queued, dispatching, compiling, verifying, completed, or failed, along with wasm_size_bytes, zip_size_bytes, and error details. Read-only, 0 credits.',
      inputSchema: {
        build_id: z
          .string()
          .min(1)
          .describe('64-character hex build_id returned by submit_build or search_templates.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const status = await deps.apiClient.getBuildStatus(args.build_id);
        return jsonToolResult({
          ...status,
          wasm_size_human: formatBytes(status.wasm_size_bytes),
          zip_size_human: formatBytes(status.zip_size_bytes),
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'wait_for_build',
    {
      title: 'Wait for Build Completion (Free)',
      description:
        'Poll GET /v1/builds/{build_id} until the build reaches "completed", "failed", or "cancelled" (or timeout_seconds elapses, default 90s to avoid MCP client timeouts). Returns clean { status, timed_out: true, waited_seconds } on timeout so you can poll again. Uses polite backoff (5s -> 10s -> 15s cap), honors 429 Retry-After headers, and emits MCP progress notifications. Read-only, 0 credits.',
      inputSchema: {
        build_id: z.string().min(1).describe('64-character hex build_id to monitor.'),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(3600)
          .optional()
          .default(90)
          .describe('Maximum time to wait in seconds (default 90 to stay within MCP client timeouts).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args, extra) => {
      try {
        const waitStartMs = Date.now();
        const deadlineMs = waitStartMs + args.timeout_seconds * 1000;
        const progressToken = extra._meta?.progressToken;
        const intervalsMs = [5_000, 10_000, 15_000];
        let attempt = 0;

        while (true) {
          if (extra.signal?.aborted) {
            return errorToolResult(new Error('wait_for_build was cancelled by the client.'), deps.apiKey);
          }

          try {
            const status = await deps.apiClient.getBuildStatus(args.build_id);
            const pct = status.progress_pct ?? STATUS_PROGRESS[status.status] ?? 50;
            const stageLabel = status.stage ?? status.status;
            const elapsedLabel =
              status.elapsed_seconds !== undefined ? ` (${status.elapsed_seconds}s)` : '';

            if (progressToken !== undefined) {
              try {
                await extra.sendNotification({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: pct,
                    total: 100,
                    message: `Build ${args.build_id.slice(0, 12)}... stage: ${stageLabel}${elapsedLabel}`,
                  },
                });
              } catch {
                // Non-fatal if client disconnects progress listener
              }
            }

            if (
              status.status === 'completed' ||
              status.status === 'failed' ||
              status.status === 'cancelled'
            ) {
              return jsonToolResult({
                ...status,
                wasm_size_human: formatBytes(status.wasm_size_bytes),
                zip_size_human: formatBytes(status.zip_size_bytes),
                timed_out: false,
                waited_seconds: Math.max(0, Math.round((Date.now() - waitStartMs) / 1000)),
                credit_cost: 0,
              });
            }

            const remainingMs = deadlineMs - Date.now();
            if (remainingMs <= 0) {
              return jsonToolResult({
                ...status,
                timed_out: true,
                waited_seconds: Math.max(0, Math.round((Date.now() - waitStartMs) / 1000)),
                next_poll_hint_seconds: 15,
                message: `Timed out after ${args.timeout_seconds}s while build was still "${stageLabel}". Call get_build_status or wait_for_build again to continue monitoring.`,
                credit_cost: 0,
              });
            }

            const nextDelay = intervalsMs[Math.min(attempt, intervalsMs.length - 1)]!;
            attempt++;
            await sleep(Math.min(nextDelay, remainingMs), extra.signal);
          } catch (err) {
            if (err instanceof PiciBuildApiError && (err.status === 429 || err.status === 503)) {
              const remainingMs = deadlineMs - Date.now();
              if (remainingMs <= 0) {
                return errorToolResult(err, deps.apiKey);
              }
              const retryDelayMs = (err.retryAfterSeconds ?? 5) * 1000;
              await sleep(Math.min(retryDelayMs, remainingMs), extra.signal);
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'cancel_build',
    {
      title: 'Cancel In-Progress Build',
      description:
        'Cancel or detach from an in-progress build (POST /v1/builds/{build_id}/cancel). Waiter-safe: detaches your user and refunds your credits; cancels the underlying runner only when no other waiters remain. Requires builds:write scope.',
      inputSchema: {
        build_id: z.string().min(1).describe('64-character hex build_id to cancel.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const result = await deps.apiClient.cancelBuild(args.build_id);
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );
}
