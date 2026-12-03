import assert from "node:assert/strict";
import { readFile, rm, utimes, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  OperationLockError,
  acquireOperationLock,
  getOperationLockPath,
  releaseOperationLock,
} from "../server/operation-lock.mjs";

async function temporaryDirectory(t) {
  const directory = await import("node:fs/promises").then(({ mkdtemp }) =>
    mkdtemp(path.join(os.tmpdir(), "amp-operation-lock-test-")));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("exclusive creation allows exactly one concurrent owner", async (t) => {
  const directory = await temporaryDirectory(t);
  let tokenNumber = 0;
  const options = {
    instanceName: "GameServer01",
    operation: "stop",
    directory,
    tokenFactory: () => `owner-${++tokenNumber}`,
  };

  const attempts = await Promise.allSettled([
    acquireOperationLock(options),
    acquireOperationLock(options),
  ]);
  const fulfilled = attempts.filter((result) => result.status === "fulfilled");
  const rejected = attempts.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof OperationLockError);
  assert.equal(rejected[0].reason.code, "OPERATION_IN_PROGRESS");
  await fulfilled[0].value.release();
});

test("release requires the exact owner token and never deletes a replacement lock", async (t) => {
  const directory = await temporaryDirectory(t);
  const handle = await acquireOperationLock({
    instanceName: "GameServer01",
    operation: "start",
    directory,
    tokenFactory: () => "original-owner",
  });

  await assert.rejects(
    releaseOperationLock({
      instanceName: "GameServer01",
      ownerToken: "wrong-owner",
      directory,
    }),
    { code: "OPERATION_LOCK_OWNERSHIP_LOST" },
  );

  const lockPath = getOperationLockPath("GameServer01", directory);
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).ownerToken, "original-owner");
  assert.equal(await handle.release(), true);
  assert.equal(await handle.release(), false);
});

test("stale lock owned by a dead process is recovered", async (t) => {
  const directory = await temporaryDirectory(t);
  await mkdir(directory, { recursive: true });
  const lockPath = getOperationLockPath("GameServer01", directory);
  const oldTime = new Date("2026-01-01T00:00:00.000Z");
  await writeFile(
    lockPath,
    `${JSON.stringify({
      version: 1,
      ownerToken: "dead-owner",
      pid: 999_999,
      operation: "stop",
      acquiredAt: oldTime.toISOString(),
    })}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await utimes(lockPath, oldTime, oldTime);

  let tokenNumber = 0;
  const handle = await acquireOperationLock({
    instanceName: "GameServer01",
    operation: "start",
    directory,
    staleAfterMs: 1_000,
    now: () => new Date("2026-01-01T00:10:00.000Z").getTime(),
    isProcessAlive: () => false,
    tokenFactory: () => `recovery-${++tokenNumber}`,
  });

  assert.equal(handle.ownerToken, "recovery-1");
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).ownerToken, "recovery-1");
  await handle.release();
});

test("stale timestamp alone cannot evict a live owner", async (t) => {
  const directory = await temporaryDirectory(t);
  await mkdir(directory, { recursive: true });
  const lockPath = getOperationLockPath("GameServer01", directory);
  const oldTime = new Date("2026-01-01T00:00:00.000Z");
  await writeFile(
    lockPath,
    `${JSON.stringify({
      version: 1,
      ownerToken: "live-owner",
      pid: 1234,
      operation: "stop",
      acquiredAt: oldTime.toISOString(),
    })}\n`,
    "utf8",
  );
  await utimes(lockPath, oldTime, oldTime);

  await assert.rejects(
    acquireOperationLock({
      instanceName: "GameServer01",
      operation: "start",
      directory,
      staleAfterMs: 1_000,
      now: () => new Date("2026-01-01T00:10:00.000Z").getTime(),
      isProcessAlive: () => true,
      tokenFactory: () => "challenger",
    }),
    { code: "OPERATION_IN_PROGRESS" },
  );
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).ownerToken, "live-owner");
});

test("refresh and release detect lost ownership", async (t) => {
  const directory = await temporaryDirectory(t);
  const handle = await acquireOperationLock({
    instanceName: "GameServer01",
    operation: "stop",
    directory,
    tokenFactory: () => "first-owner",
  });
  const lockPath = getOperationLockPath("GameServer01", directory);
  await writeFile(
    lockPath,
    `${JSON.stringify({
      version: 1,
      ownerToken: "replacement-owner",
      pid: process.pid,
      operation: "start",
      acquiredAt: new Date().toISOString(),
    })}\n`,
    "utf8",
  );

  await assert.rejects(handle.refresh(), {
    code: "OPERATION_LOCK_OWNERSHIP_LOST",
  });
  await assert.rejects(handle.release(), {
    code: "OPERATION_LOCK_OWNERSHIP_LOST",
  });
  assert.equal(JSON.parse(await readFile(lockPath, "utf8")).ownerToken, "replacement-owner");
});
