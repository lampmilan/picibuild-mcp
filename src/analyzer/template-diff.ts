import type { MasterSchema, TemplateDetail } from '../types.js';
import { formatBytes } from '../server/tool-helpers.js';
import {
  isOptionFeatureEnabled,
  normalizeConfigOptions,
} from './config-validator.js';

export interface BuildOptionDiffEntry {
  option: string;
  label: string;
  from: 'enabled' | 'disabled';
  to: 'enabled' | 'disabled';
  from_raw: boolean;
  to_raw: boolean;
  size_kb: number | null;
  changed: boolean;
}

export interface RuntimeOptionDiffEntry {
  option: string;
  label: string;
  from: boolean | string | null;
  to: boolean | string | null;
  changed: boolean;
}

export interface SizeDiffSummary {
  from_bytes: number | null;
  to_bytes: number | null;
  from_human: string;
  to_human: string;
  delta_bytes: number | null;
  delta_human: string;
  delta_pct: number | null;
}

export interface TemplateDiffResult {
  schema_id: string;
  from_template_id: string;
  to_template_id: string;
  from_build_id: string;
  to_build_id: string;
  wasm_size: SizeDiffSummary;
  zip_size: SizeDiffSummary;
  changed_build_options_count: number;
  build_options_diff: BuildOptionDiffEntry[];
  changed_runtime_options_count: number;
  runtime_options_diff: RuntimeOptionDiffEntry[];
  disabled_classes_diff: {
    newly_disabled_in_to_count: number;
    newly_disabled_in_to: string[];
    newly_disabled_truncated: boolean;
    newly_enabled_in_to_count: number;
    newly_enabled_in_to: string[];
    newly_enabled_truncated: boolean;
    disabled_in_both_count: number;
  };
}

export interface DiffTemplatesOptions {
  changesOnly?: boolean;
  maxClasses?: number;
}

function summarizeSizeDiff(
  fromBytes: number | null | undefined,
  toBytes: number | null | undefined,
): SizeDiffSummary {
  const fromVal = typeof fromBytes === 'number' ? fromBytes : null;
  const toVal = typeof toBytes === 'number' ? toBytes : null;
  const delta = fromVal !== null && toVal !== null ? toVal - fromVal : null;
  const deltaHuman =
    delta === null
      ? 'unknown'
      : delta === 0
        ? '0 B'
        : `${delta > 0 ? '+' : '-'}${formatBytes(Math.abs(delta))}`;
  const deltaPct =
    delta !== null && fromVal !== null && fromVal > 0
      ? Math.round((delta / fromVal) * 1000) / 10
      : null;

  return {
    from_bytes: fromVal,
    to_bytes: toVal,
    from_human: formatBytes(fromVal),
    to_human: formatBytes(toVal),
    delta_bytes: delta,
    delta_human: deltaHuman,
    delta_pct: deltaPct,
  };
}

/**
 * Compare two cached templates' sizes, effective build options, runtime options,
 * and disabled classes (ported from frontend BuildCompareModal).
 */
