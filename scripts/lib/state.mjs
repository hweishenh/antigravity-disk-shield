import fs from 'node:fs';
import path from 'node:path';

/**
 * Write-minimal debounced alert state.
 *
 * Design invariant: On healthy turns (no alerts active and no prior alert file),
 * this module performs ZERO filesystem writes so Disk Shield itself adds zero
 * SSD wear during normal operation.
 */

export function computeAlertBucket(valueMB, warnMB) {
  if (valueMB < warnMB) return 0;
  if (valueMB < warnMB * 4) return 1;
  if (valueMB < warnMB * 16) return 2;
  if (valueMB < warnMB * 64) return 3;
  return 4;
}

export function getStateFilePath(artifactDirectoryPath) {
  if (!artifactDirectoryPath) return null;
  return path.join(artifactDirectoryPath, 'scratch', '.disk_shield_state.json');
}

export function readState(stateFilePath) {
  if (!stateFilePath) return null;
  try {
    if (!fs.existsSync(stateFilePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compares current alert signature against last persisted signature.
 * Only writes to disk when the alert state actually changes; removes the file
 * when conditions return to healthy.
 */
export function shouldEmitAndSyncState(stateFilePath, signature) {
  const prev = readState(stateFilePath);

  if (!signature) {
    // Healthy: if an old state file exists, remove it; otherwise do zero writes.
    if (prev && stateFilePath) {
      try {
        fs.unlinkSync(stateFilePath);
      } catch {
        // Ignore cleanup errors
      }
    }
    return false;
  }

  if (prev && prev.signature === signature) {
    // Already alerted for this exact escalation tier: zero writes, suppress duplicate
    return false;
  }

  if (stateFilePath) {
    try {
      fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
      fs.writeFileSync(
        stateFilePath,
        JSON.stringify({ signature, updatedAt: new Date().toISOString() }),
        'utf8',
      );
    } catch {
      // Fail open on state persistence error
    }
  }

  return true;
}
