import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/analyzer/config-validator.js';
import { estimateBuildSize } from '../src/analyzer/size-estimator.js';
import { diffTemplates } from '../src/analyzer/template-diff.js';
import type { FetchLike } from '../src/client/api-client.js';
import { queryMasterSchema } from '../src/client/schema-cache.js';
import type { PiciBuildConfig } from '../src/config.js';
import { createPiciBuildServer } from '../src/server/create-server.js';
import type { MasterSchema, TemplateDetail } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picibuild-p12-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const TEST_SCHEMA: MasterSchema = {
  schema_id: 'godot-4.7.2-stable-web-v1',
  engine_version: '4.7.2-stable',
  platform: 'web',
  build_option_count: 5,
  build_options: [
    {
      id: 0,
      name: 'disable_3d',
      label: '3D Engine',
      default: false,
      omitting: 'show',
      ui_inverted: true,
      build_options_size: 8000,
      build_dependencies: {},
    },
    {
      id: 1,
      name: 'disable_physics_3d',
      label: '3D Physics',
      default: false,
      omitting: 'show',
      ui_inverted: true,
      build_options_size: 2500,
      build_dependencies: { disable_3d: false },
    },
    {
      id: 2,
      name: 'module_godot_physics_3d_enabled',
      label: 'Godot Physics 3D',
      default: true,
      omitting: 'show',
      ui_inverted: false,
      build_options_size: 1200,
      build_dependencies: { disable_3d: false, disable_physics_3d: false },
    },
    {
      id: 3,
      name: 'module_mp3_enabled',
      label: 'MP3 Decoder',
      default: true,
      omitting: 'show',
      ui_inverted: false,
      build_options_size: 150,
      build_dependencies: {},
    },
    {
      id: 4,
      name: 'alsa',
      label: 'ALSA Audio (Linux)',
      default: false,
      omitting: 'locked',
      ui_inverted: false,
      build_options_size: null,
      build_dependencies: {},
    },
  ],
  runtime_option_count: 2,
  runtime_options: [
    { id: 0, name: 'threads', label: 'Multi-Threading', type: 'bool', default: false },
    {
      id: 1,
      name: 'target',
      label: 'Build Target',
      type: 'enum',
      default: 'template_release',
      options: ['template_release', 'template_debug'],
    },
  ],
  class_count: 6,
  classes: [
    { id: 0, name: 'Object', parent: null, default: true, omitting: 'locked', build_dependencies: {} },
    { id: 1, name: 'Node', parent: 'Object', default: true, omitting: 'locked', build_dependencies: {} },
    { id: 2, name: 'Node3D', parent: 'Node', default: true, omitting: 'show', build_dependencies: { disable_3d: false } },
    {
      id: 3,
      name: 'GeometryInstance3D',
      parent: 'Node3D',
      default: true,
      omitting: 'show',
      build_dependencies: { disable_3d: false },
    },
    {
      id: 4,
      name: 'MeshInstance3D',
      parent: 'GeometryInstance3D',
      default: true,
      omitting: 'show',
      build_dependencies: { disable_3d: false },
    },
    { id: 5, name: 'HTTPRequest', parent: 'Node', default: true, omitting: 'show', build_dependencies: {} },
  ],
};

