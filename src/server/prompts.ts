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
                '2. **Search Catalog (0 credits, instant):** Run `search_templates` with `mode: "compatible"` using the analyzer\'s `recommended_request`.',
                '3. **Check Balance (0 credits):** If needed, run `get_credit_balance` so you can accurately inform the user of their available credits.',
                '4. **Present Options & Ask Confirmation Before Spending Credits:**',
                '   - Show the smallest compatible cached match (`wasm_size_bytes`, `zip_size_bytes`, `exact_match`, and any `extra_enabled_options` / `extra_enabled_classes`).',
                '   - Explain the credit cost clearly:',
                '     - Already-owned template download: **0 credits** (instant)',
                '     - Unowned cached template download: **10 credits** (instant, grants permanent ownership)',
                '     - New custom uncached compilation (`submit_build`): **10 credits** (takes 2-10+ minutes, auto-refunded on failure/cancel, grants permanent ownership)',
                '   - Ask the user to confirm whether to download the cached match or trigger a tighter custom build.',
                '5. **Execute After Confirmation:**',
                '   - If custom build: call `submit_build`, then `wait_for_build`.',
                '   - Call `download_template` to save and verify the `.zip` archive.',
                '   - Optionally preview (`dry_run: true`) and apply `configure_export_preset` to wire `custom_template/release` (or `debug`) in `export_presets.cfg`, and offer `save_build_alias` to bookmark the template in PiciBuild.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );
}
