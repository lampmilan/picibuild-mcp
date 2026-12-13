import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../logger.js';
import type {
  BuildOptionSchema,
  ClassSchema,
  MasterSchema,
  RuntimeOptionSchema,
} from '../types.js';
import type { PiciBuildApiClient } from './api-client.js';

export interface SchemaQueryOptions {
  query?: string;
  include_build_options?: boolean;
  include_runtime_options?: boolean;
  class_names?: string[];
  limit?: number;
}

export interface ClassDetail extends ClassSchema {
  locked: boolean;
  ancestors: string[];
  direct_subclasses: string[];
}

export interface SchemaQueryResult {
  schema_id: string;
  engine_version: string;
  platform: string;
  totals: {
    build_options: number;
    runtime_options: number;
    classes: number;
  };
  build_options?: Array<BuildOptionSchema & { locked: boolean; approx_wasm_bytes?: number | null }>;
  runtime_options?: RuntimeOptionSchema[];
  classes?: ClassDetail[];
  matched_class_count?: number;
  truncated?: boolean;
  missing_class_names?: string[];
}

function sanitizeSchemaId(schemaId: string): string {
  return schemaId.replace(/[^A-Za-z0-9._-]/g, '_');
}

export class SchemaCache {
  private readonly apiClient: PiciBuildApiClient;
  private readonly cacheDir: string;
  private readonly logger: Logger;
  private readonly memoryCache = new Map<string, { schema: MasterSchema; etag?: string }>();

  constructor(apiClient: PiciBuildApiClient, cacheDir: string, logger: Logger) {
    this.apiClient = apiClient;
    this.cacheDir = path.join(cacheDir, 'schemas');
    this.logger = logger;
  }

  private pathsFor(schemaId: string): { jsonPath: string; etagPath: string } {
    const safe = sanitizeSchemaId(schemaId);
    return {
      jsonPath: path.join(this.cacheDir, `${safe}.json`),
      etagPath: path.join(this.cacheDir, `${safe}.etag`),
    };
  }

  private async readFromDisk(
    schemaId: string,
  ): Promise<{ schema: MasterSchema; etag?: string } | null> {
    const { jsonPath, etagPath } = this.pathsFor(schemaId);
    try {
      const raw = await fs.readFile(jsonPath, 'utf8');
      const schema = JSON.parse(raw) as MasterSchema;
      let etag: string | undefined;
      try {
        etag = (await fs.readFile(etagPath, 'utf8')).trim() || undefined;
      } catch {
        etag = undefined;
      }
      return { schema, etag };
    } catch {
      return null;
    }
  }

