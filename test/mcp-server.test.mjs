import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createAmpMcpServer } from "../server/index.mjs";
import { loadAmpConfig } from "../server/config.mjs";
import { WindowsCredentialProvider, WindowsCredentialError } from "../server/windows-credentials.mjs";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configEnv = {
  AMP_CONTROLLER_ORIGIN: "https://amp.example.test",
  AMP_INSTANCE_NAMES: "GameServer01,GameServer02",
  LOCALAPPDATA: tmpdir(),
};
const config = loadAmpConfig(configEnv);

test("MCP wiring uses the configured origin and exact instance allowlist", async () => {
  const originalFetch = globalThis.fetch;
  const originalCredentials = WindowsCredentialProvider.prototype.getAmpCredentials;
  const calls = [];
  const allowed = ["GameServer01", "GameServer02"];
  const inventory = [...allowed, "Unrelated01"].map((name, index) => ({
    InstanceName: name, FriendlyName: "Friendly " + name, InstanceID: "instance-" + index,
    Running: true, AppState: 20
  }));
  WindowsCredentialProvider.prototype.getAmpCredentials = async () => ({
    username: "fixture-user", password: "fixture-password"
  });
  globalThis.fetch = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    assert.equal(url.origin, config.controllerOrigin);
    calls.push(url.pathname);
    const reply = data => new Response(JSON.stringify(data), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
    if (url.pathname.endsWith("/Core/Login"))
      return reply({ success: true, sessionID: "fixture-session" });
    if (url.pathname.endsWith("/Core/Logout")) return reply({ Status: true });
    if (url.pathname.endsWith("/GetInstances")) return reply([{ AvailableInstances: inventory }]);
    if (url.pathname.endsWith("/ManageInstance")) return reply({ Status: true, Result: "fixture-managed-token" });
    if (url.pathname.endsWith("/Core/GetStatus")) return reply({
      State: 20, Metrics: { "Active Users": { RawValue: 0 } },
      Ports: [{ Name: "Game Port", Port: 7778, Listening: true }]
    });
    throw new Error("Unexpected fixture request");
  };
  const server = createAmpMcpServer({ config });
  const client = new Client({ name: "amp-default-allowlist-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listed = await client.callTool({ name: "amp_list_instances", arguments: { timeoutSeconds: 5 } });
    assert.deepEqual(listed.structuredContent.instances.map(row => row.instanceName).sort(), [...allowed].sort());
    for (const name of allowed) {
      const result = await client.callTool({
        name: "amp_get_instance_status", arguments: { instanceName: name, timeoutSeconds: 5 }
      });
      assert.equal(result.isError, undefined);
      assert.equal(result._meta.credentialSource, "windows-credential-manager");
      assert.equal(result._meta.ampControlVersion, "0.1.2");
      assert.equal(JSON.stringify(result.structuredContent).includes(name), true);
    }
    const tools = await client.listTools();
    for (const tool of tools.tools.filter(row => row.inputSchema.properties.instanceName))
      assert.equal(tool.inputSchema.properties.instanceName.default, "GameServer01");
    for (const name of ["Unrelated01", "gameserver02", "GameServer", "Friendly GameServer02", "GameServer02 "]) {
      const before = calls.length;
      const result = await client.callTool({
        name: "amp_get_instance_status", arguments: { instanceName: name, timeoutSeconds: 5 }
      });
      assert.equal(result.isError, true);
      const error = JSON.parse(result.content[0].text).error;
      assert.equal(error.code, "INSTANCE_NOT_ALLOWED");
      assert.equal(calls.length, before);
    }
  } finally {
    await client.close();
    await server.close();
    globalThis.fetch = originalFetch;
    WindowsCredentialProvider.prototype.getAmpCredentials = originalCredentials;
  }
});

test("missing Windows credential fails before any AMP request without cloud fallback", async () => {
  const originalCredentials = WindowsCredentialProvider.prototype.getAmpCredentials;
  const originalFetch = globalThis.fetch;
  let requests = 0;
  WindowsCredentialProvider.prototype.getAmpCredentials = async () => { throw new WindowsCredentialError("WINDOWS_CREDENTIAL_MISSING"); };
  globalThis.fetch = async () => { requests++; throw new Error("Should not connect"); };
  const server = createAmpMcpServer({ config });
  const client = new Client({name:"local-credential-failure-test",version:"1.0.0"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b); await client.connect(a);
    const result = await client.callTool({name:"amp_get_instance_status",arguments:{instanceName:"GameServer02",timeoutSeconds:5}});
    assert.equal(result.isError,true);
    assert.equal(JSON.parse(result.content[0].text).error.code,"WINDOWS_CREDENTIAL_MISSING");
    assert.equal(requests,0);
  } finally {
    await client.close(); await server.close();
    WindowsCredentialProvider.prototype.getAmpCredentials = originalCredentials;
    globalThis.fetch = originalFetch;
  }
});

test("bundled stdio MCP starts cleanly and exposes the intended typed tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(pluginRoot, "dist", "server.mjs")],
    cwd: pluginRoot,
    env: configEnv,
    stderr: "pipe",
  });
  const client = new Client({ name: "amp-control-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().version, "0.1.2");
    const response = await client.listTools();
    const names = response.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "amp_get_instance_status",
      "amp_get_operation",
      "amp_list_instances",
      "amp_preflight_instance_action",
      "amp_prepare_stop_with_active_users",
      "amp_start_instance",
      "amp_stop_instance",
      "amp_stop_instance_with_active_users",
    ]);

    const stop = response.tools.find((tool) => tool.name === "amp_stop_instance");
    assert.equal(stop.annotations.readOnlyHint, false);
    assert.equal(stop.annotations.destructiveHint, true);
    assert.equal(typeof stop.title, "string");
    assert.equal(typeof stop.outputSchema, "object");
    assert.equal(Object.hasOwn(stop.inputSchema.properties, "controllerUrl"), false);
    assert.equal(Object.hasOwn(stop.inputSchema.properties, "username"), false);
    assert.equal(Object.hasOwn(stop.inputSchema.properties, "password"), false);

    for (const tool of response.tools) {
      assert.equal(typeof tool.title, "string");
      assert.equal(typeof tool.outputSchema, "object");
    }
    const prepare = response.tools.find((tool) => tool.name === "amp_prepare_stop_with_active_users");
    assert.equal(prepare.annotations.readOnlyHint, false);
    assert.equal(prepare.annotations.destructiveHint, false);
  } finally {
    await client.close();
  }
});

