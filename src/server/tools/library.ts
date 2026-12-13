import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import { errorToolResult, jsonToolResult } from '../tool-helpers.js';

export interface LibraryDeps {
  apiClient: PiciBuildApiClient;
  apiKey?: string;
}

export function registerLibraryTools(server: McpServer, deps: LibraryDeps): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List Saved PiciBuild Projects (Free)',
      description:
        'List the user\'s saved projects in the PiciBuild dashboard (GET /v1/projects). Requires templates:read scope. Read-only, 0 credits.',
      inputSchema: {
        archived: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include archived projects (default false).'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const res = await deps.apiClient.listProjects(args.archived);
        return jsonToolResult({ ...res, credit_cost: 0 });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'create_project',
    {
      title: 'Create PiciBuild Project',
      description:
        'Create a new project in the PiciBuild dashboard (POST /v1/projects) to organize saved build aliases. Requires builds:write scope. 0 credits.',
      inputSchema: {
        name: z.string().min(1).max(100).describe('Project display name.'),
        description: z.string().max(1000).optional().describe('Optional project description.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const project = await deps.apiClient.createProject(args.name, args.description);
        return jsonToolResult({ ...project, credit_cost: 0 });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'list_aliases',
    {
      title: 'List Saved Build Aliases (Free)',
      description:
        'List saved build aliases in the PiciBuild dashboard (GET /v1/aliases), optionally filtered by project_id. Requires templates:read scope. Read-only, 0 credits.',
      inputSchema: {
        project_id: z.string().optional().describe('Optional 32-char hex project_id filter.'),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      try {
        const res = await deps.apiClient.listAliases(args.project_id);
        return jsonToolResult({ ...res, credit_cost: 0 });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );

  server.registerTool(
    'save_build_alias',
    {
      title: 'Save Named Build Alias',
      description:
        'Save a human-readable alias (e.g. "web-2d-minimal-v1") linked to a template_id or build_id and optional project_ids in the PiciBuild dashboard (POST /v1/aliases). Requires builds:write scope. 0 credits.',
      inputSchema: {
        alias: z.string().min(1).max(120).describe('Human-readable alias name.'),
        build_id: z.string().optional().describe('64-char hex build_id to alias.'),
        template_id: z.string().optional().describe('Template ID (<schema_id>__<64-hex>) to alias.'),
        project_ids: z
          .array(z.string())
          .optional()
          .describe('Optional list of PiciBuild project_ids to link this alias to.'),
        notes: z.string().max(2000).optional().describe('Optional notes about this template.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        if (!args.build_id && !args.template_id) {
          throw new Error('Provide either build_id or template_id when saving a build alias.');
        }
        const record = await deps.apiClient.createAlias({
          alias: args.alias,
          build_id: args.build_id,
          template_id: args.template_id,
          project_ids: args.project_ids,
          notes: args.notes,
        });
        return jsonToolResult({ ...record, credit_cost: 0 });
      } catch (err) {
        return errorToolResult(err, deps.apiKey);
      }
    },
  );
}
