import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { StopChallengeStore } from "../server/challenge-store.mjs";
import { OperationJournal } from "../server/operation-journal.mjs";
import { acquireOperationLock } from "../server/operation-lock.mjs";
import { AmpControlService, toPublicToolError } from "../server/service.mjs";

function readyStatus(activeUsers = 0) {
  return {
    instanceName: "GameServer01",
    friendlyName: "Example Game Server",
    authoritative: true,
    source: "managed_core",
    daemonRunning: true,
    stateCode: 20,
    stateName: "Ready",
    activeUsersKnown: true,
    activeUsers,
    gamePortKnown: true,
    gamePort: 2456,
    gamePortListening: true,
    observedAt: "2026-08-30T12:00:00.000Z",
  };
}

function stoppedResult(before) {
  return {
    action: "stop",
    outcome: "succeeded",
    mutationDelivery: "acknowledged",
    before,
    after: {
      ...before,
      stateCode: 0,
      stateName: "Stopped",
      activeUsers: 0,
      gamePortListening: false,
    },
    verified: true,
    blockers: [],
    warnings: [],
    retryGuidance: "none",
  };
}

async function createService(fakeClient) {
  const root = await mkdtemp(path.join(os.tmpdir(), "amp-service-test-"));
  const service = new AmpControlService({
    ampClient: fakeClient,
    acquireLock: (options) => acquireOperationLock({
      ...options,
      directory: path.join(root, "locks"),
    }),
    journal: new OperationJournal({ directory: path.join(root, "journal") }),
    challengeStore: new StopChallengeStore({ directory: path.join(root, "challenges") }),
  });
  return { service, root };
}

test("verified stop is journaled and returned with an operation id", async () => {
  const before = readyStatus(0);
  const fakeClient = {
    stopInstance: async () => stoppedResult(before),
  };
  const { service, root } = await createService(fakeClient);
  try {
    const result = await service.stopInstance({ instanceName: "GameServer01", timeoutMs: 5_000 });
    assert.equal(result.action, "stop_instance");
    assert.equal(result.requestedAction, "stop");
    assert.equal(result.outcome, "succeeded");
    assert.equal(typeof result.operationId, "string");
    const journal = await service.getOperation({ operationId: result.operationId });
    assert.equal(journal.operation.status, "succeeded");
    assert.equal(journal.operation.verified, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("active-user challenge is count-bound and consumed before high-risk stop", async () => {
  const before = readyStatus(2);
  let expectedCount;
  const fakeClient = {
    preflight: async () => ({
      action: "stop",
      allowed: false,
      mode: "blocked",
      observation: before,
      blockers: [{ code: "ACTIVE_USERS_PRESENT", message: "blocked" }],
    }),
    stopInstanceWithActiveUsers: async ({ expectedActiveUsers }) => {
      expectedCount = expectedActiveUsers;
      return stoppedResult(before);
    },
  };
  const { service, root } = await createService(fakeClient);
  try {
    const prepared = await service.prepareStopWithActiveUsers({
      instanceName: "GameServer01",
      timeoutMs: 5_000,
    });
    assert.equal(prepared.outcome, "confirmation_required");
    const result = await service.stopInstanceWithActiveUsers({
      instanceName: "GameServer01",
      challengeId: prepared.challenge.challengeId,
      timeoutMs: 5_000,
    });
    assert.equal(expectedCount, 2);
    assert.equal(result.verified, true);
    await assert.rejects(() => service.stopInstanceWithActiveUsers({
      instanceName: "GameServer01",
      challengeId: prepared.challenge.challengeId,
      timeoutMs: 5_000,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown errors are sanitized", () => {
  const error = toPublicToolError(new Error("secret-value-or-token"));
  assert.deepEqual(error, {
    code: "INTERNAL_ERROR",
    message: "The local AMP control operation failed unexpectedly.",
  });
});

test("preflight preserves the tool action and separates the requested AMP action", async () => {
  const fakeClient = {
    preflight: async () => ({
      action: "stop",
      allowed: true,
      mode: "mutate",
      observation: readyStatus(0),
      blockers: [],
    }),
  };
  const { service, root } = await createService(fakeClient);
  try {
    const result = await service.preflightInstanceAction({
      instanceName: "GameServer01",
      action: "stop",
      timeoutMs: 5_000,
    });
    assert.equal(result.action, "preflight_instance_action");
    assert.equal(result.requestedAction, "stop");
    assert.equal(result.outcome, "ready");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