test("mutation structured output satisfies the declared MCP schema", async () => {
  const observation = {
    instanceName: "GameServer01",
    friendlyName: "Example Game Server",
    authoritative: true,
    source: "managed_core",
    daemonRunning: true,
    stateCode: 20,
    stateName: "Ready",
    activeUsersKnown: true,
    activeUsers: 0,
    gamePortKnown: true,
    gamePort: 2456,
    gamePortListening: true,
    observedAt: "2026-08-30T12:00:00.000Z",
  };
  const fakeService = {
    async startInstance() {
      return {
        schemaVersion: "1",
        requestId: "34fd50f7-5a4b-45c7-9e20-a9f8d57056a3",
        action: "start_instance",
        operationId: "197fab41-9225-4fd6-9844-18e6f7cb2f0d",
        target: "GameServer01",
        requestedAction: "start",
        outcome: "no_change",
        mutationDelivery: "not_sent",
        before: observation,
        after: observation,
        verified: true,
        blockers: [],
        warnings: [],
        retryGuidance: "none",
      };
    },
  };
  const server = createAmpMcpServer({ service: fakeService, config });
  const client = new Client({ name: "amp-control-schema-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const response = await client.callTool({
      name: "amp_start_instance",
      arguments: { instanceName: "GameServer01", timeoutSeconds: 5 },
    });
    assert.equal(response.isError, undefined);
    assert.equal(response.structuredContent.action, "start_instance");
    assert.equal(response.structuredContent.verified, true);
  } finally {
    await client.close();
    await server.close();
  }
});
