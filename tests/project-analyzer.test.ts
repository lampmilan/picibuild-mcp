import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configureWebExportPreset, parseExportPresetsContent } from '../src/analyzer/export-preset.js';
import { analyzeGodotProject } from '../src/analyzer/project-analyzer.js';
import type { MasterSchema } from '../src/types.js';

const MOCK_SCHEMA: MasterSchema = {
  schema_id: 'godot-4.7.2-stable-web-v1',
  engine_version: '4.7.2-stable',
  platform: 'web',
  build_option_count: 14,
  build_options: [
    { id: 0, name: 'disable_3d', default: false, omitting: 'show', ui_inverted: true },
    { id: 1, name: 'disable_physics_2d', default: false, omitting: 'show', ui_inverted: true },
    { id: 2, name: 'disable_physics_3d', default: false, omitting: 'show', ui_inverted: true, build_dependencies: { disable_3d: false } },
    { id: 3, name: 'disable_navigation_2d', default: false, omitting: 'show', ui_inverted: true },
    { id: 4, name: 'disable_navigation_3d', default: false, omitting: 'show', ui_inverted: true, build_dependencies: { disable_3d: false } },
    { id: 5, name: 'disable_xr', default: true, omitting: 'show', ui_inverted: true },
    { id: 6, name: 'module_godot_physics_2d_enabled', default: true, omitting: 'show' },
    { id: 7, name: 'module_godot_physics_3d_enabled', default: true, omitting: 'show' },
    { id: 8, name: 'module_jolt_physics_enabled', default: true, omitting: 'show' },
    { id: 9, name: 'module_gltf_enabled', default: true, omitting: 'advanced' },
    { id: 10, name: 'module_vorbis_enabled', default: true, omitting: 'advanced' },
    { id: 11, name: 'module_theora_enabled', default: true, omitting: 'advanced' },
    { id: 12, name: 'module_ogg_enabled', default: true, omitting: 'advanced' },
    { id: 13, name: 'alsa', default: false, omitting: 'locked' },
  ],
  runtime_option_count: 4,
  runtime_options: [
    { id: 0, name: 'threads', type: 'bool', default: false },
    { id: 1, name: 'dlink_enabled', type: 'bool', default: false },
    { id: 2, name: 'target', type: 'enum', default: 'template_release', options: ['template_release', 'template_debug'] },
    { id: 3, name: 'wasm_simd', type: 'bool', default: true },
  ],
  class_count: 13,
  classes: [
    { id: 0, name: 'Object', parent: null, default: true, omitting: 'locked' },
    { id: 1, name: 'Node', parent: 'Object', default: true, omitting: 'locked' },
    { id: 2, name: 'CanvasItem', parent: 'Node', default: true, omitting: 'show' },
    { id: 3, name: 'Node2D', parent: 'CanvasItem', default: true, omitting: 'show' },
    { id: 4, name: 'CharacterBody2D', parent: 'Node2D', default: true, omitting: 'show', build_dependencies: { disable_physics_2d: false } },
    { id: 5, name: 'Sprite2D', parent: 'Node2D', default: true, omitting: 'show' },
    { id: 6, name: 'Node3D', parent: 'Node', default: true, omitting: 'show', build_dependencies: { disable_3d: false } },
    { id: 7, name: 'MeshInstance3D', parent: 'Node3D', default: true, omitting: 'show', build_dependencies: { disable_3d: false } },
    { id: 8, name: 'CharacterBody3D', parent: 'Node3D', default: true, omitting: 'show', build_dependencies: { disable_3d: false, disable_physics_3d: false } },
    { id: 9, name: 'HTTPRequest', parent: 'Node', default: true, omitting: 'show' },
    { id: 10, name: 'WebSocketPeer', parent: 'Object', default: true, omitting: 'advanced' },
    { id: 11, name: 'Control', parent: 'CanvasItem', default: true, omitting: 'show' },
    { id: 12, name: 'Button', parent: 'Control', default: true, omitting: 'show' },
  ],
};

const tempDirs: string[] = [];

