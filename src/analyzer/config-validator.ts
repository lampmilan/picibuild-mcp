import type {
  BuildOptionSchema,
  ClassSchema,
  MasterSchema,
  RuntimeOptionSchema,
  RuntimeOptions,
} from '../types.js';

export const RISKY_BASE_CLASSES = new Set([
  'Script',
  'GDScript',
  'Shader',
  'Material',
  'GeometryInstance3D',
  'MeshInstance3D',
  'Node2D',
  'Node3D',
  'Control',
  'CanvasItem',
  'Camera2D',
  'Camera3D',
  'Viewport',
  'AudioStreamPlayer',
]);

export interface OptionDependencyConflict {
  option: string;
  requested_value: boolean;
  effective_value: boolean;
  unmet_dependencies: Array<{
    dependency: string;
    required: boolean;
    actual: boolean;
  }>;
}

export interface NormalizedConfigResult {
  errors: string[];
  warnings: string[];
  effectiveBuildOptions: Record<string, boolean>;
  effectiveRuntimeOptions: Record<string, boolean | string>;
  ignoredLockedOptions: Array<{ option: string; requested: boolean; schema_default: boolean }>;
  dependencyConflicts: OptionDependencyConflict[];
  cascadedBuildOptions: string[];
}

export interface ValidateConfigInput {
  build_options?: Record<string, boolean>;
  disabled_classes?: string[];
  runtime_options?: RuntimeOptions | Record<string, boolean | string>;
}

export interface TransitiveDisabledGroup {
  parent: string;
  disabled_subclasses_count: number;
  disabled_subclasses_sample: string[];
}

export interface ValidateConfigResult {
  valid: boolean;
  schema_id: string;
  errors: string[];
  warnings: string[];
  dependency_conflicts: OptionDependencyConflict[];
  ignored_locked_options: Array<{ option: string; requested: boolean; schema_default: boolean }>;
  ignored_locked_classes: string[];
  transitive_disabled_by_parent: TransitiveDisabledGroup[];
  counts: {
    explicit_disabled_classes: number;
    transitive_disabled_classes: number;
    option_disabled_classes: number;
    total_effective_disabled_classes: number;
    enabled_classes: number;
  };
}

export function isOptionUiInactive(opt: BuildOptionSchema): boolean {
  return opt.ui_inverted !== undefined ? opt.ui_inverted : opt.name.startsWith('disable_');
}

export function isOptionFeatureEnabled(opt: BuildOptionSchema, rawValue: boolean): boolean {
  return isOptionUiInactive(opt) ? !rawValue : rawValue;
}

