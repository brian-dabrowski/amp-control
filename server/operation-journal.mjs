import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CODE_PATTERN = /^[A-Z][A-Z0-9_.-]{0,79}$/;
const TERMINAL_STATUSES = new Set(["succeeded", "failed"]);
const JOURNAL_STATUSES = new Set(["started", "in_progress", ...TERMINAL_STATUSES]);

export class OperationJournalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OperationJournalError";
    this.code = code;
  }
}

function journalError(code) {
  const messages = {
    JOURNAL_IO: "The AMP operation journal could not be safely updated.",
    JOURNAL_NOT_FOUND: "The requested AMP operation journal was not found.",
    JOURNAL_INVALID: "The requested AMP operation journal is invalid.",
    JOURNAL_INVALID_ID: "The AMP operation journal identifier is invalid.",
    JOURNAL_ALREADY_COMPLETE: "The AMP operation journal is already complete.",
  };
  return new OperationJournalError(code, messages[code] ?? messages.JOURNAL_IO);
}

function defaultDirectory() {
  const localData = process.env.LOCALAPPDATA;
  if (typeof localData === "string" && localData.length > 0) {
    return path.join(localData, "OpenAI", "Codex", "amp-control", "journal");
  }
  return path.join(os.tmpdir(), "openai-codex-amp-control", "journal");
}

function validateLabel(value, name) {
  if (typeof value !== "string" || !LABEL_PATTERN.test(value)) {
    throw new TypeError(`${name} must be a simple non-empty identifier.`);
  }
  return value;
}

function nowMilliseconds(now) {
  const value = now();
  const milliseconds = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(milliseconds)) {
    throw new TypeError("now must return a valid time.");
  }
  return milliseconds;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function safeCode(value) {
  return typeof value === "string" && CODE_PATTERN.test(value) ? value : undefined;
}

function safeCodes(value) {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const codes = [...new Set(value.map((item) => safeCode(item?.code ?? item)).filter(Boolean))];
  return codes.length > 0 ? codes : undefined;
}

function safeState(value) {
  if (value === null) {
    return null;
  }
  if (Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === "string" && LABEL_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

function safeNullableBoolean(value) {
  return value === null || typeof value === "boolean" ? value : undefined;
}

function safeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeTimestamp(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined;
}

/**
 * Converts an arbitrary operation observation into a deliberately small,
 * non-recursive allowlist. Unknown fields and free-form messages are dropped.
 */
export function sanitizeJournalPatch(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const sanitized = {};
  const stateBefore = safeState(input.stateBefore ?? input.beforeStateCode);
  const stateAfter = safeState(input.stateAfter ?? input.afterStateCode ?? input.stateCode);
  const activeUsers = input.activeUsers === null
    ? null
    : safeNonNegativeInteger(input.activeUsers);
  const gamePort = input.gamePort === null
    ? null
    : safeNonNegativeInteger(input.gamePort);
  const gamePortListening = safeNullableBoolean(input.gamePortListening);
  const ampDaemonRunning = safeNullableBoolean(input.ampDaemonRunning);
  const authoritative = safeNullableBoolean(input.authoritative);
  const verified = safeNullableBoolean(input.verified);
  const outcome = safeCode(input.outcome);
  const reasonCode = safeCode(input.reasonCode ?? input.errorCode ?? input.code);
  const blockerCodes = safeCodes(input.blockerCodes ?? input.blockers);
  const warningCodes = safeCodes(input.warningCodes ?? input.warnings);
  const durationMs = safeNonNegativeInteger(input.durationMs);

  if (stateBefore !== undefined) sanitized.stateBefore = stateBefore;
  if (stateAfter !== undefined) sanitized.stateAfter = stateAfter;
  if (activeUsers !== undefined) sanitized.activeUsers = activeUsers;
  if (gamePort !== undefined) sanitized.gamePort = gamePort;
  if (gamePortListening !== undefined) sanitized.gamePortListening = gamePortListening;
  if (ampDaemonRunning !== undefined) sanitized.ampDaemonRunning = ampDaemonRunning;
  if (authoritative !== undefined) sanitized.authoritative = authoritative;
  if (verified !== undefined) sanitized.verified = verified;
  if (outcome !== undefined) sanitized.outcome = outcome;
  if (reasonCode !== undefined) sanitized.reasonCode = reasonCode;
  if (blockerCodes !== undefined) sanitized.blockerCodes = blockerCodes;
  if (warningCodes !== undefined) sanitized.warningCodes = warningCodes;
  if (durationMs !== undefined) sanitized.durationMs = durationMs;

  return sanitized;
}

function sanitizeStoredRecord(input, expectedOperationId) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw journalError("JOURNAL_INVALID");
  }

  const operationId = input.operationId;
  const operation = input.operation;
  const instanceName = input.instanceName;
  const status = input.status;
  const startedAt = safeTimestamp(input.startedAt);
  const updatedAt = safeTimestamp(input.updatedAt);
  const completedAt = input.completedAt === undefined
    ? undefined
    : safeTimestamp(input.completedAt);

  if (
    input.schemaVersion !== 1 ||
    operationId !== expectedOperationId ||
    typeof operationId !== "string" ||
    !LABEL_PATTERN.test(operationId) ||
    typeof operation !== "string" ||
    !LABEL_PATTERN.test(operation) ||
    typeof instanceName !== "string" ||
    !LABEL_PATTERN.test(instanceName) ||
    !JOURNAL_STATUSES.has(status) ||
    startedAt === undefined ||
    updatedAt === undefined ||
    (input.completedAt !== undefined && completedAt === undefined) ||
    (TERMINAL_STATUSES.has(status) && completedAt === undefined)
  ) {
    throw journalError("JOURNAL_INVALID");
  }

  const record = {
    schemaVersion: 1,
    operationId,
    operation,
    instanceName,
    status,
    startedAt,
    updatedAt,
    ...sanitizeJournalPatch(input),
  };
  if (completedAt !== undefined) {
    record.completedAt = completedAt;
  }
  return record;
}

