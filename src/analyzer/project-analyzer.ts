import fs from 'node:fs/promises';
import path from 'node:path';
import type { ClassSchema, MasterSchema, RuntimeOptions } from '../types.js';
import {
  parseExportPresetsContent,
  type WebExportPresetInfo,
} from './export-preset.js';

export interface AnalyzeProjectOptions {
  projectPath: string;
  schema?: MasterSchema;
  includeAddons?: boolean;
  aggressiveClassStripping?: boolean;
  maxFiles?: number;
}

export interface ProjectGodotMetadata {
  project_name?: string;
  detected_godot_version?: string;
  renderer?: string;
  physics_engine_2d?: string;
  physics_engine_3d?: string;
  autoloads: string[];
  xr_enabled: boolean;
}

export interface ProjectAnalysisResult {
  project_path: string;
  metadata: ProjectGodotMetadata;
  schema_id?: string;
  schema_engine_version?: string;
  files_scanned: {
    tscn: number;
    tres: number;
    gd: number;
    cs: number;
    total: number;
  };
  detected_classes: string[];
  required_classes_with_ancestors_count: number;
  detected_asset_extensions: string[];
  export_presets: WebExportPresetInfo[];
  recommended_request: {
    schema_id?: string;
    build_options: Record<string, boolean>;
    disabled_classes: string[];
    runtime_options: RuntimeOptions;
  };
  warnings: string[];
  confidence_notes: string[];
}

const ALWAYS_SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.import', '.mono', '.vs']);
const MAX_READABLE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per text file

interface GitignoreRule {
  pattern: string;
  isDirOnly: boolean;
  regex: RegExp;
}

function compileGitignore(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const isDirOnly = line.endsWith('/');
    const cleaned = line.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!cleaned) continue;
    const escaped = cleaned
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/::DOUBLE_STAR::/g, '.*');
    const regex = line.includes('/')
      ? new RegExp(`^${escaped}(?:/|$)`)
      : new RegExp(`(?:^|/)${escaped}(?:/|$)`);
    rules.push({ pattern: line, isDirOnly, regex });
  }
  return rules;
}

function isIgnored(relPathPosix: string, isDir: boolean, rules: GitignoreRule[]): boolean {
  for (const rule of rules) {
    if (rule.isDirOnly && !isDir) continue;
    if (rule.regex.test(relPathPosix)) return true;
  }
  return false;
}

export function parseProjectGodot(content: string): ProjectGodotMetadata {
  let currentSection = '';
  const props = new Map<string, string>();
  const autoloads: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch && secMatch[1]) {
      currentSection = secMatch[1];
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    props.set(`${currentSection}.${key}`, val);
    if (currentSection === 'autoload') {
      autoloads.push(key);
    }
  }

  const unquote = (v?: string) => (v ? v.replace(/^"(.*)"$/, '$1') : undefined);
  const projectName = unquote(props.get('application.config/name'));

  let detectedVersion: string | undefined;
  let renderer: string | undefined;

  const featuresRaw = props.get('application.config/features') ?? '';
  const featureStrings = [...featuresRaw.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  for (const feat of featureStrings) {
    if (/^\d+\.\d+(?:\.\d+)?$/.test(feat)) {
      detectedVersion = feat;
    } else if (/gl\s*compatibility/i.test(feat)) {
      renderer = 'gl_compatibility';
    } else if (/mobile/i.test(feat)) {
      renderer = 'mobile';
    } else if (/forward\s*\+|forward_plus/i.test(feat)) {
      renderer = 'forward_plus';
    }
  }

  const webRenderMethod = unquote(
    props.get('rendering.renderer/rendering_method.web') ??
      props.get('rendering.renderer/rendering_method'),
  );
  if (webRenderMethod) {
    renderer = webRenderMethod;
  }

  const physics2d = unquote(props.get('physics.2d/physics_engine'));
  const physics3d = unquote(props.get('physics.3d/physics_engine'));
  const xrEnabled =
    props.get('xr.openxr/enabled') === 'true' || props.get('xr.shaders/enabled') === 'true';

  return {
    project_name: projectName,
    detected_godot_version: detectedVersion,
    renderer,
    physics_engine_2d: physics2d,
    physics_engine_3d: physics3d,
    autoloads,
    xr_enabled: xrEnabled,
  };
}

