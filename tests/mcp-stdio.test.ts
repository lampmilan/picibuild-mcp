import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/client/api-client.js';
import type { PiciBuildConfig } from '../src/config.js';
import { createPiciBuildServer } from '../src/server/create-server.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picibuild-mcp-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MCP Server stdio handshake & end-to-end tool execution', () => {
  it('completes a real stdio MCP handshake with dist/index.js and lists tools, resources, and prompts', async () => {
    const distEntry = path.resolve(process.cwd(), 'dist/index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        PICIBUILD_API_URL: 'http://127.0.0.1:9',
        PICIBUILD_LOG_LEVEL: 'info',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'test-stdio-client', version: '1.0.0' });
    await client.connect(transport);

    try {
      const toolsResult = await client.listTools();
      const toolNames = toolsResult.tools.map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'get_service_status',
          'get_schema_info',
          'get_credit_balance',
          'analyze_godot_project',
          'configure_export_preset',
          'validate_config',
          'estimate_build_size',
          'search_templates',
          'browse_templates',
          'get_template',
          'diff_templates',
          'submit_build',
          'get_build_status',
          'wait_for_build',
          'cancel_build',
          'download_template',
          'list_projects',
          'create_project',
          'list_aliases',
          'save_build_alias',
        ]),
      );

      const promptsResult = await client.listPrompts();
      expect(promptsResult.prompts.map((p) => p.name)).toContain('optimize_godot_web_export');

      const resourcesResult = await client.listResources();
      const uris = resourcesResult.resources.map((r) => r.uri);
      expect(uris).toEqual(
        expect.arrayContaining([
          'picibuild://status',
          'picibuild://credits',
          'godot-optimizer://status',
          'godot-optimizer://credits',
        ]),
      );
    } finally {
      await client.close();
    }
  });

  it('executes wait_for_build (with 429 retry + progress) and download_template over InMemoryTransport', async () => {
    const dir = await makeTempDir();
    const buildId = 'b'.repeat(64);
    const zipBytes = zipSync({ 'godot.wasm': strToU8('wasm-binary') });

    let statusPoll = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith(`/v1/builds/${buildId}`)) {
        statusPoll++;
        if (statusPoll === 1) {
          return new Response(JSON.stringify({ build_id: buildId, status: 'compiling' }), {
            status: 200,
          });
        }
        if (statusPoll === 2) {
          return new Response(JSON.stringify({ detail: 'rate limit' }), {
            status: 429,
            headers: { 'Retry-After': '1' },
          });
        }
        return new Response(
          JSON.stringify({
            build_id: buildId,
            status: 'completed',
            wasm_size_bytes: 9_800_000,
            zip_size_bytes: 3_100_000,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/v1/builds/${buildId}/download`)) {
        return new Response(Buffer.from(zipBytes), {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const config: PiciBuildConfig = {
      apiUrl: 'https://api.picibuild.test',
      apiKey: 'gwo_test_key_xyz',
      dashboardUrl: 'https://picibuild.test',
      cacheDir: dir,
      timeoutMs: 5000,
      allowedDownloadDirs: [dir],
      logLevel: 'silent',
    };

    const { server } = createPiciBuildServer({
      config,
      fetchImpl: mockFetch,
      sleep: async () => undefined,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-memory-client', version: '1.0.0' });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const waitRes = await client.callTool({
        name: 'wait_for_build',
        arguments: { build_id: buildId, timeout_seconds: 60 },
      });
      expect(waitRes.isError).toBeFalsy();
      const waitText = (waitRes.content as Array<{ type: string; text: string }>)[0]!.text;
      const parsedWait = JSON.parse(waitText) as { status: string; timed_out: boolean };
      expect(parsedWait.status).toBe('completed');
      expect(parsedWait.timed_out).toBe(false);
      expect(statusPoll).toBe(3);

      const outZip = path.join(dir, 'minimal_web.zip');
      const dlRes = await client.callTool({
        name: 'download_template',
        arguments: { build_id: buildId, output_path: outZip, extract: true },
      });
      expect(dlRes.isError).toBeFalsy();
      const dlText = (dlRes.content as Array<{ type: string; text: string }>)[0]!.text;
      const parsedDl = JSON.parse(dlText) as { zip_valid: boolean; extracted: boolean };
      expect(parsedDl.zip_valid).toBe(true);
      expect(parsedDl.extracted).toBe(true);

      const extractedWasm = await fs.readFile(path.join(dir, 'minimal_web', 'godot.wasm'), 'utf8');
      expect(extractedWasm).toBe('wasm-binary');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
