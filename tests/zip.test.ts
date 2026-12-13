import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeZipEntryPath,
  extractZipSafely,
  validateOutputPath,
  validateZipBuffer,
} from '../src/utils/zip.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picibuild-zip-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ZIP validation and filesystem safety', () => {
  it('validates and safely extracts a valid ZIP archive', async () => {
    const dir = await makeTempDir();
    const zipBytes = zipSync({
      'web_release.wasm': strToU8('wasm-data'),
      'nested/index.html': strToU8('<html></html>'),
    });

    const validation = validateZipBuffer(zipBytes);
    expect(validation.valid).toBe(true);
    expect(validation.entryCount).toBe(2);

    const extracted = await extractZipSafely(zipBytes, path.join(dir, 'out'));
    expect(extracted).toHaveLength(2);
    const html = await fs.readFile(path.join(dir, 'out', 'nested', 'index.html'), 'utf8');
    expect(html).toBe('<html></html>');
  });

  it('rejects corrupt or non-ZIP buffers', () => {
    const invalid = validateZipBuffer(Buffer.from('not a zip file at all, just text'));
    expect(invalid.valid).toBe(false);
    expect(invalid.error).toContain('ZIP');
  });

  it('blocks ZIP slip entries with parent traversal or absolute paths', async () => {
    const dir = await makeTempDir();
    expect(() => assertSafeZipEntryPath('../evil.txt', dir)).toThrow(/ZIP slip/);
    expect(() => assertSafeZipEntryPath('sub/../../evil.txt', dir)).toThrow(/ZIP slip/);
    expect(() => assertSafeZipEntryPath('/etc/passwd', dir)).toThrow(/ZIP slip/);

    const maliciousZip = zipSync({
      '../../escape.txt': strToU8('pwned'),
    });
    await expect(extractZipSafely(maliciousZip, path.join(dir, 'safe'))).rejects.toThrow(/ZIP slip/);
  });

  it('blocks output_path outside allowed directories', async () => {
    const dir = await makeTempDir();
    const okPath = validateOutputPath(path.join(dir, 'template.zip'), [dir]);
    expect(okPath).toBe(path.join(dir, 'template.zip'));

    expect(() => validateOutputPath(path.join(dir, '..', 'outside.zip'), [dir])).toThrow(
      /outside allowed directories/,
    );
  });
});