async function writeAtomic(directory, operationId, record, tokenFactory) {
  const targetPath = path.join(directory, `${operationId}.json`);
  const temporaryPath = path.join(directory, `.${operationId}.${tokenFactory()}.tmp`);
  let fileHandle;

  try {
    fileHandle = await open(temporaryPath, "wx", 0o600);
    await fileHandle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = null;
    await rename(temporaryPath, targetPath);
  } catch {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    await unlink(temporaryPath).catch(() => {});
    throw journalError("JOURNAL_IO");
  }

  return targetPath;
}

export class OperationJournal {
  #directory;
  #now;
  #operationIdFactory;
  #temporaryTokenFactory;

  constructor({
    directory = defaultDirectory(),
    now = Date.now,
    operationIdFactory = randomUUID,
    temporaryTokenFactory = randomUUID,
  } = {}) {
    if (
      typeof directory !== "string" ||
      directory.length === 0 ||
      typeof now !== "function" ||
      typeof operationIdFactory !== "function" ||
      typeof temporaryTokenFactory !== "function"
    ) {
      throw new TypeError("Valid journal configuration is required.");
    }
    this.#directory = directory;
    this.#now = now;
    this.#operationIdFactory = operationIdFactory;
    this.#temporaryTokenFactory = temporaryTokenFactory;
  }

  async read(operationId) {
    if (typeof operationId !== "string" || !LABEL_PATTERN.test(operationId)) {
      throw journalError("JOURNAL_INVALID_ID");
    }

    const filePath = path.join(this.#directory, `${operationId}.json`);
    let raw;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw journalError("JOURNAL_NOT_FOUND");
      }
      throw journalError("JOURNAL_IO");
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw journalError("JOURNAL_INVALID");
    }

    return clone(sanitizeStoredRecord(parsed, operationId));
  }

  async start({ operation, instanceName, ...initialObservation } = {}) {
    validateLabel(operation, "operation");
    validateLabel(instanceName, "instanceName");
    const operationId = validateLabel(this.#operationIdFactory(), "operationId");
    const startedAtMs = nowMilliseconds(this.#now);
    let record = {
      schemaVersion: 1,
      operationId,
      operation,
      instanceName,
      status: "started",
      startedAt: new Date(startedAtMs).toISOString(),
      updatedAt: new Date(startedAtMs).toISOString(),
      ...sanitizeJournalPatch(initialObservation),
    };

    try {
      await mkdir(this.#directory, { recursive: true });
      await writeAtomic(
        this.#directory,
        operationId,
        record,
        this.#temporaryTokenFactory,
      );
    } catch (error) {
      if (error instanceof OperationJournalError) {
        throw error;
      }
      throw journalError("JOURNAL_IO");
    }

    let queue = Promise.resolve();
    let terminal = false;

    const commit = (status, patch, isTerminal) => {
      const work = queue.then(async () => {
        if (terminal) {
          throw journalError("JOURNAL_ALREADY_COMPLETE");
        }

        const updatedAtMs = nowMilliseconds(this.#now);
        record = {
          ...record,
          ...sanitizeJournalPatch(patch),
          status,
          updatedAt: new Date(updatedAtMs).toISOString(),
        };
        if (isTerminal) {
          record.completedAt = new Date(updatedAtMs).toISOString();
          record.durationMs = Math.max(0, updatedAtMs - startedAtMs);
        }

        await writeAtomic(
          this.#directory,
          operationId,
          record,
          this.#temporaryTokenFactory,
        );
        terminal = isTerminal;
        return clone(record);
      });
      queue = work.catch(() => {});
      return work;
    };

    return Object.freeze({
      operationId,
      snapshot() {
        return clone(record);
      },
      update(patch = {}) {
        return commit("in_progress", patch, false);
      },
      complete(patch = {}) {
        return commit("succeeded", patch, true);
      },
      fail(failure = {}) {
        return commit("failed", failure, true);
      },
    });
  }
}

export function createOperationJournal(options) {
  return new OperationJournal(options);
}

export function isTerminalJournalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}