  private async writeToDisk(schemaId: string, schema: MasterSchema, etag?: string): Promise<void> {
    const { jsonPath, etagPath } = this.pathsFor(schemaId);
    try {
      await fs.mkdir(this.cacheDir, { recursive: true });
      await fs.writeFile(jsonPath, JSON.stringify(schema), 'utf8');
      if (etag) {
        await fs.writeFile(etagPath, etag, 'utf8');
      }
    } catch (err) {
      this.logger.warn('Failed to persist schema cache to disk', {
        schemaId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async getSchema(schemaId: string): Promise<{ schema: MasterSchema; fromCache: boolean }> {
    let cached = this.memoryCache.get(schemaId) ?? null;
    if (!cached) {
      cached = await this.readFromDisk(schemaId);
      if (cached) {
        this.memoryCache.set(schemaId, cached);
      }
    }

    const result = await this.apiClient.fetchSchema(schemaId, cached?.etag);
    if (result.notModified && cached) {
      this.logger.debug(`Schema ${schemaId} cache hit (304 Not Modified)`);
      if (result.etag && result.etag !== cached.etag) {
        cached = { schema: cached.schema, etag: result.etag };
        this.memoryCache.set(schemaId, cached);
        await this.writeToDisk(schemaId, cached.schema, cached.etag);
      }
      return { schema: cached.schema, fromCache: true };
    }

    if (!result.schema) {
      throw new Error(`Server returned empty schema for ${schemaId}`);
    }

    this.memoryCache.set(schemaId, { schema: result.schema, etag: result.etag });
    await this.writeToDisk(schemaId, result.schema, result.etag);
    return { schema: result.schema, fromCache: false };
  }

  async resolveDefaultSchemaId(): Promise<string> {
    const list = await this.apiClient.listSchemas();
    const first = list.schemas[0];
    if (!first) {
      throw new Error('No schemas available on the PiciBuild server.');
    }
    return first.schema_id;
  }
}

export function queryMasterSchema(
  schema: MasterSchema,
  options: SchemaQueryOptions = {},
): SchemaQueryResult {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const q = options.query?.trim().toLowerCase();

  const classByName = new Map<string, ClassSchema>();
  const childrenByParent = new Map<string, string[]>();
  for (const cls of schema.classes) {
    classByName.set(cls.name, cls);
    if (cls.parent) {
      const list = childrenByParent.get(cls.parent) ?? [];
      list.push(cls.name);
      childrenByParent.set(cls.parent, list);
    }
  }

  const enrichClass = (cls: ClassSchema): ClassDetail => {
    const ancestors: string[] = [];
    const seen = new Set<string>([cls.name]);
    let curr = cls.parent ?? undefined;
    while (curr && !seen.has(curr)) {
      seen.add(curr);
      ancestors.push(curr);
      curr = classByName.get(curr)?.parent ?? undefined;
    }
    return {
      ...cls,
      locked: cls.omitting === 'locked',
      ancestors,
      direct_subclasses: (childrenByParent.get(cls.name) ?? []).sort(),
    };
  };

  const result: SchemaQueryResult = {
    schema_id: schema.schema_id,
    engine_version: schema.engine_version,
    platform: schema.platform,
    totals: {
      build_options: schema.build_options.length,
      runtime_options: schema.runtime_options?.length ?? 0,
      classes: schema.classes.length,
    },
  };

  if (options.include_build_options || (!options.class_names?.length && !q)) {
    const filteredBuildOpts = schema.build_options
      .filter((opt) => {
        if (!q) return true;
        return (
          opt.name.toLowerCase().includes(q) ||
          (opt.label?.toLowerCase().includes(q) ?? false)
        );
      })
      .map((opt) => ({
        ...opt,
        locked: opt.omitting === 'locked',
        ...(opt.build_options_size !== undefined
          ? {
              approx_wasm_bytes:
                typeof opt.build_options_size === 'number'
                  ? Math.round(opt.build_options_size * 1024)
                  : null,
            }
          : {}),
      }));
    result.build_options = filteredBuildOpts;
  }

  if (options.include_runtime_options || (!options.class_names?.length && !q)) {
    const runtimeOpts = schema.runtime_options ?? [];
    result.runtime_options = q
      ? runtimeOpts.filter(
          (opt) =>
            opt.name.toLowerCase().includes(q) ||
            (opt.label?.toLowerCase().includes(q) ?? false),
        )
      : runtimeOpts;
  }

  if (options.class_names && options.class_names.length > 0) {
    const found: ClassDetail[] = [];
    const missing: string[] = [];
    for (const name of options.class_names) {
      const cls = classByName.get(name);
      if (cls) {
        found.push(enrichClass(cls));
      } else {
        missing.push(name);
      }
    }
    result.classes = found;
    result.matched_class_count = found.length;
    result.truncated = false;
    if (missing.length > 0) {
      result.missing_class_names = missing;
    }
  } else if (q) {
    const matched = schema.classes.filter(
      (cls) =>
        cls.name.toLowerCase().includes(q) ||
        (cls.parent?.toLowerCase().includes(q) ?? false) ||
        Object.keys(cls.build_dependencies ?? {}).some((dep) => dep.toLowerCase().includes(q)),
    );
    result.matched_class_count = matched.length;
    result.truncated = matched.length > limit;
    result.classes = matched.slice(0, limit).map(enrichClass);
  }

  return result;
}