function scanSceneOrResource(content: string, detected: Set<string>): void {
  // Matches [node name="..." type="CharacterBody2D"], [sub_resource type="RectangleShape2D"],
  // [ext_resource type="Texture2D" ...], [gd_resource type="Theme" ...]
  const typeRegex = /\[(?:node|sub_resource|ext_resource|gd_resource)\b[^\]]*\btype="([A-Z][A-Za-z0-9_]*)"/g;
  for (const m of content.matchAll(typeRegex)) {
    if (m[1]) detected.add(m[1]);
  }
}

function scanGdScript(
  content: string,
  relPath: string,
  detected: Set<string>,
  dynamicWarnings: string[],
  knownClassNames?: Set<string>,
): void {
  // Strip single-line comments to reduce false positives.
  const uncommented = content.replace(/#[^\n]*/g, '');

  // extends ClassName
  for (const m of uncommented.matchAll(/\bextends\s+([A-Z][A-Za-z0-9_]*)\b/g)) {
    if (m[1]) detected.add(m[1]);
  }

  // ClassName.new()
  for (const m of uncommented.matchAll(/\b([A-Z][A-Za-z0-9_]*)\.new\s*\(/g)) {
    if (m[1]) detected.add(m[1]);
  }

  // Type annotations: `: ClassName`, `-> ClassName`, `is ClassName`, `as ClassName`, `Array[ClassName]`
  for (const m of uncommented.matchAll(/(?::|->|\bis|\bas)\s*([A-Z][A-Za-z0-9_]*)\b/g)) {
    if (m[1]) detected.add(m[1]);
  }
  for (const m of uncommented.matchAll(/\bArray\[\s*([A-Z][A-Za-z0-9_]*)\s*\]/g)) {
    if (m[1]) detected.add(m[1]);
  }

  // Also check any PascalCase identifier that matches a known Godot schema class (catches singletons & static calls like HTTPRequest, NavigationServer2D, WebSocketPeer, FastNoiseLite, etc.)
  if (knownClassNames) {
    for (const m of uncommented.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})\b/g)) {
      if (m[1] && knownClassNames.has(m[1])) {
        detected.add(m[1]);
      }
    }
  }

  if (/\bClassDB\.instantiate(?:_class)?\s*\(/.test(uncommented)) {
    dynamicWarnings.push(
      `Dynamic instantiation (ClassDB.instantiate) detected in ${relPath}; avoid aggressive class stripping or verify dynamically instantiated classes are preserved.`,
    );
  }
}

