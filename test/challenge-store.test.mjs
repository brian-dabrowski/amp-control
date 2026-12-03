import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { ChallengeStoreError, StopChallengeStore } from "../server/challenge-store.mjs";

test("stop challenge is target-bound and single use", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "amp-challenge-test-"));
  try {
    const store = new StopChallengeStore({ directory, now: () => 1_000, ttlMs: 60_000 });
    const challenge = await store.create({
      instanceName: "GameServer01",
      activeUsers: 2,
      stateCode: 20,
    });

    await assert.rejects(
      () => store.consume({ challengeId: challenge.challengeId, instanceName: "AnotherInstance" }),
      (error) => error instanceof ChallengeStoreError && error.code === "CHALLENGE_TARGET_MISMATCH",
    );

    const consumed = await store.consume({
      challengeId: challenge.challengeId,
      instanceName: "GameServer01",
    });
    assert.equal(consumed.consumed, true);

    await assert.rejects(
      () => store.consume({ challengeId: challenge.challengeId, instanceName: "GameServer01" }),
      (error) => error instanceof ChallengeStoreError && error.code === "CHALLENGE_REPLAYED",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("expired and unknown-user challenges are rejected", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "amp-challenge-test-"));
  let now = 1_000;
  try {
    const store = new StopChallengeStore({ directory, now: () => now, ttlMs: 10 });
    await assert.rejects(
      () => store.create({ instanceName: "GameServer01", activeUsers: 0, stateCode: 20 }),
      (error) => error instanceof ChallengeStoreError && error.code === "ACTIVE_USERS_NOT_PRESENT",
    );

    const challenge = await store.create({
      instanceName: "GameServer01",
      activeUsers: 1,
      stateCode: 20,
    });
    now = 2_000;
    await assert.rejects(
      () => store.consume({ challengeId: challenge.challengeId, instanceName: "GameServer01" }),
      (error) => error instanceof ChallengeStoreError && error.code === "CHALLENGE_EXPIRED",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
