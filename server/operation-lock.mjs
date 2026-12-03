import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  stat,
  unlink,
  utimes,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_STALE_AFTER_MS = 5 * 60_000;
const DEFAULT_RETRY_DELAY_MS = 100;
const RECOVERY_STALE_AFTER_MS = 30_000;
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export class OperationLockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OperationLockError";
    this.code = code;
  }
}

function lockError(code) {
  const messages = {
    OPERATION_IN_PROGRESS:
      "Another AMP mutation is already in progress for this instance.",
    OPERATION_LOCK_OWNERSHIP_LOST:
      "The AMP operation lock is no longer owned by this operation.",
    OPERATION_LOCK_IO:
      "The AMP operation lock could not be safely updated.",
  };
  return new OperationLockError(code, messages[code] ?? messages.OPERATION_LOCK_IO);
}

function validateLabel(value, name) {
  if (typeof value !== "string" || !LABEL_PATTERN.test(value)) {
    throw new TypeError(`${name} must be a simple non-empty identifier.`);
  }
  return value;
}

function numberOption(value, fallback, name, minimum = 0) {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < minimum) {
    throw new TypeError(`${name} must be a finite number greater than or equal to ${minimum}.`);
  }
  return resolved;
}

function currentTime(now) {
  const value = now();
  const milliseconds = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(milliseconds)) {
    throw new TypeError("now must return a valid time.");
  }
  return milliseconds;
}

function defaultDirectory() {
  const localData = process.env.LOCALAPPDATA;
  if (typeof localData === "string" && localData.length > 0) {
    return path.join(localData, "OpenAI", "Codex", "amp-control", "locks");
  }
  return path.join(os.tmpdir(), "openai-codex-amp-control", "locks");
}

export function getOperationLockPath(instanceName, directory = defaultDirectory()) {
  validateLabel(instanceName, "instanceName");
  const digest = createHash("sha256").update(instanceName, "utf8").digest("hex");
  return path.join(directory, `${digest}.lock`);
}

function isMissing(error) {
  return error?.code === "ENOENT";
}

function isAlreadyPresent(error) {
  return error?.code === "EEXIST";
}

function defaultIsProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function readSnapshot(filePath) {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }

  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }

  let record = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      record = parsed;
    }
  } catch {
    // A process can die between exclusive creation and its first write. The
    // fresh file remains busy; only the age check below can recover it later.
  }

  return { record, stat: fileStat };
}

function sameSnapshot(left, right) {
  if (left === null || right === null) {
    return false;
  }

  const leftToken = left.record?.ownerToken;
  const rightToken = right.record?.ownerToken;
  if (typeof leftToken === "string" || typeof rightToken === "string") {
    return typeof leftToken === "string" && leftToken === rightToken;
  }

  return (
    left.stat.dev === right.stat.dev &&
    left.stat.ino === right.stat.ino &&
    left.stat.size === right.stat.size &&
    left.stat.mtimeMs === right.stat.mtimeMs
  );
}

function snapshotAgeMs(snapshot, nowMs) {
  const acquiredAt = Date.parse(snapshot?.record?.acquiredAt ?? "");
  const lastActivity = Number.isFinite(acquiredAt)
    ? Math.max(acquiredAt, snapshot.stat.mtimeMs)
    : snapshot.stat.mtimeMs;
  return nowMs - lastActivity;
}

function snapshotOwnerIsAlive(snapshot, isProcessAlive) {
  const pid = snapshot?.record?.pid;
  return Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid);
}

async function createExclusiveJson(filePath, record) {
  let fileHandle;
  try {
    fileHandle = await open(filePath, "wx", 0o600);
    await fileHandle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await fileHandle.sync();
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      await unlink(filePath).catch(() => {});
    }
    throw error;
  }
  await fileHandle.close();
}

async function unlinkIfOwned(filePath, ownerToken) {
  const snapshot = await readSnapshot(filePath);
  if (snapshot === null) {
    return false;
  }
  if (snapshot.record?.ownerToken !== ownerToken) {
    return false;
  }
  await unlink(filePath);
  return true;
}

async function clearAbandonedRecoveryMarker({
  recoveryPath,
  nowMs,
  isProcessAlive,
}) {
  const snapshot = await readSnapshot(recoveryPath);
  if (
    snapshot === null ||
    snapshotAgeMs(snapshot, nowMs) < RECOVERY_STALE_AFTER_MS ||
    snapshotOwnerIsAlive(snapshot, isProcessAlive)
  ) {
    return;
  }

  const token = snapshot.record?.ownerToken;
  if (typeof token !== "string" || token.length === 0) {
    const current = await readSnapshot(recoveryPath);
    if (sameSnapshot(snapshot, current)) {
      await unlink(recoveryPath).catch(() => {});
    }
    return;
  }

  await unlinkIfOwned(recoveryPath, token).catch(() => {});
}

