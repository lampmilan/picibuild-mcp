import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PiciBuildApiClient, type FetchLike } from '../client/api-client.js';
import { SchemaCache } from '../client/schema-cache.js';
import { loadConfig, type PiciBuildConfig } from '../config.js';
import { Logger } from '../logger.js';
import { registerPrompts } from './prompts.js';
import { registerResources } from './resources.js';
import { registerAnalyzerTools } from './tools/analyzer.js';
import { registerBuildTools, type SleepFn } from './tools/builds.js';
import { registerCatalogTools } from './tools/catalog.js';
import { registerDiscoveryTools } from './tools/discovery.js';
import { registerDownloadTools } from './tools/download.js';
import { registerLibraryTools } from './tools/library.js';

export const SERVER_NAME = 'picibuild-mcp';
export const SERVER_VERSION = '0.3.0';

export interface CreateServerOptions {
  config?: PiciBuildConfig;
  fetchImpl?: FetchLike;
  sleep?: SleepFn;
  logger?: Logger;
}

export interface PiciBuildServerContext {
  server: McpServer;
  config: PiciBuildConfig;
  apiClient: PiciBuildApiClient;
  schemaCache: SchemaCache;
  logger: Logger;
}

export function createPiciBuildServer(options: CreateServerOptions = {}): PiciBuildServerContext {
  const config = options.config ?? loadConfig();
  const logger = options.logger ?? new Logger(config.logLevel, config.apiKey);
  const apiClient = new PiciBuildApiClient(config, logger, options.fetchImpl);
  const schemaCache = new SchemaCache(apiClient, config.cacheDir, logger);

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: [
        'PiciBuild (Godot Web Optimizer) MCP Server.',
        'CORE PRINCIPLE — Search First, Compile Second:',
        '1. Call analyze_godot_project (0 credits, local) to inspect the Godot project.',
        '2. Use validate_config and estimate_build_size (0 credits) when customizing build_options or disabled_classes.',
        '3. Call search_templates with mode="compatible" (0 credits, instant) to find the smallest compatible pre-compiled template (check owned: true/false; use diff_templates to compare trade-offs).',
        '4. Only call submit_build (10 credits, 2-10+ min) if no compatible cached template fits or the user explicitly wants a tighter custom strip.',
        '5. Always confirm with the user before spending credits (10 credits for unowned template download or new compilation; 0 credits for already-owned redownload).',
      ].join('\n'),
    },
  );

  registerDiscoveryTools(server, { apiClient, schemaCache, apiKey: config.apiKey });
  registerAnalyzerTools(server, { apiClient, schemaCache, apiKey: config.apiKey });
  registerCatalogTools(server, { apiClient, schemaCache, apiKey: config.apiKey });
  registerBuildTools(server, { apiClient, schemaCache, apiKey: config.apiKey, sleep: options.sleep });
  registerDownloadTools(server, { apiClient, config });
  registerLibraryTools(server, { apiClient, apiKey: config.apiKey });
  registerResources(server, { apiClient });
  registerPrompts(server);

  return { server, config, apiClient, schemaCache, logger };
}
