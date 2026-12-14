import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Product directory names used by the Google Antigravity family:
 * - Antigravity 2.0 Desktop: ~/.gemini/antigravity
 * - Antigravity CLI (agy):   ~/.gemini/antigravity-cli
 * - Antigravity IDE:         ~/.gemini/antigravity-ide
 */
export const PRODUCT_PROFILES = Object.freeze([
  { id: 'desktop', label: 'Antigravity 2.0 (Desktop)', folder: 'antigravity' },
  { id: 'cli', label: 'Antigravity CLI (agy)', folder: 'antigravity-cli' },
  { id: 'ide', label: 'Antigravity IDE', folder: 'antigravity-ide' },
]);

export function getGeminiHome(env = process.env) {
  if (env.GEMINI_HOME) return path.resolve(env.GEMINI_HOME);
  return path.join(os.homedir(), '.gemini');
}

/**
 * Discovers all existing Antigravity product data roots on the host,
 * plus any custom root inferred from ANTIGRAVITY_DATA_DIR or hook payloads.
 */
export function discoverProductRoots({ env = process.env, extraRoots = [] } = {}) {
  const geminiHome = getGeminiHome(env);
  const roots = [];
  const seen = new Set();

  const addRoot = (id, label, rootPath) => {
    if (!rootPath) return;
    const resolved = path.resolve(rootPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    if (fs.existsSync(resolved)) {
      seen.add(key);
      roots.push({
        id,
        label,
        rootPath: resolved,
        brainDir: path.join(resolved, 'brain'),
        conversationsDir: path.join(resolved, 'conversations'),
        scratchDir: path.join(resolved, 'scratch'),
      });
    }
  };

  for (const profile of PRODUCT_PROFILES) {
    addRoot(profile.id, profile.label, path.join(geminiHome, profile.folder));
  }

  if (env.ANTIGRAVITY_DATA_DIR) {
    addRoot('custom-env', 'Custom (ANTIGRAVITY_DATA_DIR)', env.ANTIGRAVITY_DATA_DIR);
  }

  for (const extra of extraRoots) {
    if (extra) addRoot('custom', 'Custom Root', extra);
  }

  return roots;
}

/**
 * Infers the product root from a hook's artifactDirectoryPath (e.g. .../antigravity/brain/<conv-id>)
 * or transcriptPath.
 */
export function inferProductRootFromArtifactDir(artifactDirectoryPath) {
  if (!artifactDirectoryPath) return null;
  const resolved = path.resolve(artifactDirectoryPath);
  const parent = path.dirname(resolved);
  if (path.basename(parent).toLowerCase() === 'brain') {
    return path.dirname(parent);
  }
  return null;
}

/**
 * Discovers OS-specific Electron / Chromium cache directories for Antigravity apps.
 */
export function discoverElectronCacheDirs(platform = process.platform, env = process.env) {
  const home = os.homedir();
  const candidates = [];

  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(appData, 'Antigravity'),
      path.join(appData, 'Antigravity IDE'),
      path.join(localAppData, 'Antigravity'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Antigravity'),
      path.join(home, 'Library', 'Application Support', 'Antigravity IDE'),
      path.join(home, 'Library', 'Caches', 'Antigravity'),
    );
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const xdgCache = env.XDG_CACHE_HOME || path.join(home, '.cache');
    candidates.push(
      path.join(xdgConfig, 'Antigravity'),
      path.join(xdgConfig, 'Antigravity IDE'),
      path.join(xdgCache, 'Antigravity'),
    );
  }

  return candidates.filter((dir) => fs.existsSync(dir));
}

/**
 * Returns the Windows Push Notification database directory when running on Windows.
 */
export function getWindowsNotificationDir(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return null;
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.join(localAppData, 'Microsoft', 'Windows', 'Notifications');
  return fs.existsSync(dir) ? dir : null;
}

/**
 * Discovers possible installed Antigravity binaries for version inspection.
 */
export function discoverInstalledBinaries(platform = process.platform, env = process.env) {
  const home = os.homedir();
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
      path.join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
      path.join(localAppData, 'Programs', 'antigravity-ide', 'Antigravity.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity.app/Contents/Info.plist',
      path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'Info.plist'),
    );
  } else {
    candidates.push(
      '/usr/share/antigravity/resources/app/package.json',
      '/opt/Antigravity/resources/app/package.json',
      path.join(home, '.local', 'share', 'antigravity', 'resources', 'app', 'package.json'),
    );
  }

  return candidates.filter((p) => fs.existsSync(p));
}