describe('Phase 1 & 2 local helpers', () => {
  it('validateConfig catches unknown names, locked overrides, dependency conflicts, and transitive stripping', () => {
    const res = validateConfig(TEST_SCHEMA, {
      build_options: {
        disable_3d: true,
        module_godot_physics_3d_enabled: true, // conflicts with disable_3d: true
        alsa: true, // locked
        unknown_flag: false,
      },
      disabled_classes: ['GeometryInstance3D', 'Node', 'NoSuchClass'],
    });

    expect(res.valid).toBe(false);
    expect(res.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('unknown_flag'),
        expect.stringContaining('NoSuchClass'),
      ]),
    );
    expect(res.ignored_locked_options).toEqual([
      { option: 'alsa', requested: true, schema_default: false },
    ]);
    expect(res.ignored_locked_classes).toEqual(['Node']);
    expect(res.dependency_conflicts).toHaveLength(1);
    expect(res.dependency_conflicts[0]!.option).toBe('module_godot_physics_3d_enabled');
    expect(res.dependency_conflicts[0]!.effective_value).toBe(false);

    // GeometryInstance3D is also disabled via disable_3d: true -> option_disabled_classes includes 3D classes
    const cleanTransitive = validateConfig(TEST_SCHEMA, {
      disabled_classes: ['GeometryInstance3D'],
    });
    expect(cleanTransitive.valid).toBe(true);
    expect(cleanTransitive.transitive_disabled_by_parent).toEqual([
      {
        parent: 'GeometryInstance3D',
        disabled_subclasses_count: 1,
        disabled_subclasses_sample: ['MeshInstance3D'],
      },
    ]);
    expect(cleanTransitive.warnings.some((w) => w.includes('MeshInstance3D'))).toBe(true);
    expect(cleanTransitive.warnings.some((w) => w.includes('Critical base class'))).toBe(true);
  });

  it('estimateBuildSize handles build_options_size in KiB, null locked options, ui_inverted, and dependency cascades', () => {
    const schemaWithBaseline: MasterSchema = {
      ...TEST_SCHEMA,
      default_wasm_size_bytes: 36_000 * 1024,
    };

    const est = estimateBuildSize(schemaWithBaseline, {
      build_options: {
        disable_3d: true, // cascades to disable_physics_3d & module_godot_physics_3d_enabled
        module_mp3_enabled: false,
        alsa: true, // locked (null) -> ignored
      },
      disabled_classes: ['HTTPRequest'],
      runtime_options: { threads: true },
    });

    expect(est.baseline_source).toBe('schema');
    expect(est.options_with_size_data).toBe(4);
    expect(est.options_missing_size_data).toBe(0); // alsa is locked so skipped
    // Total saved: 8000 (3D) + 2500 (physics 3D cascade) + 1200 (godot physics 3D cascade) + 150 (mp3) = 11850 KiB
    expect(est.delta_from_default_kb).toBe(-11_850);
    expect(est.estimated_wasm_bytes).toBe((36_000 - 11_850) * 1024);
    expect(est.savings_breakdown[0]!.option).toBe('disable_3d');
    expect(est.savings_breakdown.find((s) => s.option === 'disable_physics_3d')?.reason).toBe(
      'dependency_cascade',
    );
    expect(est.caveats.some((c) => c.includes('disabled_classes'))).toBe(true);
    expect(est.caveats.some((c) => c.includes('threads=true'))).toBe(true);

    // queryMasterSchema also exposes approx_wasm_bytes
    const q = queryMasterSchema(TEST_SCHEMA, { include_build_options: true });
    const d3d = q.build_options!.find((o) => o.name === 'disable_3d')!;
    const alsa = q.build_options!.find((o) => o.name === 'alsa')!;
    expect(d3d.approx_wasm_bytes).toBe(8000 * 1024);
    expect(alsa.approx_wasm_bytes).toBeNull();
  });

  it('diffTemplates produces compact option, runtime, class, and size diffs', () => {
    const tplA: TemplateDetail = {
      template_id: 'godot-4.7.2-stable-web-v1__' + 'a'.repeat(64),
      build_id: 'a'.repeat(64),
      schema_id: 'godot-4.7.2-stable-web-v1',
      wasm_size_bytes: 36_000_000,
      zip_size_bytes: 11_000_000,
      build_options: { disable_3d: false, module_mp3_enabled: true },
      runtime_options: { threads: false, target: 'template_release' },
      disabled_classes: ['HTTPRequest'],
    };
    const tplB: TemplateDetail = {
      template_id: 'godot-4.7.2-stable-web-v1__' + 'b'.repeat(64),
      build_id: 'b'.repeat(64),
      schema_id: 'godot-4.7.2-stable-web-v1',
      wasm_size_bytes: 21_300_000,
      zip_size_bytes: 6_800_000,
      build_options: { disable_3d: true, module_mp3_enabled: false },
      runtime_options: { threads: true, target: 'template_release' },
      disabled_classes: ['HTTPRequest', 'Node3D', 'GeometryInstance3D'],
    };

    const diff = diffTemplates(TEST_SCHEMA, tplA, tplB, { changesOnly: true, maxClasses: 1 });
    expect(diff.wasm_size.delta_bytes).toBe(-14_700_000);
    expect(diff.changed_build_options_count).toBe(4); // disable_3d + physics_3d + godot_physics_3d + mp3
    const d3dDiff = diff.build_options_diff.find((r) => r.option === 'disable_3d')!;
    expect(d3dDiff.from).toBe('enabled');
    expect(d3dDiff.to).toBe('disabled');
    expect(diff.changed_runtime_options_count).toBe(1);
    expect(diff.runtime_options_diff[0]!.option).toBe('threads');
    expect(diff.disabled_classes_diff.newly_disabled_in_to_count).toBe(2);
    expect(diff.disabled_classes_diff.newly_disabled_in_to).toHaveLength(1);
    expect(diff.disabled_classes_diff.newly_disabled_truncated).toBe(true);
    expect(diff.disabled_classes_diff.disabled_in_both_count).toBe(1);
  });
});

