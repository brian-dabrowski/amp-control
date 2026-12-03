import { randomUUID } from "node:crypto";

import { AmpClientError } from "./amp-client.mjs";
import { WindowsCredentialError } from "./windows-credentials.mjs";
import { ChallengeStoreError } from "./challenge-store.mjs";
import { OperationJournalError } from "./operation-journal.mjs";
import { OperationLockError } from "./operation-lock.mjs";

const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_.-]{0,79}$/;

function requestEnvelope(action, payload = {}) {
  return {
    schemaVersion: "1",
    requestId: randomUUID(),
    action,
    ...payload,
  };
}

function journalPatchFromResult(result) {
  const after = result?.after ?? result?.observation ?? null;
  const before = result?.before ?? null;
  return {
    stateBefore: before?.stateCode,
    stateAfter: after?.stateCode,
    activeUsers: after?.activeUsersKnown === true ? after.activeUsers : null,
    gamePort: after?.gamePortKnown === true ? after.gamePort : null,
    gamePortListening: after?.gamePortKnown === true ? after.gamePortListening : null,
    ampDaemonRunning: after?.daemonRunning ?? null,
    authoritative: after?.authoritative ?? null,
    verified: result?.verified ?? false,
    outcome: typeof result?.outcome === "string" ? result.outcome.toUpperCase() : undefined,
    blockerCodes: result?.blockers,
    warningCodes: result?.warnings,
  };
}

function isVerifiedTerminal(result) {
  return result?.verified === true && ["succeeded", "no_change"].includes(result?.outcome);
}

function safeFailure(error) {
  const known = error instanceof AmpClientError
    || error instanceof WindowsCredentialError
    || error instanceof ChallengeStoreError
    || error instanceof OperationJournalError
    || error instanceof OperationLockError;
  if (known && typeof error.code === "string" && SAFE_CODE_PATTERN.test(error.code)) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "INTERNAL_ERROR",
    message: "The local AMP control operation failed unexpectedly.",
  };
}

export function toPublicToolError(error) {
  return safeFailure(error);
}

export class AmpControlService {
  constructor({ ampClient, acquireLock, journal, challengeStore } = {}) {
    if (
      !ampClient
      || typeof acquireLock !== "function"
      || !journal
      || !challengeStore
    ) {
      throw new TypeError("AMP control service dependencies are required.");
    }
    this.ampClient = ampClient;
    this.acquireLock = acquireLock;
    this.journal = journal;
    this.challengeStore = challengeStore;
  }

  async listInstances({ timeoutMs } = {}) {
    const instances = await this.ampClient.listInstances({ timeoutMs });
    return requestEnvelope("list_instances", {
      outcome: "succeeded",
      instances,
    });
  }

  async getInstanceStatus({ instanceName, timeoutMs } = {}) {
    const status = await this.ampClient.getStatus({ instanceName, timeoutMs });
    return requestEnvelope("get_instance_status", {
      target: instanceName,
      outcome: "succeeded",
      status,
    });
  }

  async preflightInstanceAction({ instanceName, action, timeoutMs } = {}) {
    const preflight = await this.ampClient.preflight({ instanceName, action, timeoutMs });
    const { action: requestedAction, ...details } = preflight;
    return requestEnvelope("preflight_instance_action", {
      target: instanceName,
      outcome: preflight.allowed ? "ready" : "blocked",
      requestedAction,
      ...details,
    });
  }

