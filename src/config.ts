import os from 'node:os';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface PiciBuildConfig {
  apiUrl: string;
  apiKey?: string;
  dashboardUrl: string;
  cacheDir: string;
  timeoutMs: number;
  allowedDownloadDirs: string[];
  logLevel: LogLevel;
}

export const DEFAULT_API_URL = 'https://api.picibuild.com';
export const DEFAULT_DASHBOARD_URL = 'https://picibuild.com';
export const DEFAULT_TIMEOUT_MS = 30_000;

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'picibuild-mcp');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'picibuild-mcp');
  }
  const xdgCache = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(xdgCache, 'picibuild-mcp');
}

function readEnv(env: NodeJS.ProcessEnv, primary: string, fallback?: string): string | undefined {
  const primaryVal = env[primary]?.trim();
  if (primaryVal) return primaryVal;
  if (fallback) {
    const fallbackVal = env[fallback]?.trim();
    if (fallbackVal) return fallbackVal;
  }
  return undefined;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const normalized = raw?.toLowerCase();
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error' ||
    normalized === 'silent'
  ) {
    return normalized;
  }
  return 'info';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PiciBuildConfig {
  const apiUrl = stripTrailingSlash(
    readEnv(env, 'PICIBUILD_API_URL', 'GODOT_OPTIMIZER_API_URL') ?? DEFAULT_API_URL,
  );
  const apiKey = readEnv(env, 'PICIBUILD_API_KEY', 'GODOT_OPTIMIZER_API_KEY');
  const dashboardUrl = stripTrailingSlash(
    readEnv(env, 'PICIBUILD_DASHBOARD_URL', 'GODOT_OPTIMIZER_DASHBOARD_URL') ??
      DEFAULT_DASHBOARD_URL,
  );
  const cacheDir = path.resolve(
    readEnv(env, 'PICIBUILD_CACHE_DIR', 'GODOT_OPTIMIZER_CACHE_DIR') ?? defaultCacheDir(env),
  );

  const timeoutRaw = readEnv(env, 'PICIBUILD_TIMEOUT_MS', 'GODOT_OPTIMIZER_TIMEOUT_MS');
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    const parsed = Number.parseInt(timeoutRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      timeoutMs = parsed;
    }
  }

  const allowedRaw = readEnv(env, 'PICIBUILD_ALLOWED_DIRS', 'GODOT_OPTIMIZER_ALLOWED_DIRS');
  const allowedDownloadDirs = allowedRaw
    ? allowedRaw
        .split(',')
        .map((dir) => dir.trim())
        .filter(Boolean)
        .map((dir) => path.resolve(dir))
    : [];

  const logLevel = parseLogLevel(readEnv(env, 'PICIBUILD_LOG_LEVEL', 'GODOT_OPTIMIZER_LOG_LEVEL'));

  return {
    apiUrl,
    apiKey,
    dashboardUrl,
    cacheDir,
    timeoutMs,
    allowedDownloadDirs,
    logLevel,
  };
}
