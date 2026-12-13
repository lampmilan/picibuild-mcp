import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { configureWebExportPreset } from '../../analyzer/export-preset.js';
import { analyzeGodotProject } from '../../analyzer/project-analyzer.js';
import type { SchemaCache } from '../../client/schema-cache.js';
import type { MasterSchema } from '../../types.js';
import { errorToolResult, jsonToolResult } from '../tool-helpers.js';

export interface AnalyzerDeps {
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
}
