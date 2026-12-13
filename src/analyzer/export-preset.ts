import fs from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeOptions } from '../types.js';

export interface WebExportPresetInfo {
  presetIndex: number;
  name: string;
  platform: string;
  threads: boolean;
  dlink_enabled: boolean;
  wasm_simd: boolean;
  custom_template_debug: string;
  custom_template_release: string;
}

export interface ParsedExportPresets {
  presets: WebExportPresetInfo[];
  recommendedRuntimeOptions: RuntimeOptions;
}

function unquote(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseBool(val: string | undefined, defaultVal: boolean): boolean {
  if (val === undefined) return defaultVal;
  const norm = val.trim().toLowerCase();
  if (norm === 'true') return true;
  if (norm === 'false') return false;
  return defaultVal;
}

export function parseExportPresetsContent(content: string): ParsedExportPresets {
  const sections = new Map<string, Map<string, string>>();
  let currentSection: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch && sectionMatch[1]) {
      currentSection = sectionMatch[1];
      if (!sections.has(currentSection)) {
        sections.set(currentSection, new Map());
      }
      continue;
    }
    if (currentSection) {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        const key = line.slice(0, eqIdx).trim();
        const value = line.slice(eqIdx + 1).trim();
        sections.get(currentSection)?.set(key, value);
      }
    }
  }

  const webPresets: WebExportPresetInfo[] = [];
  for (const [sectionName, props] of sections.entries()) {
    const m = sectionName.match(/^preset\.(\d+)$/);
    if (!m || !m[1]) continue;
    const idx = Number.parseInt(m[1], 10);
    const platform = unquote(props.get('platform') ?? '');
    if (platform.toLowerCase() !== 'web') continue;

    const opts = sections.get(`preset.${idx}.options`) ?? new Map<string, string>();
    const name = unquote(props.get('name') ?? `Web ${idx}`);
    const threads = parseBool(opts.get('variant/thread_support'), false);
    const dlink_enabled = parseBool(opts.get('variant/extensions_support'), false);
    const wasm_simd = parseBool(opts.get('variant/wasm_simd'), true);
    const custom_template_debug = unquote(opts.get('custom_template/debug') ?? '');
    const custom_template_release = unquote(opts.get('custom_template/release') ?? '');

    webPresets.push({
      presetIndex: idx,
      name,
      platform,
      threads,
      dlink_enabled,
      wasm_simd,
      custom_template_debug,
      custom_template_release,
    });
  }

  const primary = webPresets[0];
  const recommendedRuntimeOptions: RuntimeOptions = {
    threads: primary?.threads ?? false,
    dlink_enabled: primary?.dlink_enabled ?? false,
    target: 'template_release',
    wasm_simd: primary?.wasm_simd ?? true,
  };

  return { presets: webPresets, recommendedRuntimeOptions };
}

export interface ConfigureExportPresetOptions {
  projectPath: string;
  templatePath: string;
  target: 'release' | 'debug';
  presetName?: string;
  dryRun?: boolean;
  createBackup?: boolean;
}

export interface ConfigureExportPresetResult {
  exportPresetsPath: string;
  presetName: string;
  presetIndex: number;
  optionKey: 'custom_template/release' | 'custom_template/debug';
  previousValue: string;
  newValue: string;
  dryRun: boolean;
  backupPath?: string;
  diffPreview: string;
}

function escapeGodotString(value: string): string {
  return value.replace(/\\/g, '/').replace(/"/g, '\\"');
}

export async function configureWebExportPreset(
  options: ConfigureExportPresetOptions,
): Promise<ConfigureExportPresetResult> {
  const exportPresetsPath = path.resolve(options.projectPath, 'export_presets.cfg');
  let original: string;
  try {
    original = await fs.readFile(exportPresetsPath, 'utf8');
  } catch {
    throw new Error(
      `export_presets.cfg not found at ${exportPresetsPath}. Create a Web export preset in Godot Editor first.`,
    );
  }

  const parsed = parseExportPresetsContent(original);
  if (parsed.presets.length === 0) {
    throw new Error(`No Web export preset (platform="Web") found in ${exportPresetsPath}.`);
  }

  let selected = parsed.presets[0]!;
  if (options.presetName) {
    const found = parsed.presets.find(
      (p) => p.name.toLowerCase() === options.presetName!.toLowerCase(),
    );
    if (!found) {
      const available = parsed.presets.map((p) => `"${p.name}"`).join(', ');
      throw new Error(
        `Web preset "${options.presetName}" not found. Available Web presets: ${available}.`,
      );
    }
    selected = found;
  }

  const optionKey: 'custom_template/release' | 'custom_template/debug' =
    options.target === 'debug' ? 'custom_template/debug' : 'custom_template/release';
  const previousValue =
    options.target === 'debug'
      ? selected.custom_template_debug
      : selected.custom_template_release;
  const normalizedTemplatePath = escapeGodotString(path.resolve(options.templatePath));
  const targetSectionHeader = `[preset.${selected.presetIndex}.options]`;
  const replacementLine = `${optionKey}="${normalizedTemplatePath}"`;

  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);

  let sectionStart = -1;
  let sectionEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === targetSectionHeader) {
      sectionStart = i;
      continue;
    }
    if (sectionStart !== -1 && /^\[[^\]]+\]$/.test(trimmed)) {
      sectionEnd = i;
      break;
    }
  }

  const updatedLines = [...lines];
  let replacedIdx = -1;

  if (sectionStart === -1) {
    // Append new options section at the end.
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] !== '') {
      updatedLines.push('');
    }
    updatedLines.push(targetSectionHeader, replacementLine);
    replacedIdx = updatedLines.length - 1;
  } else {
    for (let i = sectionStart + 1; i < sectionEnd; i++) {
      const trimmed = updatedLines[i]!.trim();
      if (trimmed.startsWith(`${optionKey}=`)) {
        updatedLines[i] = replacementLine;
        replacedIdx = i;
        break;
      }
    }
    if (replacedIdx === -1) {
      // Insert before trailing blank lines of the section.
      let insertAt = sectionEnd;
      while (insertAt > sectionStart + 1 && updatedLines[insertAt - 1]?.trim() === '') {
        insertAt--;
      }
      updatedLines.splice(insertAt, 0, replacementLine);
      replacedIdx = insertAt;
    }
  }

  const updatedContent = updatedLines.join(eol);
  const diffPreview = [
    `--- ${exportPresetsPath}`,
    `+++ ${exportPresetsPath}`,
    `@@ ${targetSectionHeader} @@`,
    `- ${optionKey}="${previousValue}"`,
    `+ ${replacementLine}`,
  ].join('\n');

  const dryRun = options.dryRun ?? false;
  let backupPath: string | undefined;

  if (!dryRun) {
    if (options.createBackup !== false) {
      backupPath = `${exportPresetsPath}.bak`;
      await fs.writeFile(backupPath, original, 'utf8');
    }
    await fs.writeFile(exportPresetsPath, updatedContent, 'utf8');
  }

  return {
    exportPresetsPath,
    presetName: selected.name,
    presetIndex: selected.presetIndex,
    optionKey,
    previousValue,
    newValue: normalizedTemplatePath,
    dryRun,
    backupPath,
    diffPreview,
  };
}
