import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';

export interface ZipValidationResult {
  valid: boolean;
  entryCount: number;
  entries: string[];
  error?: string;
}

export function isPathInside(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedRoot) return true;
  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`;
  return resolvedTarget.startsWith(rootWithSep);
}

export function validateOutputPath(outputPath: string, allowedRoots: string[]): string {
  if (!outputPath || outputPath.includes('\0')) {
    throw new Error('Invalid output_path: path must be non-empty and contain no null bytes.');
  }
  const resolved = path.resolve(outputPath);
  const roots = allowedRoots.length > 0 ? allowedRoots : [process.cwd()];
  const allowed = roots.some((root) => isPathInside(resolved, root));
  if (!allowed) {
    throw new Error(
      `Refused output_path "${outputPath}": resolved path "${resolved}" is outside allowed directories (${roots.join(', ')}). Set PICIBUILD_ALLOWED_DIRS to permit additional directories.`,
    );
  }
  return resolved;
}

export function validateZipBuffer(buffer: Uint8Array): ZipValidationResult {
  if (buffer.length < 22) {
    return { valid: false, entryCount: 0, entries: [], error: 'File is too small to be a valid ZIP archive.' };
  }
  // Check PK\x03\x04 (local file header) or PK\x05\x06 (empty archive EOCD)
  const isLocalHeader =
    buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  const isEmptyZip =
    buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x05 && buffer[3] === 0x06;
  if (!isLocalHeader && !isEmptyZip) {
    return { valid: false, entryCount: 0, entries: [], error: 'Missing ZIP magic header (PK).' };
  }

  try {
    const files = unzipSync(buffer);
    const entries = Object.keys(files);
    return { valid: true, entryCount: entries.length, entries };
  } catch (err) {
    return {
      valid: false,
      entryCount: 0,
      entries: [],
      error: `Corrupt ZIP archive: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function assertSafeZipEntryPath(entryName: string, extractDir: string): string {
  if (!entryName || entryName.includes('\0')) {
    throw new Error(`Unsafe ZIP entry name: "${entryName}"`);
  }
  if (entryName.startsWith('/') || entryName.startsWith('\\') || /^[A-Za-z]:/.test(entryName)) {
    throw new Error(`ZIP slip blocked: absolute entry path "${entryName}"`);
  }
  const normalizedSegments = entryName.replace(/\\/g, '/').split('/');
  if (normalizedSegments.some((seg) => seg === '..')) {
    throw new Error(`ZIP slip blocked: parent traversal in entry "${entryName}"`);
  }
  const resolvedDir = path.resolve(extractDir);
  const target = path.resolve(resolvedDir, ...normalizedSegments);
  if (!isPathInside(target, resolvedDir)) {
    throw new Error(`ZIP slip blocked: entry "${entryName}" escapes target directory.`);
  }
  return target;
}

export async function extractZipSafely(
  zipBuffer: Uint8Array,
  extractDir: string,
): Promise<string[]> {
  const files = unzipSync(zipBuffer);
  const resolvedDir = path.resolve(extractDir);

  // First pass: validate EVERY entry before writing anything to disk.
  const planned: Array<{ entryName: string; targetPath: string; isDir: boolean; data: Uint8Array }> =
    [];
  for (const [entryName, data] of Object.entries(files)) {
    const targetPath = assertSafeZipEntryPath(entryName, resolvedDir);
    const isDir = entryName.endsWith('/') || entryName.endsWith('\\');
    planned.push({ entryName, targetPath, isDir, data });
  }

  await fs.mkdir(resolvedDir, { recursive: true });
  const extractedFiles: string[] = [];

  for (const item of planned) {
    if (item.isDir) {
      await fs.mkdir(item.targetPath, { recursive: true });
    } else {
      await fs.mkdir(path.dirname(item.targetPath), { recursive: true });
      await fs.writeFile(item.targetPath, item.data);
      extractedFiles.push(item.targetPath);
    }
  }

  return extractedFiles;
}
