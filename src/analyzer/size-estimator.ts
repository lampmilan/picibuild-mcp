import type { MasterSchema, RuntimeOptions } from '../types.js';
import { formatBytes } from '../server/tool-helpers.js';
import {
  isOptionFeatureEnabled,
  normalizeConfigOptions,
} from './config-validator.js';

const HEURISTIC_WEB_DEFAULT_WASM_KB = 36_200;
const HEURISTIC_ZIP_RATIO = 0.31;

export interface SizeSavingsEntry {
  option: string;
  label: string;
  default_enabled: boolean;
  effective_enabled: boolean;
  size_kb: number;
  delta_kb: number;
  delta_bytes: number;
  reason: 'explicit' | 'dependency_cascade';
}

export interface EstimateBuildSizeInput {
  build_options?: Record<string, boolean>;
  disabled_classes?: string[];
  runtime_options?: RuntimeOptions;
  catalog_default?: {
    wasm_size_bytes?: number | null;
    zip_size_bytes?: number | null;
  };
}

export type BaselineSource = 'schema' | 'catalog_default' | 'heuristic_web_default';

export interface EstimateBuildSizeResult {
  schema_id: string;
  baseline_source: BaselineSource;
  baseline_wasm_bytes: number;
  baseline_wasm_human: string;
  delta_from_default_kb: number;
  delta_from_default_bytes: number;
  estimated_wasm_bytes: number;
  estimated_wasm_human: string;
  estimated_zip_bytes: number;
  estimated_zip_human: string;
  options_with_size_data: number;
  options_missing_size_data: number;
  savings_breakdown: SizeSavingsEntry[];
  warnings: string[];
  caveats: string[];
}

function resolveBaselineWasmBytes(
  schema: MasterSchema,
  catalogDefault?: EstimateBuildSizeInput['catalog_default'],
): { bytes: number; source: BaselineSource } {
  if (typeof schema.default_wasm_size_bytes === 'number' && schema.default_wasm_size_bytes > 0) {
    return { bytes: Math.round(schema.default_wasm_size_bytes), source: 'schema' };
  }
  if (typeof schema.baseline_wasm_bytes === 'number' && schema.baseline_wasm_bytes > 0) {
    return { bytes: Math.round(schema.baseline_wasm_bytes), source: 'schema' };
  }
  if (typeof schema.default_wasm_kb === 'number' && schema.default_wasm_kb > 0) {
    return { bytes: Math.round(schema.default_wasm_kb * 1024), source: 'schema' };
  }
  if (typeof schema.baseline_wasm_kb === 'number' && schema.baseline_wasm_kb > 0) {
    return { bytes: Math.round(schema.baseline_wasm_kb * 1024), source: 'schema' };
  }
  if (
    catalogDefault &&
    typeof catalogDefault.wasm_size_bytes === 'number' &&
    catalogDefault.wasm_size_bytes > 0
  ) {
    return { bytes: Math.round(catalogDefault.wasm_size_bytes), source: 'catalog_default' };
  }
  return { bytes: HEURISTIC_WEB_DEFAULT_WASM_KB * 1024, source: 'heuristic_web_default' };
}

/**
 * Estimate WebAssembly and ZIP sizes using per-option `build_options_size` (in KiB).
 */