function topologicalOptionOrder(options: BuildOptionSchema[]): BuildOptionSchema[] {
  const byName = new Map<string, BuildOptionSchema>();
  const dependents = new Map<string, string[]>();
  const indegree = new Map<string, number>();

  for (const opt of options) {
    byName.set(opt.name, opt);
    dependents.set(opt.name, []);
    indegree.set(opt.name, 0);
  }

  for (const opt of options) {
    const deps = opt.build_dependencies ?? {};
    for (const depName of Object.keys(deps)) {
      if (!byName.has(depName) || depName === opt.name) continue;
      dependents.get(depName)!.push(opt.name);
      indegree.set(opt.name, (indegree.get(opt.name) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const opt of options) {
    if ((indegree.get(opt.name) ?? 0) === 0) {
      queue.push(opt.name);
    }
  }

  const ordered: BuildOptionSchema[] = [];
  while (queue.length > 0) {
    const name = queue.shift()!;
    const opt = byName.get(name);
    if (opt) ordered.push(opt);
    for (const child of dependents.get(name) ?? []) {
      const next = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, next);
      if (next === 0) {
        queue.push(child);
      }
    }
  }

  if (ordered.length !== options.length) {
    return [...options];
  }
  return ordered;
}

function topologicalClassOrder(classes: ClassSchema[]): {
  ordered: ClassSchema[];
  byName: Map<string, ClassSchema>;
  childrenByParent: Map<string, string[]>;
} {
  const byName = new Map<string, ClassSchema>();
  const childrenByParent = new Map<string, string[]>();

  for (const cls of classes) {
    byName.set(cls.name, cls);
    if (cls.parent) {
      const children = childrenByParent.get(cls.parent) ?? [];
      children.push(cls.name);
      childrenByParent.set(cls.parent, children);
    }
  }

  const queue: ClassSchema[] = [];
  for (const cls of classes) {
    if (!cls.parent || !byName.has(cls.parent)) {
      queue.push(cls);
    }
  }

  const ordered: ClassSchema[] = [];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const cls = queue.shift()!;
    if (seen.has(cls.name)) continue;
    seen.add(cls.name);
    ordered.push(cls);
    for (const childName of childrenByParent.get(cls.name) ?? []) {
      const child = byName.get(childName);
      if (child && !seen.has(child.name)) {
        queue.push(child);
      }
    }
  }

  for (const cls of classes) {
    if (!seen.has(cls.name)) ordered.push(cls);
  }

  return { ordered, byName, childrenByParent };
}

/**
 * Resolve effective build/runtime options using the same locked-default and
 * dependency-propagation rules as `MasterSchema.normalize()` on the backend.
 */
export function normalizeConfigOptions(
  schema: MasterSchema,
  input: ValidateConfigInput = {},
): NormalizedConfigResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const ignoredLockedOptions: Array<{ option: string; requested: boolean; schema_default: boolean }> = [];
  const dependencyConflicts: OptionDependencyConflict[] = [];
  const cascadedBuildOptions: string[] = [];

  const optionByName = new Map<string, BuildOptionSchema>();
  const effectiveBuildOptions: Record<string, boolean> = {};
  for (const opt of schema.build_options) {
    optionByName.set(opt.name, opt);
    effectiveBuildOptions[opt.name] = opt.default;
  }

  const requestedBuild = input.build_options ?? {};
  for (const [name, value] of Object.entries(requestedBuild)) {
    const opt = optionByName.get(name);
    if (!opt) {
      errors.push(`Unknown build_option "${name}" for schema ${schema.schema_id}.`);
      continue;
    }
    if (typeof value !== 'boolean') {
      errors.push(`Build option "${name}" must be a boolean.`);
      continue;
    }
    if (opt.omitting === 'locked') {
      if (value !== opt.default) {
        ignoredLockedOptions.push({ option: name, requested: value, schema_default: opt.default });
        warnings.push(
          `Build option "${name}" is locked for Web (${opt.default}); requested value ${value} will be ignored.`,
        );
      }
      continue;
    }
    effectiveBuildOptions[name] = value;
  }

  const orderedOptions = topologicalOptionOrder(schema.build_options);
  for (const opt of orderedOptions) {
    if (opt.omitting === 'locked') continue;
    const deps = opt.build_dependencies ?? {};
    const depEntries = Object.entries(deps);
    if (depEntries.length === 0) continue;

    const unmet: Array<{ dependency: string; required: boolean; actual: boolean }> = [];
    for (const [depName, required] of depEntries) {
      const actual = Boolean(effectiveBuildOptions[depName]);
      if (actual !== required) {
        unmet.push({ dependency: depName, required, actual });
      }
    }

    if (unmet.length > 0) {
      const disabledValue = isOptionUiInactive(opt);
      const previous = effectiveBuildOptions[opt.name]!;
      effectiveBuildOptions[opt.name] = disabledValue;
      if (previous !== disabledValue) {
        cascadedBuildOptions.push(opt.name);
        if (opt.name in requestedBuild) {
          dependencyConflicts.push({
            option: opt.name,
            requested_value: requestedBuild[opt.name]!,
            effective_value: disabledValue,
            unmet_dependencies: unmet,
          });
          const depSummary = unmet
            .map((u) => `${u.dependency}=${u.required} (got ${u.actual})`)
            .join(', ');
          warnings.push(
            `Build option "${opt.name}" requested ${requestedBuild[opt.name]} will be forced to ${disabledValue} due to unmet build_dependencies: ${depSummary}.`,
          );
        }
      }
    }
  }

  const runtimeSpecs = new Map<string, RuntimeOptionSchema>();
  const effectiveRuntimeOptions: Record<string, boolean | string> = {};
  for (const rt of schema.runtime_options ?? []) {
    runtimeSpecs.set(rt.name, rt);
    effectiveRuntimeOptions[rt.name] = rt.default;
  }

  if (input.runtime_options) {
    for (const [name, value] of Object.entries(input.runtime_options)) {
      const spec = runtimeSpecs.get(name);
      if (!spec) {
        errors.push(`Unknown runtime_option "${name}" for schema ${schema.schema_id}.`);
        continue;
      }
      if (spec.type === 'bool') {
        if (typeof value !== 'boolean') {
          errors.push(`Runtime option "${name}" must be a boolean.`);
          continue;
        }
      } else if (spec.type === 'enum') {
        if (typeof value !== 'string' || !(spec.options ?? []).includes(value)) {
          errors.push(
            `Runtime option "${name}" must be one of: ${(spec.options ?? []).join(', ')}.`,
          );
          continue;
        }
      }
      if ((spec as RuntimeOptionSchema & { omitting?: string }).omitting === 'locked') {
        if (value !== spec.default) {
          warnings.push(
            `Runtime option "${name}" is locked (${String(spec.default)}); requested value ${String(value)} will be ignored.`,
          );
        }
        continue;
      }
      effectiveRuntimeOptions[name] = value as boolean | string;
    }
  }

  return {
    errors,
    warnings,
    effectiveBuildOptions,
    effectiveRuntimeOptions,
    ignoredLockedOptions,
    dependencyConflicts,
    cascadedBuildOptions,
  };
}

/**
 * Dry-run validator for build_options, disabled_classes, and runtime_options against MasterSchema.
 */
