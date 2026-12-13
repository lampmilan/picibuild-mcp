import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { zipSync, strToU8 } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { PiciBuildApiClient, type FetchLike } from '../src/client/api-client.js';
import { PiciBuildApiError } from '../src/client/errors.js';
import { queryMasterSchema, SchemaCache } from '../src/client/schema-cache.js';
import type { PiciBuildConfig } from '../src/config.js';
import { Logger, redactSecrets } from '../src/logger.js';
import type { MasterSchema } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picibuild-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeConfig(cacheDir: string, apiKey = 'gwo_super_secret_test_key_12345'): PiciBuildConfig {
  return {
    apiUrl: 'https://api.picibuild.test',
    apiKey,
    dashboardUrl: 'https://picibuild.test',
    cacheDir,
    timeoutMs: 5000,
    allowedDownloadDirs: [cacheDir],
    logLevel: 'silent',
  };
}

const SAMPLE_SCHEMA: MasterSchema = {
  schema_id: 'godot-4.7.2-stable-web-v1',
  engine_version: '4.7.2-stable',
  platform: 'web',
  build_option_count: 2,
  build_options: [
    { id: 0, name: 'disable_3d', label: '3D Engine', default: false, omitting: 'show', ui_inverted: true },
    { id: 1, name: 'alsa', label: 'ALSA Audio', default: false, omitting: 'locked' },
  ],
  runtime_option_count: 1,
  runtime_options: [{ id: 0, name: 'threads', label: 'Multi-Threading', type: 'bool', default: false }],
  class_count: 3,
  classes: [
    { id: 0, name: 'Object', parent: null, default: true, omitting: 'locked' },
    { id: 1, name: 'Node', parent: 'Object', default: true, omitting: 'locked' },
    { id: 2, name: 'HTTPRequest', parent: 'Node', default: true, omitting: 'show' },
  ],
};

