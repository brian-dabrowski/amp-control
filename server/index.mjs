#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import path from "node:path";
import * as z from "zod/v4";

import { AmpClient } from "./amp-client.mjs";
import { loadAmpConfig } from "./config.mjs";
import { WindowsCredentialProvider } from "./windows-credentials.mjs";
import { StopChallengeStore } from "./challenge-store.mjs";
import { OperationJournal } from "./operation-journal.mjs";
import { acquireOperationLock } from "./operation-lock.mjs";
import { AmpControlService, toPublicToolError } from "./service.mjs";

const timeoutSchema = z.number()
  .int()
  .min(5)
  .max(55)
  .default(55)
  .describe("One operation-wide timeout in seconds, from 5 through 55.");

const uuidV4Schema = z.uuidv4();

const blockerSchema = z.object({
  code: z.string(),
  message: z.string(),
});

const observationSchema = z.object({
  instanceName: z.string(),
  friendlyName: z.string().nullable(),
  authoritative: z.boolean(),
  source: z.enum(["ads_controller", "managed_core"]),
  daemonRunning: z.boolean(),
  stateCode: z.number().int(),
  stateName: z.string(),
  activeUsersKnown: z.boolean(),
  activeUsers: z.number().int().nonnegative().nullable(),
  gamePortKnown: z.boolean(),
  gamePort: z.number().int().positive().nullable(),
  gamePortListening: z.boolean().nullable(),
  observedAt: z.string(),
});

const commonEnvelopeSchema = {
  schemaVersion: z.literal("1"),
  requestId: uuidV4Schema,
};

const mutationOutputSchema = {
  ...commonEnvelopeSchema,
  action: z.enum(["start_instance", "stop_instance", "stop_instance_with_active_users"]),
  operationId: uuidV4Schema,
  target: z.string(),
  requestedAction: z.enum(["start", "stop"]),
  outcome: z.enum(["succeeded", "no_change", "in_progress", "blocked", "indeterminate", "failed"]),
  mutationDelivery: z.enum(["not_sent", "acknowledged", "ambiguous"]),
  before: observationSchema,
  after: observationSchema,
  verified: z.boolean(),
  blockers: z.array(blockerSchema),
  warnings: z.array(z.string()),
  retryGuidance: z.string(),
};

const journalOperationSchema = z.object({
  schemaVersion: z.literal(1),
  operationId: z.string(),
  operation: z.string(),
  instanceName: z.string(),
  status: z.enum(["started", "in_progress", "succeeded", "failed"]),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  stateBefore: z.union([z.number().int(), z.string(), z.null()]).optional(),
  stateAfter: z.union([z.number().int(), z.string(), z.null()]).optional(),
  activeUsers: z.number().int().nonnegative().nullable().optional(),
  gamePort: z.number().int().nonnegative().nullable().optional(),
  gamePortListening: z.boolean().nullable().optional(),
  ampDaemonRunning: z.boolean().nullable().optional(),
  authoritative: z.boolean().nullable().optional(),
  verified: z.boolean().nullable().optional(),
  outcome: z.string().optional(),
  reasonCode: z.string().optional(),
  blockerCodes: z.array(z.string()).optional(),
  warningCodes: z.array(z.string()).optional(),
});

function milliseconds(seconds) {
  return seconds * 1_000;
}

