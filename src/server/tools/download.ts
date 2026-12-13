import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PiciBuildApiClient } from '../../client/api-client.js';
import type { PiciBuildConfig } from '../../config.js';
import { extractZipSafely, validateOutputPath, validateZipBuffer } from '../../utils/zip.js';
import { errorToolResult, formatBytes, jsonToolResult } from '../tool-helpers.js';

export interface DownloadDeps {
  apiClient: PiciBuildApiClient;
  config: PiciBuildConfig;
}

export function registerDownloadTools(server: McpServer, deps: DownloadDeps): void {
  server.registerTool(
    'download_template',
    {
      title: 'Download Compiled Web Template ZIP',
      description:
        'Download a completed Godot Web export template .zip (GET /v1/builds/{build_id}/download), stream it to disk, validate the ZIP archive, and optionally extract it safely (with ZIP slip protection). Pricing: 0 credits if you already own the template; 10 credits for first-time download of an unowned cached template (grants permanent ownership). Requires templates:download API key scope.',
      inputSchema: {
        build_id: z
          .string()
          .min(1)
          .describe('64-character hex build_id of a completed build or cached template.'),
        output_path: z
          .string()
          .min(1)
          .describe('Destination .zip file path (must be inside the current workspace, cache dir, or PICIBUILD_ALLOWED_DIRS).'),
        extract: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, safely extract the ZIP contents into a sibling directory (default false).'),
        extract_dir: z
          .string()
          .optional()
          .describe('Optional extraction directory when extract=true (defaults to output_path without .zip extension).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      try {
        const allowedRoots = [
          process.cwd(),
          deps.config.cacheDir,
          ...deps.config.allowedDownloadDirs,
        ];
        const resolvedOutput = validateOutputPath(args.output_path, allowedRoots);
        const resolvedExtractDir = args.extract
          ? validateOutputPath(
              args.extract_dir ?? resolvedOutput.replace(/\.zip$/i, ''),
              allowedRoots,
            )
          : undefined;

        await fs.mkdir(path.dirname(resolvedOutput), { recursive: true });
        const tempPath = `${resolvedOutput}.${Date.now()}.part`;

        try {
          const response = await deps.apiClient.downloadBuildResponse(args.build_id, 0);
          if (response.body) {
            const nodeStream = Readable.fromWeb(response.body as unknown as NodeWebReadableStream);
            await pipeline(nodeStream, createWriteStream(tempPath));
          } else {
            const buf = Buffer.from(await response.arrayBuffer());
            await fs.writeFile(tempPath, buf);
          }

          const zipBytes = await fs.readFile(tempPath);
          const validation = validateZipBuffer(zipBytes);
          if (!validation.valid) {
            throw new Error(
              `Downloaded file for build ${args.build_id} failed ZIP validation: ${validation.error}`,
            );
          }

          await fs.rename(tempPath, resolvedOutput);

          let extractedFiles: string[] | undefined;
          if (args.extract && resolvedExtractDir) {
            extractedFiles = await extractZipSafely(zipBytes, resolvedExtractDir);
          }

          return jsonToolResult({
            build_id: args.build_id,
            output_path: resolvedOutput,
            size_bytes: zipBytes.length,
            size_human: formatBytes(zipBytes.length),
            zip_valid: true,
            entry_count: validation.entryCount,
            entries: validation.entries,
            extracted: Boolean(args.extract),
            extract_dir: resolvedExtractDir,
            extracted_files: extractedFiles,
            next_step:
              'You can wire this template into export_presets.cfg using configure_export_preset (use dry_run: true first to preview the diff).',
          });
        } catch (err) {
          await fs.rm(tempPath, { force: true }).catch(() => undefined);
          throw err;
        }
      } catch (err) {
        return errorToolResult(err, deps.config.apiKey);
      }
    },
  );
}