describe('PiciBuildApiClient & SchemaCache', () => {
  it('sends X-API-Key, caches schema with ETag/304 + gzip, and supports targeted queries', async () => {
    const cacheDir = await makeTempDir();
    const config = makeConfig(cacheDir);
    const seenHeaders: Array<Record<string, string>> = [];
    let callCount = 0;

    const mockFetch: FetchLike = async (input, init) => {
      callCount++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(headers);
      expect(String(input)).toBe('https://api.picibuild.test/v1/schemas/godot-4.7.2-stable-web-v1');
      expect(headers['X-API-Key']).toBe(config.apiKey);
      expect(headers['Accept-Encoding']).toBe('gzip');

      if (callCount === 1) {
        const gz = gzipSync(Buffer.from(JSON.stringify(SAMPLE_SCHEMA), 'utf8'));
        return new Response(gz, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip',
            ETag: '"schema-etag-v1"',
          },
        });
      }

      expect(headers['If-None-Match']).toBe('"schema-etag-v1"');
      return new Response(null, {
        status: 304,
        headers: { ETag: '"schema-etag-v1"' },
      });
    };

    const logger = new Logger('silent', config.apiKey);
    const client = new PiciBuildApiClient(config, logger, mockFetch);
    const cache = new SchemaCache(client, cacheDir, logger);

    const first = await cache.getSchema('godot-4.7.2-stable-web-v1');
    expect(first.fromCache).toBe(false);
    expect(first.schema.class_count).toBe(3);

    // Second call uses in-memory/disk ETag and gets 304
    const second = await cache.getSchema('godot-4.7.2-stable-web-v1');
    expect(second.fromCache).toBe(true);
    expect(second.schema.schema_id).toBe('godot-4.7.2-stable-web-v1');

    // New SchemaCache instance reads from disk cache and still sends If-None-Match
    const cache2 = new SchemaCache(client, cacheDir, logger);
    const third = await cache2.getSchema('godot-4.7.2-stable-web-v1');
    expect(third.fromCache).toBe(true);

    // Targeted query returns inheritance & locked info without dumping everything
    const queryRes = queryMasterSchema(third.schema, { class_names: ['HTTPRequest', 'MissingClass'] });
    expect(queryRes.classes).toHaveLength(1);
    expect(queryRes.classes![0]!.ancestors).toEqual(['Node', 'Object']);
    expect(queryRes.classes![0]!.locked).toBe(false);
    expect(queryRes.missing_class_names).toEqual(['MissingClass']);
  });

  it('maps 402, 403, 429 (Retry-After) cleanly and redacts API keys', async () => {
    const cacheDir = await makeTempDir();
    const config = makeConfig(cacheDir, 'gwo_live_secret_abc999');
    const logger = new Logger('silent', config.apiKey);

    // 402 Insufficient credits
    const client402 = new PiciBuildApiClient(config, logger, async () =>
      new Response(JSON.stringify({ detail: 'Need 10 credits (key gwo_live_secret_abc999)' }), {
        status: 402,
      }),
    );
    await expect(client402.submitBuild({ schema_id: 'godot-4.7.2-stable-web-v1' })).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(PiciBuildApiError);
        const apiErr = err as PiciBuildApiError;
        expect(apiErr.status).toBe(402);
        expect(apiErr.message).toContain('https://picibuild.test');
        expect(apiErr.message).not.toContain('gwo_live_secret_abc999');
        expect(apiErr.message).toContain('[REDACTED_API_KEY]');
        return true;
      },
    );

    // 429 Rate limit with Retry-After
    const client429 = new PiciBuildApiClient(config, logger, async () =>
      new Response(JSON.stringify({ detail: 'rate limit exceeded' }), {
        status: 429,
        headers: { 'Retry-After': '12' },
      }),
    );
    await expect(client429.searchTemplates({ schema_id: 'godot-4.7.2-stable-web-v1' })).rejects.toSatisfy(
      (err: unknown) => {
        const apiErr = err as PiciBuildApiError;
        expect(apiErr.status).toBe(429);
        expect(apiErr.retryAfterSeconds).toBe(12);
        expect(apiErr.message).toContain('12 second(s)');
        return true;
      },
    );

    expect(redactSecrets('token=gwo_abc12345', 'gwo_abc12345')).toBe('token=[REDACTED_API_KEY]');
  });

  it('supports search-first, waiter-safe cancel, and streaming download', async () => {
    const cacheDir = await makeTempDir();
    const config = makeConfig(cacheDir);
    const logger = new Logger('silent', config.apiKey);
    const zipBytes = zipSync({ 'web_release.wasm': strToU8('fake-wasm-binary') });

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/templates/search') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            schema_id: 'godot-4.7.2-stable-web-v1',
            mode: 'compatible',
            matches: [
              {
                template_id: 'godot-4.7.2-stable-web-v1__' + 'a'.repeat(64),
                build_id: 'a'.repeat(64),
                wasm_size_bytes: 12_500_000,
                zip_size_bytes: 4_200_000,
                exact_match: false,
                extra_enabled_options: ['module_mp3_enabled'],
                extra_enabled_classes: ['HTTPRequest'],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/cancel') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            cancelled: false,
            detached: true,
            remaining_waiters: 1,
            refunded_credits: 10,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/download')) {
        return new Response(Buffer.from(zipBytes), {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const client = new PiciBuildApiClient(config, logger, mockFetch);

    const search = await client.searchTemplates({
      schema_id: 'godot-4.7.2-stable-web-v1',
      build_options: { disable_3d: true },
      mode: 'compatible',
    });
    expect(search.matches).toHaveLength(1);
    expect(search.matches[0]!.build_id).toBe('a'.repeat(64));

    const cancel = await client.cancelBuild('a'.repeat(64));
    expect(cancel.detached).toBe(true);
    expect(cancel.remaining_waiters).toBe(1);
    expect(cancel.refunded_credits).toBe(10);

    const dlResp = await client.downloadBuildResponse('a'.repeat(64));
    const downloaded = Buffer.from(await dlResp.arrayBuffer());
    expect(downloaded.equals(Buffer.from(zipBytes))).toBe(true);
  });
});
