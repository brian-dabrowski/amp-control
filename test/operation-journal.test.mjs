import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  OperationJournal,
  isTerminalJournalStatus,
  sanitizeJournalPatch,
} from "../server/operation-journal.mjs";

async function temporaryDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "amp-operation-journal-test-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function sequence(values) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

test("journal atomically maintains one sanitized JSON file per operation", async (t) => {
  const directory = await temporaryDirectory(t);
  let tempNumber = 0;
  const journal = new OperationJournal({
    directory,
    operationIdFactory: () => "operation-001",
    temporaryTokenFactory: () => `temp-${++tempNumber}`,
    now: sequence([
      Date.parse("2026-08-30T12:00:00.000Z"),
      Date.parse("2026-08-30T12:00:01.000Z"),
      Date.parse("2026-08-30T12:00:03.500Z"),
    ]),
  });

  const handle = await journal.start({
    operation: "stop",
    instanceName: "GameServer01",
    stateBefore: 20,
    activeUsers: 0,
  });
  await handle.update({
    stateCode: 40,
    blockers: [{ code: "NONE" }],
    warnings: [{ code: "PORT_CHECK_PENDING" }],
  });
  const completed = await handle.complete({
    stateAfter: 0,
    gamePortListening: false,
    authoritative: true,
    verified: true,
    outcome: "STOPPED",
  });

  assert.equal(handle.operationId, "operation-001");
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.durationMs, 3_500);
  assert.equal(completed.stateBefore, 20);
  assert.equal(completed.stateAfter, 0);
  assert.deepEqual(completed.warningCodes, ["PORT_CHECK_PENDING"]);
  assert.ok(isTerminalJournalStatus(completed.status));

  const files = await readdir(directory);
  assert.deepEqual(files, ["operation-001.json"]);
  const persisted = JSON.parse(
    await readFile(path.join(directory, "operation-001.json"), "utf8"),
  );
  assert.deepEqual(persisted, completed);
});

test("journal drops secrets, sessions, tokens, endpoints, infrastructure IDs, and raw errors", async (t) => {
  const directory = await temporaryDirectory(t);
  let tempNumber = 0;
  const journal = new OperationJournal({
    directory,
    operationIdFactory: () => "operation-002",
    temporaryTokenFactory: () => `temp-${++tempNumber}`,
  });
  const handle = await journal.start({
    operation: "start",
    instanceName: "GameServer01",
    username: "LEAK_USERNAME",
    password: "LEAK_PASSWORD",
    sessionId: "LEAK_SESSION",
    token: "LEAK_TOKEN",
    controllerUrl: "https://LEAK_CONTROLLER",
    subscriptionId: "LEAK_SUBSCRIPTION",
    vaultId: "LEAK_VAULT",
    nested: { secret: "LEAK_NESTED" },
  });
  const failed = await handle.fail({
    code: "SAFE_FAILURE",
    message: "LEAK_MESSAGE",
    error: new Error("LEAK_ERROR"),
    warnings: ["SAFE_WARNING", "leak-warning-value"],
  });

  assert.equal(failed.reasonCode, "SAFE_FAILURE");
  assert.deepEqual(failed.warningCodes, ["SAFE_WARNING"]);
  const raw = await readFile(path.join(directory, "operation-002.json"), "utf8");
  assert.doesNotMatch(
    raw,
    /LEAK_|username|password|session|token|controller|subscription|vault|message|nested/i,
  );
});

test("sanitizer is a primitive allowlist rather than a recursive redactor", () => {
  assert.deepEqual(
    sanitizeJournalPatch({
      stateBefore: { code: 20, password: "hidden" },
      stateAfter: "Stopped",
      activeUsers: 2,
      gamePort: 2456,
      gamePortListening: null,
      authoritative: true,
      verified: false,
      outcome: "STOPPED",
      blockerCodes: ["ACTIVE_USERS", "bad code"],
      arbitrary: "not persisted",
    }),
    {
      stateAfter: "Stopped",
      activeUsers: 2,
      gamePort: 2456,
      gamePortListening: null,
      authoritative: true,
      verified: false,
      outcome: "STOPPED",
      blockerCodes: ["ACTIVE_USERS"],
    },
  );
});

test("terminal journal handles reject later updates without changing the file", async (t) => {
  const directory = await temporaryDirectory(t);
  let tempNumber = 0;
  const journal = new OperationJournal({
    directory,
    operationIdFactory: () => "operation-003",
    temporaryTokenFactory: () => `temp-${++tempNumber}`,
  });
  const handle = await journal.start({
    operation: "start",
    instanceName: "GameServer01",
  });
  const completed = await handle.complete({ outcome: "READY" });
  const before = await readFile(path.join(directory, "operation-003.json"), "utf8");

  await assert.rejects(handle.update({ stateAfter: 100 }), {
    code: "JOURNAL_ALREADY_COMPLETE",
  });
  const after = await readFile(path.join(directory, "operation-003.json"), "utf8");
  assert.equal(after, before);
  assert.equal(completed.outcome, "READY");
});

test("read returns the safe stored schema across journal instances", async (t) => {
  const directory = await temporaryDirectory(t);
  let tempNumber = 0;
  const writer = new OperationJournal({
    directory,
    operationIdFactory: () => "operation-004",
    temporaryTokenFactory: () => `temp-${++tempNumber}`,
  });
  const handle = await writer.start({
    operation: "status",
    instanceName: "GameServer01",
    stateAfter: 20,
    activeUsers: 1,
  });
  await handle.complete({ outcome: "READY", verified: true });

  const filePath = path.join(directory, "operation-004.json");
  const tampered = JSON.parse(await readFile(filePath, "utf8"));
  tampered.password = "LEAK_PASSWORD";
  tampered.sessionId = "LEAK_SESSION";
  tampered.controllerUrl = "https://LEAK_CONTROLLER";
  await writeFile(filePath, JSON.stringify(tampered), "utf8");

  const reader = new OperationJournal({ directory });
  const record = await reader.read("operation-004");
  assert.equal(record.operationId, "operation-004");
  assert.equal(record.status, "succeeded");
  assert.equal(record.outcome, "READY");
  assert.equal(record.verified, true);
  assert.doesNotMatch(JSON.stringify(record), /LEAK_|password|session|controller/i);
});

test("read maps invalid IDs, missing files, and malformed records to fixed errors", async (t) => {
  const directory = await temporaryDirectory(t);
  const journal = new OperationJournal({ directory });

  await assert.rejects(journal.read("../outside"), {
    code: "JOURNAL_INVALID_ID",
    message: "The AMP operation journal identifier is invalid.",
  });
  await assert.rejects(journal.read("missing-operation"), {
    code: "JOURNAL_NOT_FOUND",
    message: "The requested AMP operation journal was not found.",
  });

  await writeFile(path.join(directory, "malformed-operation.json"), "{not-json", "utf8");
  await assert.rejects(journal.read("malformed-operation"), {
    code: "JOURNAL_INVALID",
    message: "The requested AMP operation journal is invalid.",
  });
});
