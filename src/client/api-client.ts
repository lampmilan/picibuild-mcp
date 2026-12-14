import { gunzipSync } from 'node:zlib';
import type { PiciBuildConfig } from '../config.js';
import { Logger, redactSecrets } from '../logger.js';
import type {
  AliasesListResponse,
  AliasRecord,
  BrowseTemplatesParams,
  BrowseTemplatesResponse,
  BuildStatusResponse,
  CancelBuildResponse,
  CreditSummaryResponse,
  HealthResponse,
  MasterSchema,
  ProjectRecord,
  ProjectsListResponse,
  SchemasListResponse,
  SearchTemplatesRequest,
  SearchTemplatesResponse,
  SubmitBuildRequest,
  TemplateDetail,
} from '../types.js';
import { parseRetryAfterHeader, PiciBuildApiError } from './errors.js';

export type FetchLike = typeof fetch;

export interface FetchSchemaResult {
  notModified: boolean;
  etag?: string;
  schema?: MasterSchema;
}

export interface SubmitBuildResult {
  statusCode: number;
  build: BuildStatusResponse;
}

export class PiciBuildApiClient {
  private readonly config: PiciBuildConfig;
  private readonly logger: Logger;
  private readonly fetchImpl: FetchLike;

  constructor(config: PiciBuildConfig, logger: Logger, fetchImpl: FetchLike = fetch) {
    this.config = config;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
  }

  get dashboardUrl(): string {
    return this.config.dashboardUrl;
  }

