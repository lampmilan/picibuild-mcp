import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { validateConfig } from '../../analyzer/config-validator.js';
import { configureWebExportPreset } from '../../analyzer/export-preset.js';
import { analyzeGodotProject } from '../../analyzer/project-analyzer.js';
import { estimateBuildSize } from '../../analyzer/size-estimator.js';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import type { SchemaCache } from '../../client/schema-cache.js';
import type { MasterSchema } from '../../types.js';
import { errorToolResult, jsonToolResult } from '../tool-helpers.js';
import { runtimeOptionsSchema } from './catalog.js';

export interface AnalyzerDeps {
  apiClient: PiciBuildApiClient;
  schemaCache: SchemaCache;
  apiKey?: string;
}

export function registerAnalyzerTools(server: McpServer, deps: AnalyzerDeps): void {
  server.registerTool(
    'analyze_godot_project',
    {
      title: 'Analyze Local Godot Project',
      description:
        'Strictly read-only local static scan of a Godot project (project.godot, .tscn, .tres, .gd, .cs, export_presets.cfg) mapped against the cached PiciBuild master_schema.json. Outputs recommended build_options, disabled_classes, runtime_options, and warnings (e.g. dynamic ClassDB.instantiate calls). Run this FIRST before search_templates. Local-only, 0 credits.',
      inputSchema: {
        project_path: z
          .string()
          .min(1)
          .describe('Local filesystem path to the Godot project directory containing project.godot.'),
        schema_id: z
          .string()
          .optional()
          .describe('Optional PiciBuild schema_id to map against. Defaults to the server\'s default schema.'),
        include_addons: z
          .boolean()
          .optional()
          .default(false)
          .describe('Whether to scan the addons/ directory (default false).'),
        aggressive_class_stripping: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, include all unused non-locked classes in disabled_classes (use cautiously if dynamic instantiation warnings appear).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        let schema: MasterSchema | undefined;
        let schemaFetchWarning: string | undefined;
        try {
          const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
          const fetched = await deps.schemaCache.getSchema(schemaId);
          schema = fetched.schema;
        } catch (err) {
          schemaFetchWarning = `Could not fetch remote schema (${err instanceof Error ? err.message : String(err)}); returning raw static analysis.`;
        }

        const analysis = await analyzeGodotProject({
          projectPath: args.project_path,
          schema,
          includeAddons: args.include_addons,
          aggressiveClassStripping: args.aggressive_class_stripping,
        });

        if (schemaFetchWarning) {
          analysis.warnings.push(schemaFetchWarning);
        }

        return jsonToolResult({
          ...analysis,
          next_step:
            'Call search_templates with recommended_request (mode: "compatible") to find an instant, pre-compiled cached template before considering submit_build.',
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'configure_export_preset',
    {
      title: 'Configure Godot Web Export Preset',
      description:
        'Update a Web preset in a local project\'s export_presets.cfg to wire custom_template/release or custom_template/debug to a downloaded template .zip path. Supports dry_run diff preview and automatically creates an export_presets.cfg.bak backup before writing. Local-only, 0 credits.',
      inputSchema: {
        project_path: z
          .string()
          .min(1)
          .describe('Local Godot project directory containing export_presets.cfg.'),
        template_path: z
          .string()
          .min(1)
          .describe('Path to the downloaded Web export template .zip file.'),
        target: z
          .enum(['release', 'debug'])
          .optional()
          .default('release')
          .describe('Which custom template slot to set: "release" (custom_template/release) or "debug" (custom_template/debug).'),
        preset_name: z
          .string()
          .optional()
          .describe('Optional Web preset name if multiple Web presets exist in export_presets.cfg.'),
        dry_run: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, return the diff preview without modifying export_presets.cfg.'),
        create_backup: z
          .boolean()
          .optional()
          .default(true)
          .describe('Create export_presets.cfg.bak before writing (default true).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      try {
        const result = await configureWebExportPreset({
          projectPath: args.project_path,
          templatePath: args.template_path,
          target: args.target,
          presetName: args.preset_name,
          dryRun: args.dry_run,
          createBackup: args.create_backup,
        });
        return jsonToolResult(result);
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'validate_config',
    {
      title: 'Validate Build Configuration (Dry-Run, Free)',
      description:
        'Dry-run validation of build_options, disabled_classes, and runtime_options against the cached PiciBuild master_schema.json. Catches invalid names, locked overrides, option build_dependencies conflicts, transitive subclass disabling (e.g. GeometryInstance3D -> MeshInstance3D), and risky base-class stripping before spending credits. Local-only, 0 credits.',
      inputSchema: {
        schema_id: z
          .string()
          .optional()
          .describe('Target schema_id (defaults to the server\'s default schema).'),
        build_options: z
          .record(z.string(), z.boolean())
          .optional()
          .describe('Map of Godot SCons build options to validate.'),
        disabled_classes: z
          .array(z.string())
          .optional()
          .describe('List of Godot class names to strip.'),
        runtime_options: runtimeOptionsSchema.optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const { schema } = await deps.schemaCache.getSchema(schemaId);
        const validation = validateConfig(schema, {
          build_options: args.build_options,
          disabled_classes: args.disabled_classes,
          runtime_options: args.runtime_options,
        });
        return jsonToolResult({
          ...validation,
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'estimate_build_size',
    {
      title: 'Estimate Web Template Size (Free)',
      description:
        'Estimate resulting godot.wasm and ZIP sizes from build_options using per-option build_options_size weights (in KiB, or null when locked for Web) in the schema. Uses schema baseline or free default catalog baseline when available. Local/read-only, 0 credits.',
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
          .describe('Optional disabled_classes (noted as caveat; per-class size is not modeled).'),
        runtime_options: runtimeOptionsSchema.optional(),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const schemaId = args.schema_id ?? (await deps.schemaCache.resolveDefaultSchemaId());
        const { schema } = await deps.schemaCache.getSchema(schemaId);

        let catalogDefault: { wasm_size_bytes?: number | null; zip_size_bytes?: number | null } | undefined;
        const hasSchemaBaseline =
          typeof schema.default_wasm_size_bytes === 'number' ||
          typeof schema.baseline_wasm_bytes === 'number' ||
          typeof schema.default_wasm_kb === 'number' ||
          typeof schema.baseline_wasm_kb === 'number';

        if (!hasSchemaBaseline) {
          try {
            const searchRes = await deps.apiClient.searchTemplates({
              schema_id: schemaId,
              mode: 'exact',
              limit: 1,
            });
            const exact = searchRes.matches?.[0];
            if (exact) {
              catalogDefault = {
                wasm_size_bytes: exact.wasm_size_bytes,
                zip_size_bytes: exact.zip_size_bytes,
              };
            }
          } catch {
            // Fall back cleanly to heuristic Web baseline if catalog lookup is unavailable.
          }
        }

        const estimate = estimateBuildSize(schema, {
          build_options: args.build_options,
          disabled_classes: args.disabled_classes,
          runtime_options: args.runtime_options,
          catalog_default: catalogDefault,
        });

        return jsonToolResult({
          ...estimate,
          credit_cost: 0,
        });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );
}
