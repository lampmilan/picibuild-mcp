import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { diffTemplates } from '../../analyzer/template-diff.js';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import type { SchemaCache } from '../../client/schema-cache.js';
import { errorToolResult, formatBytes, jsonToolResult } from '../tool-helpers.js';

export const runtimeOptionsSchema = z
  .object({
    threads: z.boolean().optional().describe('Enable SharedArrayBuffer multi-threading (default false).'),
    dlink_enabled: z.boolean().optional().describe('Enable GDExtension dynamic linking (default false).'),
    target: z
      .enum(['template_release', 'template_debug'])
      .optional()
      .describe('Export template build target (default "template_release").'),
    wasm_simd: z.boolean().optional().describe('Enable WebAssembly SIMD acceleration (default true).'),
  })
  .strict();

export interface CatalogDeps {
  apiClient: PiciBuildApiClient;
  schemaCache: SchemaCache;
  apiKey?: string;
}

export function registerCatalogTools(server: McpServer, deps: CatalogDeps): void {
  server.registerTool(
    'search_templates',
    {
      title: 'Search Cached Web Templates (Free)',
      description:
        'Search the PiciBuild pre-compiled template catalog (POST /v1/templates/search) sorted by smallest wasm_size_bytes. ALWAYS call this BEFORE submit_build! Instant and FREE (0 credits). In "compatible" mode (default), returns cached templates that cover all required features/classes, along with extra_enabled_options/extra_enabled_classes so you can compare size trade-offs vs. compiling a custom 10-credit build.',
      inputSchema: {
        schema_id: z
          .string()
          .optional()
          .describe('Target schema_id (defaults to the server\'s default schema).'),
        build_options: z
          .record(z.string(), z.boolean())
          .optional()
          .describe('Map of Godot SCons build options (e.g. { "disable_3d": true }).'),
        disabled_classes: z
          .array(z.string())
          .optional()
          .describe('List of Godot class names that are NOT needed by the project.'),
        runtime_options: runtimeOptionsSchema.optional(),
        mode: z
          .enum(['compatible', 'exact'])
          .optional()
          .default('compatible')
          .describe('"compatible" (default) finds smallest superset templates; "exact" requires identical configuration.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .default(5)
          .describe('Max matches to return (1-25, default 5).'),
        max_wasm_bytes: z.number().int().min(0).optional().describe('Optional upper bound on WASM size in bytes.'),
        max_zip_bytes: z.number().int().min(0).optional().describe('Optional upper bound on ZIP size in bytes.'),
        owned_only: z
          .boolean()
          .optional()
          .describe('If true, only return templates you already own (0 credits to download).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const response = await deps.apiClient.searchTemplates({
          schema_id: schemaId,
          build_options: args.build_options,
          disabled_classes: args.disabled_classes,
          runtime_options: args.runtime_options,
          mode: args.mode,
          limit: args.limit,
          max_wasm_bytes: args.max_wasm_bytes,
          max_zip_bytes: args.max_zip_bytes,
          owned_only: args.owned_only,
        });

        const enrichedMatches = (response.matches ?? []).map((m) => ({
          ...m,
          wasm_size_human: formatBytes(m.wasm_size_bytes),
          zip_size_human: formatBytes(m.zip_size_bytes),
        }));

        return jsonToolResult({
          ...response,
          matches: enrichedMatches,
          match_count: enrichedMatches.length,
          credit_cost: 0,
          pricing_note:
            'Searching is free (0 credits). Downloading an already-owned template costs 0 credits; downloading an unowned cached template costs 10 credits (grants permanent ownership); submitting a new uncached compilation costs 10 credits (takes 2-10+ min).',
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'browse_templates',
    {
      title: 'Browse Cached Template Catalog (Free)',
      description:
        'Browse pre-compiled Web templates in the PiciBuild catalog (GET /v1/templates) with optional filters for runtime flags, required/excluded options, required classes, and max size. Read-only, 0 credits.',
      inputSchema: {
        schema_id: z.string().optional(),
        threads: z.boolean().optional(),
        dlink_enabled: z.boolean().optional(),
        target: z.enum(['template_release', 'template_debug']).optional(),
        wasm_simd: z.boolean().optional(),
        require_option: z.array(z.string()).optional(),
        exclude_option: z.array(z.string()).optional(),
        require_class: z.array(z.string()).optional(),
        max_wasm_bytes: z.number().int().min(0).optional(),
        max_zip_bytes: z.number().int().min(0).optional(),
        owned_only: z
          .boolean()
          .optional()
          .describe('If true, only list templates you already own (0 credits to download).'),
        sort: z.enum(['wasm_size_bytes', 'zip_size_bytes', 'created_at']).optional().default('wasm_size_bytes'),
        limit: z.number().int().min(1).max(100).optional().default(20),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const res = await deps.apiClient.browseTemplates(args);
        const enrichedTemplates = (res.templates ?? []).map((t) => ({
          ...t,
          wasm_size_human: formatBytes(t.wasm_size_bytes),
          zip_size_human: formatBytes(t.zip_size_bytes),
        }));
        return jsonToolResult({
          ...res,
          ...(res.templates !== undefined ? { templates: enrichedTemplates } : {}),
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'get_template',
    {
      title: 'Get Cached Template Details (Free)',
      description:
        'Inspect full metadata and configuration for a single cached template by template_id or 64-char build_id (GET /v1/templates/{template_id}). Read-only, 0 credits.',
      inputSchema: {
        template_id: z
          .string()
          .min(1)
          .describe('Template ID (<schema_id>__<64-hex>) or 64-char hex build_id.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const detail = await deps.apiClient.getTemplate(args.template_id);
        return jsonToolResult({
          ...detail,
          wasm_size_human: formatBytes(detail.wasm_size_bytes),
          zip_size_human: formatBytes(detail.zip_size_bytes),
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'diff_templates',
    {
      title: 'Compare Two Cached Templates (Free)',
      description:
        'Compute a compact diff between two cached templates (size deltas, changed build_options with ui_inverted awareness, changed runtime_options, and newly disabled/enabled classes). Avoids fetching and manually diffing 69-flag JSON objects. Read-only, 0 credits.',
      inputSchema: {
        from_template_id: z
          .string()
          .min(1)
          .describe('Baseline template_id (<schema_id>__<64-hex>) or 64-char hex build_id.'),
        to_template_id: z
          .string()
          .min(1)
          .describe('Target template_id (<schema_id>__<64-hex>) or 64-char hex build_id.'),
        changes_only: z
          .boolean()
          .optional()
          .default(true)
          .describe('If true (default), return only options that differ between the two templates.'),
        max_classes: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .default(50)
          .describe('Max class names per diff list before truncating (default 50).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const [fromTpl, toTpl] = await Promise.all([
          deps.apiClient.getTemplate(args.from_template_id),
          deps.apiClient.getTemplate(args.to_template_id),
        ]);
        const schemaId =
          toTpl.schema_id ?? fromTpl.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const { schema } = await deps.schemaCache.getSchema(schemaId);
        const diff = diffTemplates(schema, fromTpl, toTpl, {
          changesOnly: args.changes_only,
          maxClasses: args.max_classes,
        });
        return jsonToolResult({
          ...diff,
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );
}