  get hasApiKey(): boolean {
    return Boolean(this.config.apiKey);
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'picibuild-mcp/0.3.0',
      ...extra,
    };
    if (this.config.apiKey) {
      headers['X-API-Key'] = this.config.apiKey;
    }
    return headers;
  }

  private async extractErrorDetail(response: Response): Promise<string> {
    try {
      const text = await response.text();
      if (!text) return response.statusText || `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown };
        if (typeof parsed.detail === 'string') return parsed.detail;
        if (typeof parsed.error === 'string') return parsed.error;
        if (typeof parsed.message === 'string') return parsed.message;
        return text.slice(0, 500);
      } catch {
        return text.slice(0, 500);
      }
    } catch {
      return response.statusText || `HTTP ${response.status}`;
    }
  }

  private async throwForError(response: Response): Promise<never> {
    const detail = await this.extractErrorDetail(response);
    const retryAfterSeconds = parseRetryAfterHeader(response.headers.get('retry-after'));
    throw new PiciBuildApiError({
      status: response.status,
      detail,
      retryAfterSeconds,
      dashboardUrl: this.config.dashboardUrl,
      apiKey: this.config.apiKey,
    });
  }

  private async requestRaw(
    method: string,
    endpointPath: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<Response> {
    const url = `${this.config.apiUrl}${endpointPath}`;
    const headers = this.buildHeaders(options?.headers);
    let bodyStr: string | undefined;
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(options.body);
    }

    const timeoutMs = options?.timeoutMs ?? this.config.timeoutMs;
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal =
      options?.signal && timeoutSignal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : options?.signal ?? timeoutSignal;

    this.logger.debug(`HTTP ${method} ${endpointPath}`);

    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body: bodyStr,
        signal,
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        this.config.apiKey,
      );
      throw new Error(`Network request failed for ${method} ${endpointPath}: ${msg}`);
    }
  }

  private async requestJson<T>(
    method: string,
    endpointPath: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const response = await this.requestRaw(method, endpointPath, options);
    if (!response.ok) {
      await this.throwForError(response);
    }
    const data = (await response.json()) as T;
    return { status: response.status, data, headers: response.headers };
  }

  async getHealth(): Promise<HealthResponse> {
    const { data } = await this.requestJson<HealthResponse>('GET', '/health');
    return data;
  }

  async listSchemas(): Promise<SchemasListResponse> {
    const { data } = await this.requestJson<SchemasListResponse>('GET', '/v1/schemas');
    return data;
  }

  async fetchSchema(schemaId: string, etag?: string): Promise<FetchSchemaResult> {
    const headers: Record<string, string> = {
      'Accept-Encoding': 'gzip',
    };
    if (etag) {
      headers['If-None-Match'] = etag;
    }

    const response = await this.requestRaw(
      'GET',
      `/v1/schemas/${encodeURIComponent(schemaId)}`,
      { headers },
    );

    if (response.status === 304) {
      return {
        notModified: true,
        etag: response.headers.get('etag') ?? etag,
      };
    }

    if (!response.ok) {
      await this.throwForError(response);
    }

    const responseEtag = response.headers.get('etag') ?? undefined;
    const rawBuf = Buffer.from(await response.arrayBuffer());
    const contentEncoding = response.headers.get('content-encoding')?.toLowerCase() ?? '';
    let jsonText: string;

    // Handle both auto-decompressed responses (undici/Node fetch) and raw gzipped buffers (mocks/proxies).
    if (
      contentEncoding.includes('gzip') &&
      rawBuf.length >= 2 &&
      rawBuf[0] === 0x1f &&
      rawBuf[1] === 0x8b
    ) {
      jsonText = gunzipSync(rawBuf).toString('utf8');
    } else {
      jsonText = rawBuf.toString('utf8');
    }

    const schema = JSON.parse(jsonText) as MasterSchema;
    return {
      notModified: false,
      etag: responseEtag,
      schema,
    };
  }

  async getCredits(): Promise<CreditSummaryResponse> {
    const { data } = await this.requestJson<CreditSummaryResponse>('GET', '/v1/credits');
    return data;
  }

  async searchTemplates(request: SearchTemplatesRequest): Promise<SearchTemplatesResponse> {
    const { data } = await this.requestJson<SearchTemplatesResponse>(
      'POST',
      '/v1/templates/search',
      { body: request },
    );
    return data;
  }

  async browseTemplates(params: BrowseTemplatesParams = {}): Promise<BrowseTemplatesResponse> {
    const query = new URLSearchParams();
    if (params.schema_id !== undefined) query.set('schema_id', params.schema_id);
    if (params.threads !== undefined) query.set('threads', String(params.threads));
    if (params.dlink_enabled !== undefined) query.set('dlink_enabled', String(params.dlink_enabled));
    if (params.target !== undefined) query.set('target', params.target);
    if (params.wasm_simd !== undefined) query.set('wasm_simd', String(params.wasm_simd));
    if (params.max_wasm_bytes !== undefined) {
      query.set('max_wasm_bytes', String(params.max_wasm_bytes));
    }
    if (params.max_zip_bytes !== undefined) {
      query.set('max_zip_bytes', String(params.max_zip_bytes));
    }
    if (params.owned_only !== undefined) {
      query.set('owned_only', String(params.owned_only));
    }
    if (params.sort !== undefined) query.set('sort', params.sort);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    for (const opt of params.require_option ?? []) query.append('require_option', opt);
    for (const opt of params.exclude_option ?? []) query.append('exclude_option', opt);
    for (const cls of params.require_class ?? []) query.append('require_class', cls);

    const qs = query.toString();
    const path = qs ? `/v1/templates?${qs}` : '/v1/templates';
    const { data } = await this.requestJson<BrowseTemplatesResponse>('GET', path);
    return data;
  }

  async getTemplate(templateId: string): Promise<TemplateDetail> {
    const { data } = await this.requestJson<TemplateDetail>(
      'GET',
      `/v1/templates/${encodeURIComponent(templateId)}`,
    );
    return data;
  }

  async submitBuild(request: SubmitBuildRequest): Promise<SubmitBuildResult> {
    const { status, data } = await this.requestJson<BuildStatusResponse>('POST', '/v1/builds', {
      body: request,
    });
    return { statusCode: status, build: data };
  }

  async getBuildStatus(buildId: string): Promise<BuildStatusResponse> {
    const { data } = await this.requestJson<BuildStatusResponse>(
      'GET',
      `/v1/builds/${encodeURIComponent(buildId)}`,
    );
    return data;
  }

  async cancelBuild(buildId: string): Promise<CancelBuildResponse> {
    const { data } = await this.requestJson<CancelBuildResponse>(
      'POST',
      `/v1/builds/${encodeURIComponent(buildId)}/cancel`,
    );
    return data;
  }

  async downloadBuildResponse(buildId: string, timeoutMs = 0): Promise<Response> {
    const response = await this.requestRaw(
      'GET',
      `/v1/builds/${encodeURIComponent(buildId)}/download`,
      {
        headers: { Accept: 'application/zip, application/octet-stream' },
        timeoutMs,
      },
    );
    if (!response.ok) {
      await this.throwForError(response);
    }
    return response;
  }

  async listProjects(archived = false): Promise<ProjectsListResponse> {
    const qs = archived ? '?archived=true' : '';
    const { data } = await this.requestJson<ProjectsListResponse>('GET', `/v1/projects${qs}`);
    return data;
  }

  async createProject(name: string, description?: string): Promise<ProjectRecord> {
    const body: Record<string, string> = { name };
    if (description !== undefined) body.description = description;
    const { data } = await this.requestJson<ProjectRecord>('POST', '/v1/projects', { body });
    return data;
  }

  async listAliases(projectId?: string): Promise<AliasesListResponse> {
    const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    const { data } = await this.requestJson<AliasesListResponse>('GET', `/v1/aliases${qs}`);
    return data;
  }

  async createAlias(payload: {
    alias: string;
    template_id?: string;
    build_id?: string;
    project_ids?: string[];
    notes?: string;
    job_id?: string;
  }): Promise<AliasRecord> {
    const { data } = await this.requestJson<AliasRecord>('POST', '/v1/aliases', { body: payload });
    return data;
  }
}