export function validateConfig(
  schema: MasterSchema,
  input: ValidateConfigInput = {},
): ValidateConfigResult {
  const normalized = normalizeConfigOptions(schema, input);
  const errors = [...normalized.errors];
  const warnings = [...normalized.warnings];

  const { ordered, byName, childrenByParent } = topologicalClassOrder(schema.classes);
  const explicitDisabledSet = new Set<string>();
  const ignoredLockedClasses: string[] = [];

  for (const name of input.disabled_classes ?? []) {
    const cls = byName.get(name);
    if (!cls) {
      errors.push(`Unknown class "${name}" for schema ${schema.schema_id}.`);
      continue;
    }
    if (cls.omitting === 'locked') {
      ignoredLockedClasses.push(name);
      if (cls.default !== false) {
        warnings.push(`Class "${name}" is locked-enabled in schema and cannot be stripped.`);
      }
      continue;
    }
    explicitDisabledSet.add(name);
  }

  // Simulate MasterSchema._collapse_classes
  const unavailable = new Set<string>();
  const explicitlyNormalized = new Set<string>();
  const optionDisabledSet = new Set<string>();
  const inheritedDisabledSet = new Set<string>();

  for (const cls of ordered) {
    const lockedDisabled = cls.omitting === 'locked' && cls.default === false;
    const lockedEnabled = cls.omitting === 'locked' && cls.default !== false;
    const inherited = Boolean(cls.parent && unavailable.has(cls.parent));

    let failedDeps = false;
    for (const [optName, required] of Object.entries(cls.build_dependencies ?? {})) {
      if (normalized.effectiveBuildOptions[optName] !== required) {
        failedDeps = true;
        break;
      }
    }

    if (lockedDisabled || inherited || failedDeps) {
      unavailable.add(cls.name);
      if (failedDeps && !lockedDisabled) {
        optionDisabledSet.add(cls.name);
      } else if (inherited && !lockedDisabled) {
        inheritedDisabledSet.add(cls.name);
      }
    } else if (explicitDisabledSet.has(cls.name) && !lockedEnabled) {
      explicitlyNormalized.add(cls.name);
      unavailable.add(cls.name);
    }
  }

  // Group transitive subclasses disabled due to each explicitly stripped class
  const transitiveByParent: TransitiveDisabledGroup[] = [];
  const allTransitiveSubclasses = new Set<string>();

  for (const parentName of [...explicitlyNormalized].sort()) {
    const descendants: string[] = [];
    const queue = [...(childrenByParent.get(parentName) ?? [])];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const childName = queue.shift()!;
      if (visited.has(childName)) continue;
      visited.add(childName);
      if (!explicitlyNormalized.has(childName) && unavailable.has(childName)) {
        descendants.push(childName);
        allTransitiveSubclasses.add(childName);
      }
      for (const grandChild of childrenByParent.get(childName) ?? []) {
        queue.push(grandChild);
      }
    }
    if (descendants.length > 0) {
      descendants.sort();
      transitiveByParent.push({
        parent: parentName,
        disabled_subclasses_count: descendants.length,
        disabled_subclasses_sample: descendants.slice(0, 15),
      });
    }
  }

  for (const group of transitiveByParent) {
    warnings.push(
      `Disabling "${group.parent}" also transitively disables ${group.disabled_subclasses_count} subclass(es): ${group.disabled_subclasses_sample.slice(0, 5).join(', ')}${group.disabled_subclasses_count > 5 ? ', ...' : ''}.`,
    );
  }

  // Warn when critical base classes are stripped (explicitly or transitively, not merely by disable_3d/2d option)
  const riskyDisabled: string[] = [];
  for (const clsName of RISKY_BASE_CLASSES) {
    if (explicitlyNormalized.has(clsName) || allTransitiveSubclasses.has(clsName)) {
      riskyDisabled.push(clsName);
    }
  }
  if (riskyDisabled.length > 0) {
    warnings.push(
      `Critical base class(es) stripped (${riskyDisabled.sort().join(', ')}). Verify your project does not use these or any subclasses.`,
    );
  }

  const totalEffectiveDisabled = unavailable.size;
  const enabledClasses = Math.max(0, schema.classes.length - totalEffectiveDisabled);

  return {
    valid: errors.length === 0,
    schema_id: schema.schema_id,
    errors,
    warnings,
    dependency_conflicts: normalized.dependencyConflicts,
    ignored_locked_options: normalized.ignoredLockedOptions,
    ignored_locked_classes: ignoredLockedClasses,
    transitive_disabled_by_parent: transitiveByParent,
    counts: {
      explicit_disabled_classes: explicitlyNormalized.size,
      transitive_disabled_classes: allTransitiveSubclasses.size,
      option_disabled_classes: optionDisabledSet.size,
      total_effective_disabled_classes: totalEffectiveDisabled,
      enabled_classes: enabledClasses,
    },
  };
}