async function tryRecoverStaleLock({
  lockPath,
  recoveryPath,
  staleAfterMs,
  nowMs,
  tokenFactory,
  isProcessAlive,
}) {
  const original = await readSnapshot(lockPath);
  if (
    original === null ||
    snapshotAgeMs(original, nowMs) < staleAfterMs ||
    snapshotOwnerIsAlive(original, isProcessAlive)
  ) {
    return false;
  }

  await clearAbandonedRecoveryMarker({ recoveryPath, nowMs, isProcessAlive });

  const recoveryToken = tokenFactory();
  try {
    await createExclusiveJson(recoveryPath, {
      version: 1,
      ownerToken: recoveryToken,
      pid: process.pid,
      acquiredAt: new Date(nowMs).toISOString(),
    });
  } catch (error) {
    if (isAlreadyPresent(error)) {
      return false;
    }
    throw error;
  }

  try {
    const current = await readSnapshot(lockPath);
    if (
      current === null ||
      !sameSnapshot(original, current) ||
      snapshotAgeMs(current, nowMs) < staleAfterMs ||
      snapshotOwnerIsAlive(current, isProcessAlive)
    ) {
      return current === null;
    }

    await unlink(lockPath);
    return true;
  } finally {
    await unlinkIfOwned(recoveryPath, recoveryToken).catch(() => {});
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function releaseOperationLock({
  instanceName,
  ownerToken,
  directory = defaultDirectory(),
}) {
  validateLabel(instanceName, "instanceName");
  if (typeof ownerToken !== "string" || ownerToken.length === 0) {
    throw new TypeError("ownerToken must be a non-empty string.");
  }

  const lockPath = getOperationLockPath(instanceName, directory);
  try {
    const released = await unlinkIfOwned(lockPath, ownerToken);
    if (!released) {
      throw lockError("OPERATION_LOCK_OWNERSHIP_LOST");
    }
    return true;
  } catch (error) {
    if (error instanceof OperationLockError) {
      throw error;
    }
    if (isMissing(error)) {
      return false;
    }
    throw lockError("OPERATION_LOCK_IO");
  }
}

export async function acquireOperationLock({
  instanceName,
  operation,
  directory = defaultDirectory(),
  staleAfterMs: staleOption,
  waitTimeoutMs: waitOption,
  retryDelayMs: retryOption,
  now = Date.now,
  tokenFactory = randomUUID,
  isProcessAlive = defaultIsProcessAlive,
} = {}) {
  validateLabel(instanceName, "instanceName");
  validateLabel(operation, "operation");
  if (typeof tokenFactory !== "function" || typeof isProcessAlive !== "function") {
    throw new TypeError("tokenFactory and isProcessAlive must be functions.");
  }

  const staleAfterMs = numberOption(
    staleOption,
    DEFAULT_STALE_AFTER_MS,
    "staleAfterMs",
    1,
  );
  const waitTimeoutMs = numberOption(waitOption, 0, "waitTimeoutMs");
  const retryDelayMs = numberOption(
    retryOption,
    DEFAULT_RETRY_DELAY_MS,
    "retryDelayMs",
    1,
  );
  const lockPath = getOperationLockPath(instanceName, directory);
  const recoveryPath = `${lockPath}.recovery`;
  const ownerToken = tokenFactory();
  if (typeof ownerToken !== "string" || ownerToken.length === 0) {
    throw new TypeError("tokenFactory must return a non-empty string.");
  }

  try {
    await mkdir(directory, { recursive: true });
  } catch {
    throw lockError("OPERATION_LOCK_IO");
  }

  const startedAtMs = currentTime(now);
  const deadlineMs = startedAtMs + waitTimeoutMs;

  for (;;) {
    const nowMs = currentTime(now);
    try {
      await clearAbandonedRecoveryMarker({ recoveryPath, nowMs, isProcessAlive });
      const recoverySnapshot = await readSnapshot(recoveryPath);
      if (recoverySnapshot === null) {
        await createExclusiveJson(lockPath, {
          version: 1,
          ownerToken,
          pid: process.pid,
          operation,
          acquiredAt: new Date(nowMs).toISOString(),
        });

        let released = false;
        return Object.freeze({
          ownerToken,
          async refresh() {
            if (released) {
              throw lockError("OPERATION_LOCK_OWNERSHIP_LOST");
            }
            const snapshot = await readSnapshot(lockPath);
            if (snapshot?.record?.ownerToken !== ownerToken) {
              throw lockError("OPERATION_LOCK_OWNERSHIP_LOST");
            }
            const refreshedAt = new Date(currentTime(now));
            await utimes(lockPath, refreshedAt, refreshedAt);
            return true;
          },
          async release() {
            if (released) {
              return false;
            }
            const result = await releaseOperationLock({
              instanceName,
              ownerToken,
              directory,
            });
            released = true;
            return result;
          },
        });
      }
    } catch (error) {
      if (!isAlreadyPresent(error)) {
        if (error instanceof OperationLockError) {
          throw error;
        }
        throw lockError("OPERATION_LOCK_IO");
      }
    }

    try {
      const recovered = await tryRecoverStaleLock({
        lockPath,
        recoveryPath,
        staleAfterMs,
        nowMs,
        tokenFactory,
        isProcessAlive,
      });
      if (recovered) {
        continue;
      }
    } catch (error) {
      if (!(error instanceof OperationLockError)) {
        throw lockError("OPERATION_LOCK_IO");
      }
      throw error;
    }

    if (nowMs >= deadlineMs) {
      throw lockError("OPERATION_IN_PROGRESS");
    }
    await sleep(Math.min(retryDelayMs, Math.max(1, deadlineMs - nowMs)));
  }
}
