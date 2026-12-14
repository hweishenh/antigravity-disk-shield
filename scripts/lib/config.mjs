import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  // Policy mode: "guard" (ask/rewrite risky cmds), "strict" (deny high-risk daemons), "audit" (allow all, watch only), "off"
  mode: 'guard',
  // Safely inject --max-columns & --max-filesize on simple unbounded `rg` invocations via PreToolUse overwrite
  autoBoundRipgrep: true,
  // Thresholds in megabytes
  taskLogWarnMB: 2,
  taskLogCriticalMB: 10,
  walWarnMB: 32,
  wpnWalWarnMB: 20,
  brainBloatWarnMB: 500,
  // PreInvocation check cadence (always checks on invocation 0 and every N invocations)
  preInvocationInterval: 5,
  // Stale cleanup defaults
  staleDays: 7,
  cleanArtifactMinMB: 25,
});

export function getConfigPath(env = process.env) {
  if (env.DISK_SHIELD_CONFIG) {
    return path.resolve(env.DISK_SHIELD_CONFIG);
  }
  if (env.PLUGIN_DATA) {
    return path.join(env.PLUGIN_DATA, 'config.json');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'disk-shield.json');
}

export function loadConfig(env = process.env) {
  const config = { ...DEFAULT_CONFIG };
  const configPath = getConfigPath(env);

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(DEFAULT_CONFIG)) {
          if (key in parsed && parsed[key] !== undefined) {
            config[key] = parsed[key];
          }
        }
      }
    }
  } catch {
    // Fail open to defaults if user config is malformed
  }

  if (env.DISK_SHIELD_MODE && ['guard', 'strict', 'audit', 'off'].includes(env.DISK_SHIELD_MODE)) {
    config.mode = env.DISK_SHIELD_MODE;
  }
  if (env.DISK_SHIELD_WARN_MB) {
    const n = Number(env.DISK_SHIELD_WARN_MB);
    if (Number.isFinite(n) && n > 0) config.taskLogWarnMB = n;
  }
  if (env.DISK_SHIELD_AUTO_BOUND_RG !== undefined) {
    config.autoBoundRipgrep = !['0', 'false', 'off'].includes(String(env.DISK_SHIELD_AUTO_BOUND_RG).toLowerCase());
  }

  return config;
}

export function saveConfig(partial, env = process.env) {
  const configPath = getConfigPath(env);
  const current = loadConfig(env);
  const next = { ...current };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (key in partial && partial[key] !== undefined) {
      next[key] = partial[key];
    }
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { configPath, config: next };
}
