import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'optimize_godot_web_export',
    {
      title: 'Optimize Godot Web Export (Search First, Compile Second)',
      description:
        'Guided step-by-step workflow to analyze a local Godot project, search for the smallest compatible pre-compiled Web template (0 credits), compare trade-offs vs. a custom build, confirm any credit spend, download, and wire export_presets.cfg.',
      argsSchema: {
        project_path: z
          .string()
          .optional()
          .describe('Local path to the Godot project directory containing project.godot.'),
      },
    },
    async (args) => {
      const targetProject = args.project_path
        ? `the Godot project at "${args.project_path}"`
        : 'the user\'s local Godot project (ask for the path if not already known)';

      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Help me optimize the WebGL/WASM export template for ${targetProject} using PiciBuild while minimizing build time and credit spend.`,
                '',
                'Follow this exact "Search First, Compile Second" workflow:',
                '1. **Analyze (0 credits):** Run `analyze_godot_project` on the project directory. Review the detected Godot version, renderer, `export_presets.cfg` settings, recommended `build_options`, `disabled_classes`, `runtime_options`, and any dynamic instantiation warnings (`ClassDB.instantiate`).',
                '2. **Validate & Size-Estimate (0 credits):** If customizing options or stripping extra classes, run `validate_config` (checks `build_dependencies`, locked options, and transitive subclasses) and `estimate_build_size` (uses `build_options_size`).',
                '3. **Search Catalog (0 credits, instant):** Run `search_templates` with `mode: "compatible"` using the analyzer\'s `recommended_request` (optionally `owned_only: true` to check free redownloads first, and `diff_templates` to compare candidates).',
                '4. **Check Balance (0 credits):** If needed, run `get_credit_balance` so you can accurately inform the user of their available credits.',
                '5. **Present Options & Ask Confirmation Before Spending Credits:**',
                '   - Show the smallest compatible cached match (`wasm_size_bytes`, `zip_size_bytes`, `owned`, `download_cost_credits`, `exact_match`, and any `extra_enabled_options` / `extra_enabled_classes`).',
                '   - Explain the credit cost clearly:',
                '     - Already-owned template download (`owned: true`): **0 credits** (instant)',
                '     - Unowned cached template download (`owned: false`): **10 credits** (instant, grants permanent ownership)',
                '     - New custom uncached compilation (`submit_build`): **10 credits** (takes 2-10+ minutes, auto-refunded on failure/cancel, grants permanent ownership and appears on the dashboard)',
                '   - Ask the user to confirm whether to download the cached match or trigger a tighter custom build.',
                '6. **Execute After Confirmation:**',
                '   - If custom build: call `submit_build` (optionally passing `alias` / `project_ids`), then `wait_for_build` (re-call if `timed_out: true`).',
                '   - Call `download_template` to save and verify the `.zip` archive.',
                '   - Optionally preview (`dry_run: true`) and apply `configure_export_preset` to wire `custom_template/release` (or `debug`) in `export_presets.cfg`.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );
}