function toolResult(payload) {
  return {
    _meta: { ampControlVersion: "0.1.2", credentialSource: "windows-credential-manager" },
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function toolFailure(error) {
  const safeError = toPublicToolError(error);
  const payload = {
    schemaVersion: "1",
    outcome: "failed",
    error: safeError,
  };
  return {
    _meta: { ampControlVersion: "0.1.2", credentialSource: "windows-credential-manager" },
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function guarded(handler) {
  return async (input) => {
    try {
      return toolResult(await handler(input));
    } catch (error) {
      return toolFailure(error);
    }
  };
}

export function createAmpMcpServer({ service, config = loadAmpConfig() } = {}) {
  const { controllerOrigin, allowedInstanceNames, stateDirectory } = config;
  const instanceSchema = z.string()
    .min(1)
    .max(128)
    .default(allowedInstanceNames[0])
    .describe("Exact allowlisted AMP InstanceName; friendly names are not accepted.");

  const resolvedService = service ?? new AmpControlService({
    ampClient: new AmpClient({
      credentialProvider: new WindowsCredentialProvider({ controllerOrigin }),
      allowedInstanceNames,
      controllerOrigin,
    }),
    acquireLock: (options) => acquireOperationLock({ ...options, directory: path.join(stateDirectory, "locks") }),
    journal: new OperationJournal({ directory: path.join(stateDirectory, "journal") }),
    challengeStore: new StopChallengeStore(),
  });

  const server = new McpServer({ name: "amp-control", version: "0.1.2" });

  server.registerTool("amp_list_instances", {
    title: "List AMP instances",
    description: "List the AMP instances authorized by this local server using controller inventory only.",
    inputSchema: { timeoutSeconds: timeoutSchema },
    outputSchema: {
      ...commonEnvelopeSchema,
      action: z.literal("list_instances"),
      outcome: z.literal("succeeded"),
      instances: z.array(observationSchema),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, guarded(({ timeoutSeconds }) => resolvedService.listInstances({
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_get_instance_status", {
    title: "Get AMP instance status",
    description: "Get fresh managed AMP status when possible; daemon-down controller status is clearly marked non-authoritative.",
    inputSchema: {
      instanceName: instanceSchema,
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: {
      ...commonEnvelopeSchema,
      action: z.literal("get_instance_status"),
      target: z.string(),
      outcome: z.literal("succeeded"),
      status: observationSchema,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, timeoutSeconds }) => resolvedService.getInstanceStatus({
    instanceName,
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_preflight_instance_action", {
    title: "Preflight an AMP action",
    description: "Read the current AMP state and evaluate whether a requested Start or Stop can proceed safely. This tool never mutates AMP.",
    inputSchema: {
      instanceName: instanceSchema,
      action: z.enum(["start", "stop"]),
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: {
      ...commonEnvelopeSchema,
      action: z.literal("preflight_instance_action"),
      target: z.string(),
      outcome: z.enum(["ready", "blocked"]),
      requestedAction: z.enum(["start", "stop"]),
      allowed: z.boolean(),
      mode: z.string(),
      observation: observationSchema,
      blockers: z.array(blockerSchema),
      warnings: z.array(blockerSchema).optional(),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, action, timeoutSeconds }) => resolvedService.preflightInstanceAction({
    instanceName,
    action,
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_start_instance", {
    title: "Start AMP instance",
    description: "Start an authorized AMP hosted application once and verify authoritative Ready state plus the listening game port.",
    inputSchema: {
      instanceName: instanceSchema,
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: mutationOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, timeoutSeconds }) => resolvedService.startInstance({
    instanceName,
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_stop_instance", {
    title: "Stop AMP instance",
    description: "Gracefully stop an authorized AMP application only from a safe state with an authoritative active-user count of zero.",
    inputSchema: {
      instanceName: instanceSchema,
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: mutationOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, timeoutSeconds }) => resolvedService.stopInstance({
    instanceName,
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_prepare_stop_with_active_users", {
    title: "Prepare active-user AMP stop",
    description: "Create a short-lived, target-and-count-bound local challenge after an explicitly authorized active-user disconnect request. It does not mutate AMP.",
    inputSchema: {
      instanceName: instanceSchema,
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: {
      ...commonEnvelopeSchema,
      action: z.literal("prepare_stop_with_active_users"),
      target: z.string(),
      outcome: z.enum(["blocked", "not_required", "confirmation_required"]),
      observation: observationSchema,
      blockers: z.array(blockerSchema).optional(),
      challenge: z.object({
        challengeId: uuidV4Schema,
        expectedActiveUsers: z.number().int().positive(),
        expiresAtUtc: z.string(),
      }).optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, timeoutSeconds }) => resolvedService.prepareStopWithActiveUsers({
    instanceName,
    timeoutMs: milliseconds(timeoutSeconds),
  })));

  server.registerTool("amp_stop_instance_with_active_users", {
    title: "Stop AMP instance with active users",
    description: "Use one fresh challenge to gracefully stop AMP while disconnecting exactly the confirmed active-user count. Unknown or changed counts always block.",
    inputSchema: {
      instanceName: instanceSchema,
      challengeId: uuidV4Schema.describe("Fresh challenge returned by amp_prepare_stop_with_active_users."),
      timeoutSeconds: timeoutSchema,
    },
    outputSchema: mutationOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, guarded(({ instanceName, challengeId, timeoutSeconds }) => (
    resolvedService.stopInstanceWithActiveUsers({
      instanceName,
      challengeId,
      timeoutMs: milliseconds(timeoutSeconds),
    })
  )));

  server.registerTool("amp_get_operation", {
    title: "Get AMP operation record",
    description: "Read a sanitized local operation record by ID after a timeout, ambiguous result, or another Codex window's mutation.",
    inputSchema: {
      operationId: uuidV4Schema,
    },
    outputSchema: {
      ...commonEnvelopeSchema,
      action: z.literal("get_operation"),
      outcome: z.literal("succeeded"),
      operation: journalOperationSchema,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, guarded(({ operationId }) => resolvedService.getOperation({ operationId })));

  return server;
}

async function main() {
  let config;
  try {
    config = loadAmpConfig();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const server = createAmpMcpServer({ config });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("AMP Control MCP server failed to start.");
    process.exitCode = 1;
  });
}