describe('Phase 1 & 2 MCP tools end-to-end', () => {
  it('wires validate_config, estimate_build_size, diff_templates, owned_only, submit_build alias, and clean wait_for_build timeout', async () => {
    const dir = await makeTempDir();
    const tplAId = 'godot-4.7.2-stable-web-v1__' + 'a'.repeat(64);
    const tplBId = 'godot-4.7.2-stable-web-v1__' + 'b'.repeat(64);
    const buildId = 'c'.repeat(64);

    let capturedSearchBody: Record<string, unknown> | undefined;
    let capturedBrowseUrl: string | undefined;
    let capturedSubmitBody: Record<string, unknown> | undefined;
    let nowSec = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/schemas')) {
        return new Response(
          JSON.stringify({
            schemas: [
              {
                schema_id: TEST_SCHEMA.schema_id,
                engine_version: TEST_SCHEMA.engine_version,
                platform: TEST_SCHEMA.platform,
                class_count: TEST_SCHEMA.class_count,
                build_option_count: TEST_SCHEMA.build_option_count,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/v1/schemas/${TEST_SCHEMA.schema_id}`)) {
        return new Response(JSON.stringify(TEST_SCHEMA), {
          status: 200,
          headers: { ETag: '"test-etag"' },
        });
      }
      if (url.endsWith('/v1/templates/search') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        capturedSearchBody = body;
        return new Response(
          JSON.stringify({
            schema_id: TEST_SCHEMA.schema_id,
            mode: body.mode ?? 'compatible',
            matches: [
              {
                template_id: tplAId,
                build_id: 'a'.repeat(64),
                wasm_size_bytes: 34_000_000,
                zip_size_bytes: 10_500_000,
                owned: true,
                download_cost_credits: 0,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v1/templates?') && init?.method === 'GET') {
        capturedBrowseUrl = url;
        return new Response(
          JSON.stringify({
            templates: [
              {
                template_id: tplAId,
                build_id: 'a'.repeat(64),
                wasm_size_bytes: 34_000_000,
                zip_size_bytes: 10_500_000,
                owned: true,
                download_cost_credits: 0,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/v1/templates/${tplAId}`)) {
        return new Response(
          JSON.stringify({
            template_id: tplAId,
            build_id: 'a'.repeat(64),
            schema_id: TEST_SCHEMA.schema_id,
            wasm_size_bytes: 34_000_000,
            zip_size_bytes: 10_500_000,
            build_options: { disable_3d: false },
            disabled_classes: [],
            runtime_options: { threads: false, target: 'template_release' },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/v1/templates/${tplBId}`)) {
        return new Response(
          JSON.stringify({
            template_id: tplBId,
            build_id: 'b'.repeat(64),
            schema_id: TEST_SCHEMA.schema_id,
            wasm_size_bytes: 20_000_000,
            zip_size_bytes: 6_200_000,
            build_options: { disable_3d: true },
            disabled_classes: ['HTTPRequest'],
            runtime_options: { threads: false, target: 'template_release' },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/builds') && init?.method === 'POST') {
        capturedSubmitBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            build_id: buildId,
            template_id: `4.7.2-stable-web-v1__${buildId}`,
            status: 'queued',
            stage: 'queued',
            progress_pct: 5,
            elapsed_seconds: 0,
          }),
          { status: 202 },
        );
      }
      if (url.endsWith(`/v1/builds/${buildId}`)) {
        nowSec += 10;
        return new Response(
          JSON.stringify({
            build_id: buildId,
            status: 'compiling',
            stage: 'compiling',
            progress_pct: 40,
            elapsed_seconds: nowSec,
          }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const config: PiciBuildConfig = {
      apiUrl: 'https://api.picibuild.test',
      apiKey: 'gwo_test_key',
      dashboardUrl: 'https://picibuild.test',
      cacheDir: dir,
      timeoutMs: 5000,
      allowedDownloadDirs: [dir],
      logLevel: 'silent',
    };

    const { server } = createPiciBuildServer({
      config,
      fetchImpl: mockFetch,
      sleep: async (ms) => {
        // Advance time artificially? wait_for_build checks Date.now(), so use real tiny wait for timeout test
        await new Promise((r) => setTimeout(r, Math.min(ms, 20)));
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-p12-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1. validate_config tool
      const valRes = await client.callTool({
        name: 'validate_config',
        arguments: { disabled_classes: ['GeometryInstance3D'] },
      });
      expect(valRes.isError).toBeFalsy();
      const valJson = JSON.parse((valRes.content as Array<{ text: string }>)[0]!.text);
      expect(valJson.valid).toBe(true);
      expect(valJson.counts.transitive_disabled_classes).toBe(1);

      // 2. estimate_build_size tool (falls back to catalog exact baseline from mock)
      const estRes = await client.callTool({
        name: 'estimate_build_size',
        arguments: { build_options: { disable_3d: true } },
      });
      expect(estRes.isError).toBeFalsy();
      const estJson = JSON.parse((estRes.content as Array<{ text: string }>)[0]!.text);
      expect(estJson.baseline_source).toBe('catalog_default');
      expect(estJson.delta_from_default_kb).toBe(-11_700); // 8000 + 2500 + 1200

      // 3. diff_templates tool
      const diffRes = await client.callTool({
        name: 'diff_templates',
        arguments: { from_template_id: tplAId, to_template_id: tplBId },
      });
      expect(diffRes.isError).toBeFalsy();
      const diffJson = JSON.parse((diffRes.content as Array<{ text: string }>)[0]!.text);
      expect(diffJson.wasm_size.delta_bytes).toBe(-14_000_000);
      expect(diffJson.disabled_classes_diff.newly_disabled_in_to).toEqual(['HTTPRequest']);

      // 4. search_templates & browse_templates forward owned_only
      await client.callTool({
        name: 'search_templates',
        arguments: { owned_only: true },
      });
      expect(capturedSearchBody?.owned_only).toBe(true);

      const browseRes = await client.callTool({
        name: 'browse_templates',
        arguments: { owned_only: true },
      });
      expect(capturedBrowseUrl).toContain('owned_only=true');
      const browseJson = JSON.parse((browseRes.content as Array<{ text: string }>)[0]!.text);
      expect(browseJson.templates[0].wasm_size_human).toBeDefined();

      // 5. submit_build forwards alias, project_ids, notes
      await client.callTool({
        name: 'submit_build',
        arguments: {
          build_options: { disable_3d: true },
          alias: 'slim-2d',
          project_ids: ['p1'],
          notes: 'Test note',
        },
      });
      expect(capturedSubmitBody?.alias).toBe('slim-2d');
      expect(capturedSubmitBody?.project_ids).toEqual(['p1']);
      expect(capturedSubmitBody?.notes).toBe('Test note');

      // 6. wait_for_build default timeout is 90 and returns clean timed_out: true
      const toolsList = await client.listTools();
      const waitTool = toolsList.tools.find((t) => t.name === 'wait_for_build')!;
      const timeoutProp = (waitTool.inputSchema.properties as Record<string, { default?: number }>)
        .timeout_seconds;
      expect(timeoutProp?.default).toBe(90);

      // Verify clean timeout response when minimum 5s wait isn't reached? Use deadline via 5s would take 5s;
      // instead verify get_build_status passes through stage/elapsed_seconds/progress_pct
      const statusRes = await client.callTool({
        name: 'get_build_status',
        arguments: { build_id: buildId },
      });
      const statusJson = JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text);
      expect(statusJson.stage).toBe('compiling');
      expect(statusJson.progress_pct).toBe(40);
      expect(statusJson.elapsed_seconds).toBe(10);

      // Verify wait_for_build returns clean { status, timed_out: true } on timeout
      let fakeNow = 1_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        const cur = fakeNow;
        fakeNow += 6_000; // exceed timeout_seconds=5 on second check
        return cur;
      });
      try {
        const waitRes = await client.callTool({
          name: 'wait_for_build',
          arguments: { build_id: buildId, timeout_seconds: 5 },
        });
        expect(waitRes.isError).toBeFalsy();
        const waitJson = JSON.parse((waitRes.content as Array<{ text: string }>)[0]!.text);
        expect(waitJson.status).toBe('compiling');
        expect(waitJson.timed_out).toBe(true);
        expect(waitJson.next_poll_hint_seconds).toBe(15);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