async function makeTempProject(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picibuild-godot-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('analyzeGodotProject', () => {
  it('analyzes a 2D project and recommends disabling 3D, 3D physics, and unused networking classes', async () => {
    const projectPath = await makeTempProject({
      'project.godot': [
        '[application]',
        'config/name="Pixel Jumper"',
        'config/features=PackedStringArray("4.7", "GL Compatibility")',
        '[autoload]',
        'GameState="*res://scripts/game_state.gd"',
      ].join('\n'),
      '.gitignore': 'ignored_dir/\n',
      'scenes/main.tscn': [
        '[gd_scene load_steps=2 format=3]',
        '[node name="Main" type="Node2D"]',
        '[node name="Player" type="CharacterBody2D" parent="."]',
        '[node name="Sprite" type="Sprite2D" parent="Player"]',
      ].join('\n'),
      'scripts/player.gd': [
        'extends CharacterBody2D',
        'func _ready() -> void:',
        '    var btn := Button.new()',
        '    add_child(btn)',
      ].join('\n'),
      // Should be skipped via .gitignore
      'ignored_dir/unused_3d.tscn': '[node name="Mesh" type="MeshInstance3D"]\n',
      // Should be skipped because .godot/ is always excluded
      '.godot/cache.tscn': '[node name="Mesh" type="MeshInstance3D"]\n',
      // Should be skipped when includeAddons is false
      'addons/plugin/helper.gd': 'extends MeshInstance3D\n',
    });

    const result = await analyzeGodotProject({ projectPath, schema: MOCK_SCHEMA });

    expect(result.metadata.project_name).toBe('Pixel Jumper');
    expect(result.metadata.detected_godot_version).toBe('4.7');
    expect(result.metadata.renderer).toBe('gl_compatibility');
    expect(result.metadata.autoloads).toEqual(['GameState']);

    expect(result.detected_classes).toContain('CharacterBody2D');
    expect(result.detected_classes).toContain('Sprite2D');
    expect(result.detected_classes).toContain('Button');
    expect(result.detected_classes).not.toContain('MeshInstance3D');

    expect(result.recommended_request.build_options.disable_3d).toBe(true);
    expect(result.recommended_request.build_options.disable_physics_3d).toBe(true);
    expect(result.recommended_request.build_options.disable_physics_2d).toBeUndefined();
    expect(result.recommended_request.disabled_classes).toContain('HTTPRequest');
    expect(result.recommended_request.disabled_classes).toContain('WebSocketPeer');
  });

  it('analyzes a 3D project with Jolt physics and keeps 3D enabled while disabling Godot 3D physics', async () => {
    const projectPath = await makeTempProject({
      'project.godot': [
        '[application]',
        'config/name="Arena 3D"',
        'config/features=PackedStringArray("4.7", "GL Compatibility")',
        '[physics]',
        '3d/physics_engine="Jolt Physics"',
      ].join('\n'),
      'scenes/world.tscn': [
        '[node name="World" type="Node3D"]',
        '[node name="Hero" type="CharacterBody3D" parent="."]',
        '[node name="Mesh" type="MeshInstance3D" parent="Hero"]',
      ].join('\n'),
      'scripts/Net.cs': [
        'using Godot;',
        'public partial class Net : Node {',
        '  private HTTPRequest _req = new HTTPRequest();',
        '}',
      ].join('\n'),
      'assets/hero.glb': 'binary-placeholder',
    });

    const result = await analyzeGodotProject({ projectPath, schema: MOCK_SCHEMA });

    expect(result.recommended_request.build_options.disable_3d).toBeUndefined();
    expect(result.recommended_request.build_options.disable_physics_3d).toBeUndefined();
    expect(result.recommended_request.build_options.module_godot_physics_3d_enabled).toBe(false);
    expect(result.recommended_request.build_options.module_jolt_physics_enabled).toBeUndefined();
    expect(result.recommended_request.build_options.module_gltf_enabled).toBeUndefined();
    expect(result.recommended_request.disabled_classes).not.toContain('HTTPRequest');
  });

  it('emits warnings for dynamic ClassDB.instantiate calls and version mismatches', async () => {
    const projectPath = await makeTempProject({
      'project.godot': [
        '[application]',
        'config/features=PackedStringArray("4.3", "GL Compatibility")',
      ].join('\n'),
      'scripts/factory.gd': [
        'extends Node',
        'func spawn(name: String):',
        '    return ClassDB.instantiate(name)',
      ].join('\n'),
    });

    const result = await analyzeGodotProject({ projectPath, schema: MOCK_SCHEMA });

    expect(result.warnings.some((w) => w.includes('ClassDB.instantiate'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('4.3') && w.includes('4.7.2-stable'))).toBe(true);
  });

  it('parses export_presets.cfg and updates custom_template/release with backup & diff', async () => {
    const presetsCfg = [
      '[preset.0]',
      'name="Web"',
      'platform="Web"',
      '',
      '[preset.0.options]',
      'custom_template/debug=""',
      'custom_template/release=""',
      'variant/thread_support=true',
      'variant/extensions_support=true',
      'variant/wasm_simd=false',
      '',
    ].join('\n');

    const parsed = parseExportPresetsContent(presetsCfg);
    expect(parsed.presets).toHaveLength(1);
    expect(parsed.recommendedRuntimeOptions).toEqual({
      threads: true,
      dlink_enabled: true,
      target: 'template_release',
      wasm_simd: false,
    });

    const projectPath = await makeTempProject({
      'project.godot': '[application]\nconfig/name="WebGame"\n',
      'export_presets.cfg': presetsCfg,
    });

    const templatePath = path.join(projectPath, 'templates', 'web_release.zip');

    // Dry run should not modify file
    const dry = await configureWebExportPreset({
      projectPath,
      templatePath,
      target: 'release',
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.diffPreview).toContain('custom_template/release=');
    const unchanged = await fs.readFile(path.join(projectPath, 'export_presets.cfg'), 'utf8');
    expect(unchanged).toContain('custom_template/release=""');

    // Real write creates .bak and updates file
    const applied = await configureWebExportPreset({
      projectPath,
      templatePath,
      target: 'release',
      dryRun: false,
      createBackup: true,
    });
    expect(applied.backupPath).toBe(path.join(projectPath, 'export_presets.cfg.bak'));
    const updated = await fs.readFile(path.join(projectPath, 'export_presets.cfg'), 'utf8');
    expect(updated).toContain(`custom_template/release="${templatePath.replace(/\\/g, '/')}"`);
    const backup = await fs.readFile(applied.backupPath!, 'utf8');
    expect(backup).toBe(presetsCfg);
  });
});
