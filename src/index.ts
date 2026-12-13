#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createPiciBuildServer, SERVER_NAME, SERVER_VERSION } from './server/create-server.js';

async function main(): Promise<void> {
  const { server, config, logger } = createPiciBuildServer();
  const transport = new StdioServerTransport();

  logger.info(`Starting ${SERVER_NAME} v${SERVER_VERSION} (stdio)`, {
    apiUrl: config.apiUrl,
    hasApiKey: Boolean(config.apiKey),
    cacheDir: config.cacheDir,
  });

  await server.connect(transport);
  logger.info(`${SERVER_NAME} connected on stdio`);
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[picibuild-mcp] Fatal startup error: ${message}\n`);
  process.exit(1);
});
