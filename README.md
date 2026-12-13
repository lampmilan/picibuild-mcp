# PiciBuild MCP Server (`@picibuild/mcp-server`)

Standalone Model Context Protocol (MCP) server for **PiciBuild** (Godot Web Optimizer). Lets AI coding assistants (Cursor, Claude Desktop, Claude Code, Windsurf, Antigravity, etc.) inspect a local Godot project, search for the smallest compatible pre-compiled WebGL/WASM export template, compile custom stripped templates when needed, and wire them directly into `export_presets.cfg`.

## Core Principle: Search First, Compile Second

- **Analyze & Search (`0 credits`, instant):** Inspect the local Godot project (`analyze_godot_project`) and search the remote catalog (`search_templates`, `mode: "compatible"`) for a pre-compiled template covering all required features and classes.
- **Download:**
  - Already-owned template: **0 credits**
  - Unowned cached template: **10 credits** (grants permanent ownership)
- **Compile (`submit_build`):** **10 credits** (2–10+ minutes; auto-refunded on failure or cancellation; grants permanent ownership on completion). Only triggered when no compatible cached template fits or the user requests a tighter custom strip.

## Quick Start (MCP Client Configuration)

Paste this into your MCP client config (Cursor, Claude Desktop, Claude Code, Windsurf, etc.):

```json
{
  "mcpServers": {
    "picibuild": {
      "command": "npx",
      "args": ["-y", "@picibuild/mcp-server"],
      "env": {
        "PICIBUILD_API_KEY": "gwo_your_personal_api_key"
      }
    }
  }
}
```

## Environment Variables

Both `PICIBUILD_*` (preferred) and `GODOT_OPTIMIZER_*` (compatibility fallback) prefixes are supported:

| Variable | Fallback | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `PICIBUILD_API_URL` | `GODOT_OPTIMIZER_API_URL` | No | `https://api.picibuild.com` | Base URL of the PiciBuild API |
| `PICIBUILD_API_KEY` | `GODOT_OPTIMIZER_API_KEY` | Yes* | — | Personal API key (`gwo_...`) from the web dashboard |
| `PICIBUILD_DASHBOARD_URL` | `GODOT_OPTIMIZER_DASHBOARD_URL` | No | `https://picibuild.com` | Web dashboard URL shown in billing/key messages |
| `PICIBUILD_CACHE_DIR` | `GODOT_OPTIMIZER_CACHE_DIR` | No | OS user cache dir | Local disk cache for `master_schema.json` + ETag |
| `PICIBUILD_TIMEOUT_MS` | `GODOT_OPTIMIZER_TIMEOUT_MS` | No | `30000` | Request timeout (ms) for non-streaming calls |
| `PICIBUILD_ALLOWED_DIRS` | `GODOT_OPTIMIZER_ALLOWED_DIRS` | No | `cwd` + cache dir | Comma-separated extra directories permitted for `download_template` |
| `PICIBUILD_LOG_LEVEL` | `GODOT_OPTIMIZER_LOG_LEVEL` | No | `info` | `debug`, `info`, `warn`, `error`, or `silent` (always written to `stderr`) |

*\*Read-only schema/search tools work anonymously only when the target API runs with `AUTH_MODE=optional|disabled`.*

## Tools

### Discovery & Schema (Read-Only, 0 Credits)
- `get_service_status` — API health, available `schema_id`s, Godot versions, `compilation_ready`, `auth_mode`, `billing_enabled`.
- `get_schema_info` — ETag/304 + gzip cached lookup of `master_schema.json` with targeted substring, option, and class inheritance queries.
- `get_credit_balance` — Current credit balance and pricing table.

### Local Godot Analyzer & Wiring (Local-Only, 0 Credits)
- `analyze_godot_project` — Static read-only scan of `project.godot`, `.tscn`, `.tres`, `.gd`, `.cs`, and `export_presets.cfg` mapped against `master_schema.json` (respects `.gitignore`, skips `.godot/` and `addons/` by default, flags dynamic `ClassDB.instantiate` calls).
- `configure_export_preset` — Updates `custom_template/release` or `custom_template/debug` in `export_presets.cfg` with `dry_run` diff preview and automatic `.bak` backup.

### Template Catalog (Read-Only, 0 Credits)
- `search_templates` — Ranked compatible or exact cached template search sorted by smallest `wasm_size_bytes`.
- `browse_templates` — Filterable catalog listing (`GET /v1/templates`).
- `get_template` — Inspect a single cached template (`GET /v1/templates/{template_id}`).

### Build Lifecycle & Downloads
- `submit_build` — Submit a custom compilation (`POST /v1/builds`).
- `get_build_status` — Check build state (`GET /v1/builds/{build_id}`).
- `wait_for_build` — Polite backoff polling (5s → 10s → 15s), `429 Retry-After` handling, and MCP `notifications/progress` updates.
- `cancel_build` — Waiter-safe cancellation (`POST /v1/builds/{build_id}/cancel`).
- `download_template` — Streaming `.zip` download, ZIP integrity check, path traversal protection, and optional ZIP-slip-safe extraction.

### User Library
- `list_projects`, `create_project`, `list_aliases`, `save_build_alias` — Manage projects and named build aliases in the PiciBuild dashboard.

## MCP Prompts & Resources

- **Prompt:** `optimize_godot_web_export` — Guided end-to-end "Search First, Compile Second" workflow.
- **Resources:** `picibuild://status`, `picibuild://credits` (plus `godot-optimizer://status` and `godot-optimizer://credits` aliases).

## Development

```bash
npm install
npm run build
npm test
npm run typecheck
```
