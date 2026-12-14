export interface HealthResponse {
  status: string;
  db_provider?: string;
  runner_provider?: string;
  auth_mode?: string;
  billing_enabled?: boolean;
  compilation_ready?: boolean;
  error?: string | null;
}

export interface SchemaSummary {
  schema_id: string;
  engine_version: string;
  platform: string;
  class_count: number;
  build_option_count: number;
  runtime_option_count?: number;
}

export interface SchemasListResponse {
  schemas: SchemaSummary[];
  build_environment_id?: string;
  runner_provider?: string;
  db_provider?: string;
  auth_mode?: string;
  billing_enabled?: boolean;
  compilation_ready?: boolean;
  error?: string | null;
}

export interface BuildOptionSchema {
  id: number;
  name: string;
  label?: string;
  default: boolean;
  omitting?: 'show' | 'advanced' | 'hide' | 'locked' | string;
  ui_inverted?: boolean;
  build_dependencies?: Record<string, boolean>;
  build_options_size?: number | null;
}

export interface RuntimeOptionSchema {
  id: number;
  name: string;
  label?: string;
  type: 'bool' | 'enum' | string;
  default: boolean | string;
  options?: string[];
  ui_inverted?: boolean;
}

export interface ClassSchema {
  id: number;
  name: string;
  parent?: string | null;
  default: boolean;
  omitting?: 'show' | 'advanced' | 'hide' | 'locked' | string;
  build_dependencies?: Record<string, boolean>;
}

export interface MasterSchema {
  schema_id: string;
  engine_version: string;
  platform: string;
  build_option_count: number;
  build_options: BuildOptionSchema[];
  runtime_option_count?: number;
  runtime_options?: RuntimeOptionSchema[];
  class_count: number;
  classes: ClassSchema[];
  baseline_wasm_kb?: number | null;
  default_wasm_kb?: number | null;
  baseline_wasm_bytes?: number | null;
  default_wasm_size_bytes?: number | null;
}

export interface CreditPricing {
  build_cost_credits: number;
  download_cost_credits: number;
  owned_redownload_cost_credits: number;
}

export interface CreditSummaryResponse {
  user_id?: string;
  credit_balance: number;
  billing_enabled: boolean;
  pricing: CreditPricing;
}

export interface RuntimeOptions {
  threads?: boolean;
  dlink_enabled?: boolean;
  target?: 'template_release' | 'template_debug';
  wasm_simd?: boolean;
}

export interface SearchTemplatesRequest {
  schema_id: string;
  build_options?: Record<string, boolean>;
  disabled_classes?: string[];
  runtime_options?: RuntimeOptions;
  mode?: 'compatible' | 'exact';
  limit?: number;
  max_wasm_bytes?: number;
  max_zip_bytes?: number;
  owned_only?: boolean;
}

export interface TemplateSearchMatch {
  template_id: string;
  build_id: string;
  schema_id?: string;
  wasm_size_bytes?: number | null;
  zip_size_bytes?: number | null;
  exact_match?: boolean;
  extra_enabled_options?: string[];
  extra_enabled_classes?: string[];
  runtime_options?: RuntimeOptions;
  owned?: boolean;
  download_cost_credits?: number;
  aliases?: string[];
  [key: string]: unknown;
}

export interface SearchTemplatesResponse {
  schema_id?: string;
  mode?: string;
  exact_match?: boolean;
  matches: TemplateSearchMatch[];
  [key: string]: unknown;
}

export interface BrowseTemplatesParams {
  schema_id?: string;
  threads?: boolean;
  dlink_enabled?: boolean;
  target?: 'template_release' | 'template_debug';
  wasm_simd?: boolean;
  require_option?: string[];
  exclude_option?: string[];
  require_class?: string[];
  max_wasm_bytes?: number;
  max_zip_bytes?: number;
  owned_only?: boolean;
  sort?: string;
  limit?: number;
}

export interface BrowseTemplatesResponse {
  templates?: TemplateSearchMatch[];
  matches?: TemplateSearchMatch[];
  total?: number;
  [key: string]: unknown;
}

export interface TemplateDetail {
  template_id: string;
  build_id: string;
  schema_id?: string;
  wasm_size_bytes?: number | null;
  zip_size_bytes?: number | null;
  build_options?: Record<string, boolean>;
  disabled_classes?: string[];
  runtime_options?: RuntimeOptions;
  owned?: boolean;
  download_cost_credits?: number;
  aliases?: string[];
  [key: string]: unknown;
}

export interface SubmitBuildRequest {
  schema_id: string;
  build_options?: Record<string, boolean>;
  disabled_classes?: string[];
  runtime_options?: RuntimeOptions;
  alias?: string;
  project_ids?: string[];
  notes?: string;
}

export interface BuildStatusResponse {
  build_id: string;
  template_id?: string;
  schema_id?: string;
  status: 'queued' | 'dispatching' | 'compiling' | 'verifying' | 'completed' | 'failed' | 'cancelled' | string;
  stage?: string;
  elapsed_seconds?: number;
  progress_pct?: number;
  created_at?: string;
  started_at?: string | null;
  completed_at?: string | null;
  cache_hit?: boolean;
  wasm_size_bytes?: number | null;
  zip_size_bytes?: number | null;
  error?: string | null;
  error_category?: string | null;
  error_tail?: string | null;
  failed_stage?: string | null;
  compilation_duration_seconds?: number | null;
  credits_charged?: number;
  [key: string]: unknown;
}

export interface CancelBuildResponse {
  build_id?: string;
  cancelled?: boolean;
  detached?: boolean;
  remaining_waiters?: number;
  refunded_credits?: number;
  status?: string;
  [key: string]: unknown;
}

export interface ProjectRecord {
  project_id: string;
  name: string;
  description?: string | null;
  archived?: boolean;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface ProjectsListResponse {
  projects: ProjectRecord[];
}

export interface AliasRecord {
  alias_id: string;
  alias: string;
  template_id?: string;
  build_id?: string;
  project_ids?: string[];
  notes?: string | null;
  [key: string]: unknown;
}

export interface AliasesListResponse {
  aliases: AliasRecord[];
}