function scanCSharp(
  content: string,
  relPath: string,
  detected: Set<string>,
  dynamicWarnings: string[],
  knownClassNames?: Set<string>,
): void {
  const uncommented = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  // class Foo : Node2D
  for (const m of uncommented.matchAll(/\bclass\s+[A-Za-z0-9_]+\s*:\s*([A-Z][A-Za-z0-9_]*)\b/g)) {
    if (m[1]) detected.add(m[1]);
  }
  // new ClassName(
  for (const m of uncommented.matchAll(/\bnew\s+([A-Z][A-Za-z0-9_]*)\s*\(/g)) {
    if (m[1]) detected.add(m[1]);
  }
  // GetNode<ClassName>(
  for (const m of uncommented.matchAll(/\bGetNode(?:OrNull)?<\s*([A-Z][A-Za-z0-9_]*)\s*>/g)) {
    if (m[1]) detected.add(m[1]);
  }
  if (knownClassNames) {
    for (const m of uncommented.matchAll(/\b([A-Z][A-Za-z0-9_]{2,})\b/g)) {
      if (m[1] && knownClassNames.has(m[1])) {
        detected.add(m[1]);
      }
    }
  }

  if (/\bClassDB\.Instantiate\s*\(/.test(uncommented)) {
    dynamicWarnings.push(
      `Dynamic instantiation (ClassDB.Instantiate) detected in ${relPath}; verify dynamically instantiated classes remain enabled.`,
    );
  }
}

function expandWithAncestors(
  seedClasses: Set<string>,
  classByName: Map<string, ClassSchema>,
): Set<string> {
  const required = new Set<string>();
  for (const name of seedClasses) {
    let curr: string | undefined = name;
    while (curr && !required.has(curr)) {
      required.add(curr);
      curr = classByName.get(curr)?.parent ?? undefined;
    }
  }
  return required;
}

function compareMajorMinor(detected: string, engineVersion: string): boolean {
  const d = detected.match(/^(\d+)\.(\d+)/);
  const e = engineVersion.match(/^(\d+)\.(\d+)/);
  if (!d || !e) return true;
  return d[1] === e[1] && d[2] === e[2];
}

export async function analyzeGodotProject(
  options: AnalyzeProjectOptions,
): Promise<ProjectAnalysisResult> {
  const projectPath = path.resolve(options.projectPath);
  const projectGodotPath = path.join(projectPath, 'project.godot');

  let projectGodotContent: string;
  try {
    projectGodotContent = await fs.readFile(projectGodotPath, 'utf8');
  } catch {
    throw new Error(
      `Not a valid Godot project: project.godot not found in "${projectPath}".`,
    );
  }

  const metadata = parseProjectGodot(projectGodotContent);
  const warnings: string[] = [];
  const confidenceNotes: string[] = [];

  if (options.schema && metadata.detected_godot_version) {
    if (!compareMajorMinor(metadata.detected_godot_version, options.schema.engine_version)) {
      warnings.push(
        `Project targets Godot ${metadata.detected_godot_version}, but schema ${options.schema.schema_id} is for Godot ${options.schema.engine_version}. Verify version compatibility before compiling.`,
      );
    }
  }

  // Parse export_presets.cfg if present
  let exportPresets: WebExportPresetInfo[] = [];
  let runtimeOptions: RuntimeOptions = {
    threads: false,
    dlink_enabled: false,
    target: 'template_release',
    wasm_simd: true,
  };
  try {
    const presetsContent = await fs.readFile(path.join(projectPath, 'export_presets.cfg'), 'utf8');
    const parsed = parseExportPresetsContent(presetsContent);
    exportPresets = parsed.presets;
    runtimeOptions = parsed.recommendedRuntimeOptions;
    if (exportPresets.length === 0) {
      confidenceNotes.push(
        'export_presets.cfg exists but has no Web preset; using default Web runtime_options (threads=false, dlink_enabled=false, target=template_release, wasm_simd=true).',
      );
    }
  } catch {
    confidenceNotes.push(
      'No export_presets.cfg found; using default Web runtime_options (threads=false, dlink_enabled=false, target=template_release, wasm_simd=true).',
    );
  }

  // Load .gitignore if present
  let gitignoreRules: GitignoreRule[] = [];
  try {
    const gitignoreContent = await fs.readFile(path.join(projectPath, '.gitignore'), 'utf8');
    gitignoreRules = compileGitignore(gitignoreContent);
  } catch {
    // No .gitignore — fine.
  }

  const knownClassNames = options.schema
    ? new Set(options.schema.classes.map((c) => c.name))
    : undefined;

  const detectedRawClasses = new Set<string>();
  const detectedExtensions = new Set<string>();
  const filesScanned = { tscn: 0, tres: 0, gd: 0, cs: 0, total: 0 };
  const maxFiles = options.maxFiles ?? 5000;
  let truncatedScan = false;

  const walk = async (dir: string): Promise<void> => {
    if (filesScanned.total >= maxFiles) {
      truncatedScan = true;
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (filesScanned.total >= maxFiles) {
        truncatedScan = true;
        return;
      }
      const fullPath = path.join(dir, entry.name);
      const relPosix = path.relative(projectPath, fullPath).split(path.sep).join('/');

      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
        if (!options.includeAddons && relPosix === 'addons') continue;
        if (isIgnored(relPosix, true, gitignoreRules)) continue;
        await walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (isIgnored(relPosix, false, gitignoreRules)) continue;

      const ext = path.extname(entry.name).toLowerCase();
      if (ext) detectedExtensions.add(ext);
      filesScanned.total++;

      if (ext === '.tscn' || ext === '.tres' || ext === '.gd' || ext === '.cs') {
        try {
          const stat = await fs.stat(fullPath);
          if (stat.size > MAX_READABLE_FILE_BYTES) continue;
          const content = await fs.readFile(fullPath, 'utf8');
          if (ext === '.tscn') {
            filesScanned.tscn++;
            scanSceneOrResource(content, detectedRawClasses);
          } else if (ext === '.tres') {
            filesScanned.tres++;
            scanSceneOrResource(content, detectedRawClasses);
          } else if (ext === '.gd') {
            filesScanned.gd++;
            scanGdScript(content, relPosix, detectedRawClasses, warnings, knownClassNames);
          } else if (ext === '.cs') {
            filesScanned.cs++;
            scanCSharp(content, relPosix, detectedRawClasses, warnings, knownClassNames);
          }
        } catch {
          // Skip unreadable files gracefully
        }
      }
    }
  };

  await walk(projectPath);

  if (truncatedScan) {
    warnings.push(
      `Project scan reached the ${maxFiles}-file safety limit; some files were not inspected.`,
    );
  }

  // Filter detected classes to valid schema classes if schema is provided
  const validDetectedClasses = options.schema
    ? new Set([...detectedRawClasses].filter((c) => knownClassNames!.has(c)))
    : detectedRawClasses;

  const recommendedBuildOptions: Record<string, boolean> = {};
  let disabledClasses: string[] = [];
  let requiredWithAncestorsCount = validDetectedClasses.size;

  if (options.schema) {
    const classByName = new Map(options.schema.classes.map((c) => [c.name, c]));
    const optByName = new Map(options.schema.build_options.map((o) => [o.name, o]));
    const requiredClasses = expandWithAncestors(validDetectedClasses, classByName);
    requiredWithAncestorsCount = requiredClasses.size;

    const isEditableOption = (name: string): boolean => {
      const opt = optByName.get(name);
      return Boolean(opt && opt.omitting !== 'locked');
    };

    // Determine which build_dependencies are required by any detected class
    const requiredOptValues = new Map<string, boolean>();
    for (const clsName of requiredClasses) {
      const cls = classByName.get(clsName);
      if (!cls?.build_dependencies) continue;
      for (const [depKey, depVal] of Object.entries(cls.build_dependencies)) {
        requiredOptValues.set(depKey, depVal);
      }
    }

    const hasAnyAsset = (...exts: string[]) => exts.some((e) => detectedExtensions.has(e));
    const hasAnyClassPrefix = (...prefixes: string[]) =>
      [...requiredClasses].some((c) => prefixes.some((p) => c.startsWith(p)));

    // 3D detection
    const uses3D =
      requiredOptValues.get('disable_3d') === false ||
      hasAnyAsset('.glb', '.gltf', '.fbx', '.obj', '.dae', '.blend', '.escn') ||
      hasAnyClassPrefix('Node3D', 'Camera3D', 'MeshInstance3D', 'WorldEnvironment');

    if (!uses3D && isEditableOption('disable_3d')) {
      recommendedBuildOptions.disable_3d = true;
      confidenceNotes.push('No 3D nodes, resources, or 3D model assets detected -> disable_3d=true.');
    }

    // 2D Physics detection
    const usesPhysics2D =
      requiredOptValues.get('disable_physics_2d') === false ||
      hasAnyClassPrefix(
        'PhysicsBody2D',
        'Area2D',
        'CollisionShape2D',
        'CollisionPolygon2D',
        'RayCast2D',
        'ShapeCast2D',
        'Joint2D',
        'PhysicsServer2D',
      );
    if (!usesPhysics2D && isEditableOption('disable_physics_2d')) {
      recommendedBuildOptions.disable_physics_2d = true;
      if (isEditableOption('module_godot_physics_2d_enabled')) {
        recommendedBuildOptions.module_godot_physics_2d_enabled = false;
      }
    }

    // 3D Physics detection
    const usesPhysics3D =
      uses3D &&
      (requiredOptValues.get('disable_physics_3d') === false ||
        hasAnyClassPrefix(
          'PhysicsBody3D',
          'Area3D',
          'CollisionShape3D',
          'CollisionPolygon3D',
          'RayCast3D',
          'ShapeCast3D',
          'Joint3D',
          'PhysicsServer3D',
        ));
    if (!usesPhysics3D && isEditableOption('disable_physics_3d')) {
      recommendedBuildOptions.disable_physics_3d = true;
      if (isEditableOption('module_godot_physics_3d_enabled')) {
        recommendedBuildOptions.module_godot_physics_3d_enabled = false;
      }
      if (isEditableOption('module_jolt_physics_enabled')) {
        recommendedBuildOptions.module_jolt_physics_enabled = false;
      }
    } else if (usesPhysics3D) {
      // If a specific 3D physics engine is configured, we can disable the other
      if (
        metadata.physics_engine_3d &&
        /jolt/i.test(metadata.physics_engine_3d) &&
        isEditableOption('module_godot_physics_3d_enabled')
      ) {
        recommendedBuildOptions.module_godot_physics_3d_enabled = false;
      } else if (
        metadata.physics_engine_3d &&
        /godot/i.test(metadata.physics_engine_3d) &&
        isEditableOption('module_jolt_physics_enabled')
      ) {
        recommendedBuildOptions.module_jolt_physics_enabled = false;
      }
    }

    // Navigation 2D / 3D
    const usesNav2D =
      requiredOptValues.get('disable_navigation_2d') === false ||
      hasAnyClassPrefix('NavigationAgent2D', 'NavigationRegion2D', 'NavigationServer2D', 'NavigationObstacle2D');
    if (!usesNav2D && isEditableOption('disable_navigation_2d')) {
      recommendedBuildOptions.disable_navigation_2d = true;
    }

    const usesNav3D =
      uses3D &&
      (requiredOptValues.get('disable_navigation_3d') === false ||
        hasAnyClassPrefix('NavigationAgent3D', 'NavigationRegion3D', 'NavigationServer3D', 'NavigationObstacle3D'));
    if (!usesNav3D && isEditableOption('disable_navigation_3d')) {
      recommendedBuildOptions.disable_navigation_3d = true;
    }

    // XR / WebXR
    const usesXR =
      metadata.xr_enabled ||
      requiredOptValues.get('disable_xr') === false ||
      hasAnyClassPrefix('XR', 'WebXR', 'OpenXR');
    if (usesXR) {
      if (isEditableOption('disable_xr')) recommendedBuildOptions.disable_xr = false;
      if (isEditableOption('module_webxr_enabled')) recommendedBuildOptions.module_webxr_enabled = true;
    }

    // Optional modules that can be safely disabled when unused
    const moduleChecks: Array<{ opt: string; used: boolean }> = [
      { opt: 'module_csg_enabled', used: uses3D && hasAnyClassPrefix('CSG') },
      { opt: 'module_gridmap_enabled', used: uses3D && requiredClasses.has('GridMap') },
      {
        opt: 'module_gltf_enabled',
        used: uses3D && (hasAnyAsset('.glb', '.gltf') || hasAnyClassPrefix('GLTF')),
      },
      {
        opt: 'module_fbx_enabled',
        used: uses3D && (hasAnyAsset('.fbx') || hasAnyClassPrefix('FBX')),
      },
      { opt: 'module_webrtc_enabled', used: hasAnyClassPrefix('WebRTC') },
      { opt: 'module_enet_enabled', used: hasAnyClassPrefix('ENet') },
      { opt: 'module_websocket_enabled', used: hasAnyClassPrefix('WebSocket') },
      {
        opt: 'module_multiplayer_enabled',
        used: hasAnyClassPrefix('Multiplayer', 'SceneMultiplayer', 'ENet', 'WebRTC', 'WebSocket'),
      },
      { opt: 'module_theora_enabled', used: hasAnyAsset('.ogv') || requiredClasses.has('VideoStreamTheora') },
      { opt: 'module_vorbis_enabled', used: hasAnyAsset('.ogg') || requiredClasses.has('AudioStreamOggVorbis') },
      { opt: 'module_mp3_enabled', used: hasAnyAsset('.mp3') || requiredClasses.has('AudioStreamMP3') },
      { opt: 'module_noise_enabled', used: hasAnyClassPrefix('FastNoiseLite', 'Noise') },
      { opt: 'module_visual_shader_enabled', used: hasAnyClassPrefix('VisualShader') },
    ];

    for (const check of moduleChecks) {
      if (!check.used && isEditableOption(check.opt)) {
        const schemaOpt = optByName.get(check.opt);
        if (schemaOpt && schemaOpt.default === true) {
          recommendedBuildOptions[check.opt] = false;
        }
      }
    }

    // If neither vorbis nor theora is enabled, ogg can also be disabled
    if (
      recommendedBuildOptions.module_vorbis_enabled === false &&
      recommendedBuildOptions.module_theora_enabled === false &&
      isEditableOption('module_ogg_enabled')
    ) {
      recommendedBuildOptions.module_ogg_enabled = false;
    }

    // Compute disabled_classes
    if (options.aggressiveClassStripping) {
      const effectiveOpt = (name: string): boolean => {
        if (name in recommendedBuildOptions) return recommendedBuildOptions[name]!;
        return optByName.get(name)?.default ?? false;
      };
      disabledClasses = options.schema.classes
        .filter((cls) => {
          if (cls.omitting === 'locked' || !cls.default) return false;
          if (requiredClasses.has(cls.name)) return false;
          // Skip classes already disabled by build_options
          if (cls.build_dependencies) {
            for (const [k, v] of Object.entries(cls.build_dependencies)) {
              if (effectiveOpt(k) !== v) return false;
            }
          }
          return true;
        })
        .map((c) => c.name)
        .sort();
      confidenceNotes.push(
        `Aggressive class stripping enabled: ${disabledClasses.length} unused non-locked classes added to disabled_classes.`,
      );
    } else {
      // Conservative mode: only flag high-level optional standalone classes clearly unused
      const candidateOptional = [
        'HTTPRequest',
        'HTTPClient',
        'WebSocketPeer',
        'WebSocketMultiplayerPeer',
        'TCPServer',
        'StreamPeerTCP',
        'UDPServer',
        'PacketPeerUDP',
        'UPNP',
      ];
      disabledClasses = candidateOptional.filter((name) => {
        const cls = classByName.get(name);
        if (!cls || cls.omitting === 'locked' || !cls.default) return false;
        return !requiredClasses.has(name);
      });
    }
  } else {
    confidenceNotes.push(
      'No remote master_schema.json provided; returning raw detected classes without schema-validated build_options.',
    );
  }

  return {
    project_path: projectPath,
    metadata,
    schema_id: options.schema?.schema_id,
    schema_engine_version: options.schema?.engine_version,
    files_scanned: filesScanned,
    detected_classes: [...validDetectedClasses].sort(),
    required_classes_with_ancestors_count: requiredWithAncestorsCount,
    detected_asset_extensions: [...detectedExtensions].sort(),
    export_presets: exportPresets,
    recommended_request: {
      schema_id: options.schema?.schema_id,
      build_options: recommendedBuildOptions,
      disabled_classes: disabledClasses,
      runtime_options: runtimeOptions,
    },
    warnings,
    confidence_notes: confidenceNotes,
  };
}