export function estimateBuildSize(
  schema: MasterSchema,
  input: EstimateBuildSizeInput = {},
): EstimateBuildSizeResult {
  const normalized = normalizeConfigOptions(schema, {
    build_options: input.build_options,
    disabled_classes: input.disabled_classes,
    runtime_options: input.runtime_options,
  });

  if (normalized.errors.length > 0) {
    throw new Error(normalized.errors.join(' '));
  }

  const requestedBuild = input.build_options ?? {};
  const cascadedSet = new Set(normalized.cascadedBuildOptions);

  let optionsWithSizeData = 0;
  let optionsMissingSizeData = 0;
  let deltaKb = 0;
  const savingsBreakdown: SizeSavingsEntry[] = [];

  for (const opt of schema.build_options) {
    if (opt.omitting === 'locked') {
      continue;
    }
    const sizeKb = opt.build_options_size;
    if (typeof sizeKb !== 'number' || !Number.isFinite(sizeKb)) {
      optionsMissingSizeData++;
      continue;
    }
    optionsWithSizeData++;

    const defaultEnabled = isOptionFeatureEnabled(opt, opt.default);
    const effectiveRaw = normalized.effectiveBuildOptions[opt.name] ?? opt.default;
    const effectiveEnabled = isOptionFeatureEnabled(opt, effectiveRaw);

    if (defaultEnabled === effectiveEnabled) {
      continue;
    }

    const optDeltaKb = effectiveEnabled ? sizeKb : -sizeKb;
    deltaKb += optDeltaKb;

    const isExplicit =
      opt.name in requestedBuild && !cascadedSet.has(opt.name);

    savingsBreakdown.push({
      option: opt.name,
      label: opt.label ?? opt.name,
      default_enabled: defaultEnabled,
      effective_enabled: effectiveEnabled,
      size_kb: Math.round(sizeKb * 100) / 100,
      delta_kb: Math.round(optDeltaKb * 100) / 100,
      delta_bytes: Math.round(optDeltaKb * 1024),
      reason: isExplicit ? 'explicit' : 'dependency_cascade',
    });
  }

  savingsBreakdown.sort((a, b) => Math.abs(b.delta_kb) - Math.abs(a.delta_kb));

  const baseline = resolveBaselineWasmBytes(schema, input.catalog_default);
  const deltaBytes = Math.round(deltaKb * 1024);
  const estimatedWasmBytes = Math.max(0, baseline.bytes + deltaBytes);

  const zipRatio =
    input.catalog_default &&
    typeof input.catalog_default.zip_size_bytes === 'number' &&
    input.catalog_default.zip_size_bytes > 0 &&
    typeof input.catalog_default.wasm_size_bytes === 'number' &&
    input.catalog_default.wasm_size_bytes > 0
      ? input.catalog_default.zip_size_bytes / input.catalog_default.wasm_size_bytes
      : HEURISTIC_ZIP_RATIO;

  const estimatedZipBytes = Math.max(0, Math.round(estimatedWasmBytes * zipRatio));

  const caveats: string[] = [];
  if (optionsWithSizeData === 0) {
    caveats.push(
      'This schema does not include per-option build_options_size weights yet; delta_from_default_bytes is 0.',
    );
  }
  if (baseline.source === 'heuristic_web_default') {
    caveats.push(
      `Using heuristic Godot Web default baseline (${formatBytes(baseline.bytes)}) because neither the schema nor the catalog returned a default build baseline.`,
    );
  }
  if ((input.disabled_classes?.length ?? 0) > 0) {
    caveats.push(
      `disabled_classes (${input.disabled_classes!.length} class(es)) is not modeled by build_options_size; the compiled binary may be smaller than this option-level estimate.`,
    );
  }

  const rt = normalized.effectiveRuntimeOptions;
  const nonDefaultRuntime: string[] = [];
  if (rt.target && rt.target !== 'template_release') nonDefaultRuntime.push(`target=${rt.target}`);
  if (rt.threads === true) nonDefaultRuntime.push('threads=true');
  if (rt.dlink_enabled === true) nonDefaultRuntime.push('dlink_enabled=true');
  if (rt.wasm_simd === false) nonDefaultRuntime.push('wasm_simd=false');
  if (nonDefaultRuntime.length > 0) {
    caveats.push(
      `Non-default runtime_options (${nonDefaultRuntime.join(', ')}) can shift final WASM/ZIP size beyond build_options_size deltas.`,
    );
  }

  caveats.push('Estimated ZIP size uses approximate compression ratio and is a rough guide.');

  return {
    schema_id: schema.schema_id,
    baseline_source: baseline.source,
    baseline_wasm_bytes: baseline.bytes,
    baseline_wasm_human: formatBytes(baseline.bytes),
    delta_from_default_kb: Math.round(deltaKb * 100) / 100,
    delta_from_default_bytes: deltaBytes,
    estimated_wasm_bytes: estimatedWasmBytes,
    estimated_wasm_human: formatBytes(estimatedWasmBytes),
    estimated_zip_bytes: estimatedZipBytes,
    estimated_zip_human: formatBytes(estimatedZipBytes),
    options_with_size_data: optionsWithSizeData,
    options_missing_size_data: optionsMissingSizeData,
    savings_breakdown: savingsBreakdown,
    warnings: normalized.warnings,
    caveats,
  };
}
