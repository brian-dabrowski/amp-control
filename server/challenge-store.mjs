import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ChallengeStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ChallengeStoreError";
    this.code = code;
  }
}

function assertInstanceName(instanceName) {
  if (typeof instanceName !== "string" || instanceName.length < 1 || instanceName.length > 128) {
    throw new ChallengeStoreError("INVALID_INSTANCE", "An exact AMP instance name is required.");
  }
}

function assertChallengeId(challengeId) {
  if (typeof challengeId !== "string" || !ID_PATTERN.test(challengeId)) {
    throw new ChallengeStoreError("INVALID_CHALLENGE", "The stop confirmation challenge is invalid.");
  }
}

async function writeAtomic(filePath, payload) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
  });
  await rename(temporaryPath, filePath);
}

export class StopChallengeStore {
  constructor({
    directory = path.join(os.homedir(), ".codex", "state", "amp-control", "challenges"),
    now = () => Date.now(),
    ttlMs = 120_000,
  } = {}) {
    this.directory = directory;
    this.now = now;
    this.ttlMs = ttlMs;
  }

  async create({ instanceName, activeUsers, stateCode }) {
    assertInstanceName(instanceName);
    if (!Number.isInteger(activeUsers) || activeUsers < 1) {
      throw new ChallengeStoreError(
        "ACTIVE_USERS_NOT_PRESENT",
        "A stop-with-active-users challenge requires a known positive active-user count.",
      );
    }
    if (!Number.isInteger(stateCode)) {
      throw new ChallengeStoreError("UNKNOWN_STATE", "The AMP application state is not authoritative.");
    }

    await mkdir(this.directory, { recursive: true });
    const createdAt = this.now();
    const challenge = {
      schemaVersion: 1,
      challengeId: randomUUID(),
      instanceName,
      activeUsers,
      stateCode,
      createdAtUtc: new Date(createdAt).toISOString(),
      expiresAtUtc: new Date(createdAt + this.ttlMs).toISOString(),
      consumed: false,
    };
    await writeAtomic(path.join(this.directory, `${challenge.challengeId}.json`), challenge);
    return challenge;
  }

  async consume({ challengeId, instanceName }) {
    assertChallengeId(challengeId);
    assertInstanceName(instanceName);

    const filePath = path.join(this.directory, `${challengeId}.json`);
    let challenge;
    try {
      challenge = JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      throw new ChallengeStoreError("CHALLENGE_NOT_FOUND", "The stop confirmation challenge was not found.");
    }

    if (challenge.challengeId !== challengeId || challenge.instanceName !== instanceName) {
      throw new ChallengeStoreError(
        "CHALLENGE_TARGET_MISMATCH",
        "The stop confirmation challenge does not match the requested instance.",
      );
    }
    if (challenge.consumed === true) {
      throw new ChallengeStoreError("CHALLENGE_REPLAYED", "The stop confirmation challenge was already used.");
    }

    const expiresAt = Date.parse(challenge.expiresAtUtc);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      throw new ChallengeStoreError("CHALLENGE_EXPIRED", "The stop confirmation challenge has expired.");
    }
    if (!Number.isInteger(challenge.activeUsers) || challenge.activeUsers < 1) {
      throw new ChallengeStoreError("INVALID_CHALLENGE", "The stop confirmation challenge is malformed.");
    }

    const consumed = {
      ...challenge,
      consumed: true,
      consumedAtUtc: new Date(this.now()).toISOString(),
    };
    await writeAtomic(filePath, consumed);
    return consumed;
  }
}
