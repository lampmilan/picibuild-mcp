import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PiciBuildApiClient } from '../client/api-client.js';

export interface ResourceDeps {
  apiClient: PiciBuildApiClient;
}

export function registerResources(server: McpServer, deps: ResourceDeps): void {
  const readStatus = async (uri: URL) => {
    const [health, schemas] = await Promise.all([
      deps.apiClient.getHealth(),
      deps.apiClient.listSchemas(),
    ]);
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              status: health.status,
              compilation_ready: schemas.compilation_ready ?? health.compilation_ready,
              auth_mode: schemas.auth_mode ?? health.auth_mode,
              billing_enabled: schemas.billing_enabled ?? health.billing_enabled,
              schemas: schemas.schemas,
            },
            null,
            2,
          ),
        },
      ],
    };
  };

  const readCredits = async (uri: URL) => {
    const credits = await deps.apiClient.getCredits();
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              ...credits,
              dashboard_url: deps.apiClient.dashboardUrl,
            },
            null,
            2,
          ),
        },
      ],
    };
  };

  server.registerResource(
    'picibuild-status',
    'picibuild://status',
    {
      title: 'PiciBuild Service Status',
      description: 'Live PiciBuild API health and active Godot Web schemas.',
      mimeType: 'application/json',
    },
    readStatus,
  );

  server.registerResource(
    'picibuild-credits',
    'picibuild://credits',
    {
      title: 'PiciBuild Credit Balance',
      description: 'Current PiciBuild credit balance and pricing table.',
      mimeType: 'application/json',
    },
    readCredits,
  );

  // Spec-compatible aliases
  server.registerResource(
    'godot-optimizer-status',
    'godot-optimizer://status',
    {
      title: 'Godot Web Optimizer Service Status',
      description: 'Live service health and active Godot Web schemas (alias of picibuild://status).',
      mimeType: 'application/json',
    },
    readStatus,
  );

  server.registerResource(
    'godot-optimizer-credits',
    'godot-optimizer://credits',
    {
      title: 'Godot Web Optimizer Credit Balance',
      description: 'Current credit balance and pricing table (alias of picibuild://credits).',
      mimeType: 'application/json',
    },
    readCredits,
  );
}