  async #runMutation({ instanceName, operation, execute }) {
    const lock = await this.acquireLock({
      instanceName,
      operation,
      waitTimeoutMs: 0,
    });
    let journalEntry;
    try {
      journalEntry = await this.journal.start({ operation, instanceName });
      const result = await execute();
      const patch = journalPatchFromResult(result);
      if (isVerifiedTerminal(result)) {
        await journalEntry.complete(patch);
      } else {
        await journalEntry.fail(patch);
      }
      const { action: requestedAction, ...details } = result;
      return requestEnvelope(operation, {
        operationId: journalEntry.operationId,
        target: instanceName,
        requestedAction,
        ...details,
      });
    } catch (error) {
      if (journalEntry) {
        const failure = safeFailure(error);
        await journalEntry.fail({ reasonCode: failure.code }).catch(() => {});
      }
      throw error;
    } finally {
      await lock.release().catch(() => {});
    }
  }

  async startInstance({ instanceName, timeoutMs } = {}) {
    return this.#runMutation({
      instanceName,
      operation: "start_instance",
      execute: () => this.ampClient.startInstance({ instanceName, timeoutMs }),
    });
  }

  async stopInstance({ instanceName, timeoutMs } = {}) {
    return this.#runMutation({
      instanceName,
      operation: "stop_instance",
      execute: () => this.ampClient.stopInstance({ instanceName, timeoutMs }),
    });
  }

  async prepareStopWithActiveUsers({ instanceName, timeoutMs } = {}) {
    const preflight = await this.ampClient.preflight({
      instanceName,
      action: "stop",
      timeoutMs,
    });
    const observation = preflight.observation;

    if (
      observation?.authoritative !== true
      || observation?.stateCode !== 20
      || observation?.activeUsersKnown !== true
    ) {
      return requestEnvelope("prepare_stop_with_active_users", {
        target: instanceName,
        outcome: "blocked",
        observation,
        blockers: [{
          code: "ACTIVE_USER_CONFIRMATION_UNAVAILABLE",
          message: "A fresh Ready-state status with a known active-user count is required.",
        }],
      });
    }

    if (!Number.isSafeInteger(observation.activeUsers) || observation.activeUsers < 1) {
      return requestEnvelope("prepare_stop_with_active_users", {
        target: instanceName,
        outcome: "not_required",
        observation,
        blockers: [],
      });
    }

    const challenge = await this.challengeStore.create({
      instanceName,
      activeUsers: observation.activeUsers,
      stateCode: observation.stateCode,
    });
    return requestEnvelope("prepare_stop_with_active_users", {
      target: instanceName,
      outcome: "confirmation_required",
      observation,
      challenge: {
        challengeId: challenge.challengeId,
        expectedActiveUsers: challenge.activeUsers,
        expiresAtUtc: challenge.expiresAtUtc,
      },
    });
  }

  async stopInstanceWithActiveUsers({ instanceName, challengeId, timeoutMs } = {}) {
    const lock = await this.acquireLock({
      instanceName,
      operation: "stop_instance_with_active_users",
      waitTimeoutMs: 0,
    });
    let journalEntry;
    try {
      const challenge = await this.challengeStore.consume({ challengeId, instanceName });
      journalEntry = await this.journal.start({
        operation: "stop_instance_with_active_users",
        instanceName,
        activeUsers: challenge.activeUsers,
      });
      const result = await this.ampClient.stopInstanceWithActiveUsers({
        instanceName,
        expectedActiveUsers: challenge.activeUsers,
        timeoutMs,
      });
      const patch = journalPatchFromResult(result);
      if (isVerifiedTerminal(result)) {
        await journalEntry.complete(patch);
      } else {
        await journalEntry.fail(patch);
      }
      const { action: requestedAction, ...details } = result;
      return requestEnvelope("stop_instance_with_active_users", {
        operationId: journalEntry.operationId,
        target: instanceName,
        requestedAction,
        ...details,
      });
    } catch (error) {
      if (journalEntry) {
        const failure = safeFailure(error);
        await journalEntry.fail({ reasonCode: failure.code }).catch(() => {});
      }
      throw error;
    } finally {
      await lock.release().catch(() => {});
    }
  }

  async getOperation({ operationId } = {}) {
    const operation = await this.journal.read(operationId);
    return requestEnvelope("get_operation", {
      outcome: "succeeded",
      operation,
    });
  }
}
