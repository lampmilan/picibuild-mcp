import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import { queryMasterSchema, type SchemaCache } from '../../client/schema-cache.js';
import { errorToolResult, jsonToolResult } from '../tool-helpers.js';

export interface DiscoveryDeps {
  apiClient: PiciBuildApiClient;
  schemaCache: SchemaCache;
  apiKey?: string;
}

export function registerDiscoveryTools(server: McpServer, deps: DiscoveryDeps): void {
  server.registerTool(
    'get_service_status',
    {
      title: 'Get PiciBuild Service Status',
      description:
        'Check PiciBuild (Godot Web Optimizer) API health and list available Godot Web schemas, engine versions, compilation readiness, auth mode, and billing status. Read-only, 0 credits.',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        const [health, schemas] = await Promise.all([
          deps.apiClient.getHealth(),
          deps.apiClient.listSchemas(),
        ]);
        return jsonToolResult({
          status: health.status,
          compilation_ready: schemas.compilation_ready ?? health.compilation_ready,
          auth_mode: schemas.auth_mode ?? health.auth_mode,
          billing_enabled: schemas.billing_enabled ?? health.billing_enabled,
          runner_provider: schemas.runner_provider ?? health.runner_provider,
          db_provider: schemas.db_provider ?? health.db_provider,
          build_environment_id: schemas.build_environment_id,
          error: schemas.error ?? health.error ?? null,
          schemas: schemas.schemas,
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'get_schema_info',
    {
      title: 'Inspect Godot Build Schema',
      description:
        'Query a Godot Web Optimizer master schema (cached locally with ETag/304 & gzip) without dumping all 1,000+ classes. Filter by substring query, specific class_names (returns inheritance chain, subclasses, locked status, and build_dependencies), and/or include build_options and runtime_options. Read-only, 0 credits.',
      inputSchema: {
        schema_id: z
          .string()
          .optional()
          .describe('Target schema_id (e.g. "godot-4.7.2-stable-web-v1"). Defaults to the server\'s first available schema.'),
        query: z
          .string()
          .optional()
          .describe('Case-insensitive substring search across class names, parent classes, and option names/labels.'),
        include_build_options: z
          .boolean()
          .optional()
          .describe('Include build_options in the response (default true when neither query nor class_names is set).'),
        include_runtime_options: z
          .boolean()
          .optional()
          .describe('Include runtime_options in the response (default true when neither query nor class_names is set).'),
        class_names: z
          .array(z.string())
          .optional()
          .describe('Exact Godot class names to inspect (returns ancestors, direct_subclasses, locked/default status, and build_dependencies).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum number of matching classes to return for substring queries (default 50, max 200).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const { schema, fromCache } = await deps.schemaCache.getSchema(schemaId);
        const result = queryMasterSchema(schema, {
          query: args.query,
          include_build_options: args.include_build_options,
          include_runtime_options: args.include_runtime_options,
          class_names: args.class_names,
          limit: args.limit,
        });
        return jsonToolResult({
          ...result,
          cache_hit: fromCache,
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'get_credit_balance',
    {
      title: 'Get Credit Balance & Pricing',
      description:
        'Check your PiciBuild credit balance, billing status, and current credit pricing (build_cost_credits, download_cost_credits, owned_redownload_cost_credits). Read-only, 0 credits.',
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => {
      try {
        const credits = await deps.apiClient.getCredits();
        return jsonToolResult({
          ...credits,
          credit_rules: {
            search_browse_status_schema_credits: 0,
            download_already_owned_template: credits.pricing.owned_redownload_cost_credits,
            download_unowned_cached_template: credits.pricing.download_cost_credits,
            submit_uncached_compilation: credits.pricing.build_cost_credits,
          },
          dashboard_url: deps.apiClient.dashboardUrl,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );
}