export function diffTemplates(
  schema: MasterSchema,
  fromTemplate: TemplateDetail,
  toTemplate: TemplateDetail,
  options: DiffTemplatesOptions = {},
): TemplateDiffResult {
  const changesOnly = options.changesOnly ?? true;
  const maxClasses = Math.max(1, Math.min(options.maxClasses ?? 50, 500));

  const fromNorm = normalizeConfigOptions(schema, {
    build_options: fromTemplate.build_options,
    runtime_options: fromTemplate.runtime_options,
  });
  const toNorm = normalizeConfigOptions(schema, {
    build_options: toTemplate.build_options,
    runtime_options: toTemplate.runtime_options,
  });

  const touchedBuildOpts = new Set<string>([
    ...Object.keys(fromTemplate.build_options ?? {}),
    ...Object.keys(toTemplate.build_options ?? {}),
  ]);

  const buildDiff: BuildOptionDiffEntry[] = [];
  let changedBuildCount = 0;

  for (const opt of schema.build_options) {
    const fromRaw = fromNorm.effectiveBuildOptions[opt.name] ?? opt.default;
    const toRaw = toNorm.effectiveBuildOptions[opt.name] ?? opt.default;
    const changed = fromRaw !== toRaw;
    if (changed) changedBuildCount++;
    if (changesOnly && !changed) continue;
    if (!changesOnly && !changed && !touchedBuildOpts.has(opt.name)) continue;

    const fromEnabled = isOptionFeatureEnabled(opt, fromRaw);
    const toEnabled = isOptionFeatureEnabled(opt, toRaw);

    buildDiff.push({
      option: opt.name,
      label: opt.label ?? opt.name,
      from: fromEnabled ? 'enabled' : 'disabled',
      to: toEnabled ? 'enabled' : 'disabled',
      from_raw: fromRaw,
      to_raw: toRaw,
      size_kb: typeof opt.build_options_size === 'number' ? opt.build_options_size : null,
      changed,
    });
  }

  buildDiff.sort((a, b) => {
    if (a.changed !== b.changed) return a.changed ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  const runtimeDiff: RuntimeOptionDiffEntry[] = [];
  let changedRuntimeCount = 0;
  const seenRuntime = new Set<string>();

  for (const rt of schema.runtime_options ?? []) {
    seenRuntime.add(rt.name);
    const fromVal = fromNorm.effectiveRuntimeOptions[rt.name] ?? rt.default;
    const toVal = toNorm.effectiveRuntimeOptions[rt.name] ?? rt.default;
    const changed = fromVal !== toVal;
    if (changed) changedRuntimeCount++;
    if (changesOnly && !changed) continue;
    runtimeDiff.push({
      option: rt.name,
      label: rt.label ?? rt.name,
      from: fromVal,
      to: toVal,
      changed,
    });
  }

  for (const name of new Set([
    ...Object.keys(fromTemplate.runtime_options ?? {}),
    ...Object.keys(toTemplate.runtime_options ?? {}),
  ])) {
    if (seenRuntime.has(name)) continue;
    const fromVal = (fromTemplate.runtime_options as Record<string, boolean | string> | undefined)?.[name] ?? null;
    const toVal = (toTemplate.runtime_options as Record<string, boolean | string> | undefined)?.[name] ?? null;
    const changed = fromVal !== toVal;
    if (changed) changedRuntimeCount++;
    if (changesOnly && !changed) continue;
    runtimeDiff.push({
      option: name,
      label: name,
      from: fromVal,
      to: toVal,
      changed,
    });
  }

  const fromDisabled = new Set(fromTemplate.disabled_classes ?? []);
  const toDisabled = new Set(toTemplate.disabled_classes ?? []);

  const newlyDisabledInTo: string[] = [];
  const newlyEnabledInTo: string[] = [];
  let disabledInBothCount = 0;

  for (const clsName of new Set([...fromDisabled, ...toDisabled])) {
    const inFrom = fromDisabled.has(clsName);
    const inTo = toDisabled.has(clsName);
    if (!inFrom && inTo) {
      newlyDisabledInTo.push(clsName);
    } else if (inFrom && !inTo) {
      newlyEnabledInTo.push(clsName);
    } else {
      disabledInBothCount++;
    }
  }

  newlyDisabledInTo.sort();
  newlyEnabledInTo.sort();

  return {
    schema_id: toTemplate.schema_id ?? fromTemplate.schema_id ?? schema.schema_id,
    from_template_id: fromTemplate.template_id,
    to_template_id: toTemplate.template_id,
    from_build_id: fromTemplate.build_id,
    to_build_id: toTemplate.build_id,
    wasm_size: summarizeSizeDiff(fromTemplate.wasm_size_bytes, toTemplate.wasm_size_bytes),
    zip_size: summarizeSizeDiff(fromTemplate.zip_size_bytes, toTemplate.zip_size_bytes),
    changed_build_options_count: changedBuildCount,
    build_options_diff: buildDiff,
    changed_runtime_options_count: changedRuntimeCount,
    runtime_options_diff: runtimeDiff,
    disabled_classes_diff: {
      newly_disabled_in_to_count: newlyDisabledInTo.length,
      newly_disabled_in_to: newlyDisabledInTo.slice(0, maxClasses),
      newly_disabled_truncated: newlyDisabledInTo.length > maxClasses,
      newly_enabled_in_to_count: newlyEnabledInTo.length,
      newly_enabled_in_to: newlyEnabledInTo.slice(0, maxClasses),
      newly_enabled_truncated: newlyEnabledInTo.length > maxClasses,
      disabled_in_both_count: disabledInBothCount,
    },
  };
}
