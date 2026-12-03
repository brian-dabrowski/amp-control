import assert from "node:assert/strict";
import test from "node:test";

import {
  AmpClient,
  AmpClientError,
  isStartVerified,
  isStopVerified,
  parseManagedStatus,
} from "../server/amp-client.mjs";

const AMP_CONTROLLER_ORIGIN = "https://amp.example.test";
const INSTANCE_NAME = "GameServer01";
const FRIENDLY_NAME = "Example Game Server";
const INSTANCE_ID = "instance-1";

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(value === undefined ? "" : JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function managedStatus({
  state = 20,
  activeUsers = 0,
  includeActiveUsers = true,
  gamePort = 2456,
  gamePortListening = true,
  includeGamePort = true,
} = {}) {
  return {
    State: state,
    Metrics: includeActiveUsers
      ? { "Active Users": { RawValue: activeUsers } }
      : {},
    Ports: includeGamePort
      ? [{ Name: "Game Port", Port: gamePort, Listening: gamePortListening }]
      : [],
  };
}

function createClock() {
  let value = 1_000;
  return {
    now: () => value,
    sleep: async (milliseconds) => {
      value += milliseconds;
    },
  };
}

function createAmpFixture({
  daemonRunning = true,
  controllerState = 20,
  statuses = [managedStatus()],
  instanceName = INSTANCE_NAME,
  friendlyName = FRIENDLY_NAME,
  startBehavior = "acknowledge",
  stopBehavior = "acknowledge",
  daemonStartBehavior = "acknowledge",
} = {}) {
  const calls = [];
  let daemon = daemonRunning;
  let statusIndex = 0;
  let startCalls = 0;
  let stopCalls = 0;
  let daemonStartCalls = 0;

  const currentStatus = () => statuses[Math.min(statusIndex++, statuses.length - 1)];
  const availableInstance = () => ({
    InstanceName: instanceName,
    FriendlyName: friendlyName,
    InstanceID: INSTANCE_ID,
    Running: daemon,
    AppState: controllerState,
  });

  const fetchImpl = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    assert.equal(url.origin, AMP_CONTROLLER_ORIGIN);
    assert.equal(init.redirect, "manual");

    const remoteBase = `/API/ADSModule/Servers/${INSTANCE_ID}/API`;
    switch (url.pathname) {
      case "/API/Core/Login":
        return jsonResponse({ success: true, sessionID: "controller-session" });
      case "/API/Core/Logout":
        return jsonResponse({ Status: true });
      case "/API/ADSModule/GetInstances":
        return jsonResponse([{ AvailableInstances: [availableInstance()] }]);
      case "/API/ADSModule/StartInstance":
        daemonStartCalls += 1;
        daemon = true;
        if (daemonStartBehavior === "throw") {
          throw new Error("simulated uncertain daemon mutation");
        }
        return jsonResponse(daemonStartBehavior === "empty" ? undefined : { Status: true });
      case "/API/ADSModule/ManageInstance":
        return jsonResponse({ Status: true, Result: "managed-token" });
      case `${remoteBase}/Core/Login`:
        return jsonResponse({ success: true, sessionID: "managed-session" });
      case `${remoteBase}/Core/Logout`:
        return jsonResponse({ Status: true });
      case `${remoteBase}/Core/GetStatus`:
        return jsonResponse(currentStatus());
      case `${remoteBase}/Core/Start`:
        startCalls += 1;
        if (startBehavior === "throw") {
          throw new Error("simulated uncertain start mutation");
        }
        return jsonResponse(startBehavior === "empty" ? undefined : { Status: true });
      case `${remoteBase}/Core/Stop`:
        stopCalls += 1;
        if (stopBehavior === "throw") {
          throw new Error("simulated uncertain stop mutation");
        }
        return jsonResponse(stopBehavior === "empty" ? undefined : { Status: true });
      default:
        throw new Error(`Unexpected fake AMP request: ${url.pathname}`);
    }
  };

  return {
    fetchImpl,
    calls,
    counts: {
      get start() { return startCalls; },
      get stop() { return stopCalls; },
      get daemonStart() { return daemonStartCalls; },
    },
  };
}

function createClient(fixture, overrides = {}) {
  const clock = overrides.clock ?? createClock();
  return new AmpClient({
    controllerOrigin: AMP_CONTROLLER_ORIGIN,
    credentialProvider: {
      getAmpCredentials: async () => ({ username: "amp-user", password: "amp-password" }),
    },
    allowedInstanceNames: [INSTANCE_NAME],
    fetchImpl: fixture.fetchImpl,
    timeoutMs: overrides.timeoutMs ?? 100,
    pollIntervalMs: overrides.pollIntervalMs ?? 1,
    now: clock.now,
    sleep: clock.sleep,
  });
}

test("strict status parsing never coerces null or string values into safe values", () => {
  const instance = {
    InstanceName: INSTANCE_NAME,
    FriendlyName: FRIENDLY_NAME,
    InstanceID: INSTANCE_ID,
    Running: true,
    AppState: 20,
  };

  assert.throws(
    () => parseManagedStatus({ ...managedStatus(), State: null }, instance),
    (error) => error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID",
  );
  assert.throws(
    () => parseManagedStatus(managedStatus({ activeUsers: "0" }), instance),
    (error) => error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID",
  );
  assert.throws(
    () => parseManagedStatus(managedStatus({ gamePortListening: "false" }), instance),
    (error) => error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID",
  );
  assert.throws(
    () => parseManagedStatus(managedStatus(), { ...instance, Running: "false" }),
    (error) => error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID",
  );
});

test("controller configuration requires a bare HTTPS origin", () => {
  for (const controllerOrigin of [
    undefined, "http://amp.example.test", "https://user:pass@amp.example.test",
    "https://amp.example.test/API", "https://amp.example.test?token=test",
  ]) {
    assert.throws(() => new AmpClient({ controllerOrigin }), /HTTPS origin/);
  }
});

test("redirects are rejected without following them", async () => {
  const calls = [];
  const client = new AmpClient({
    controllerOrigin: AMP_CONTROLLER_ORIGIN,
    credentialProvider: async () => ({ username: "amp-user", password: "amp-password" }),
    allowedInstanceNames: [INSTANCE_NAME],
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response("", {
        status: 302,
        headers: { Location: "https://evil.example/steal" },
      });
    },
    timeoutMs: 100,
  });

  await assert.rejects(
    () => client.getStatus({ instanceName: INSTANCE_NAME }),
    (error) => error instanceof AmpClientError && error.code === "REDIRECT_REJECTED",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(new URL(calls[0].url).origin, AMP_CONTROLLER_ORIGIN);
});

test("daemon-down status is explicit, partial, and non-authoritative", async () => {
  const fixture = createAmpFixture({ daemonRunning: false, controllerState: 0 });
  const status = await createClient(fixture).getStatus({ instanceName: INSTANCE_NAME });

  assert.equal(status.authoritative, false);
  assert.equal(status.source, "ads_controller");
  assert.equal(status.daemonRunning, false);
  assert.equal(status.stateCode, 0);
  assert.equal(status.activeUsersKnown, false);
  assert.equal(status.gamePortKnown, false);
  assert.equal(fixture.calls.some(({ url }) => url.pathname.includes("ManageInstance")), false);
});

test("instance lookup uses exact InstanceName and never FriendlyName", async () => {
  const fixture = createAmpFixture({ instanceName: "ActualInstance", friendlyName: INSTANCE_NAME });
  const client = new AmpClient({
    controllerOrigin: AMP_CONTROLLER_ORIGIN,
    credentialProvider: async () => ({ username: "amp-user", password: "amp-password" }),
    allowedInstanceNames: [INSTANCE_NAME],
    fetchImpl: fixture.fetchImpl,
    timeoutMs: 100,
  });

  await assert.rejects(
    () => client.getStatus({ instanceName: INSTANCE_NAME }),
    (error) => error instanceof AmpClientError && error.code === "INSTANCE_NOT_FOUND",
  );
});

test("managed status logs into and out of both controller and managed sessions", async () => {
  const fixture = createAmpFixture();
  const status = await createClient(fixture).getStatus({ instanceName: INSTANCE_NAME });

  assert.equal(status.authoritative, true);
  assert.equal(status.stateCode, 20);
  assert.equal(status.activeUsers, 0);
  assert.equal(isStartVerified(status), true);
  const paths = fixture.calls.map(({ url }) => url.pathname);
  assert.ok(paths.includes("/API/Core/Logout"));
  assert.ok(paths.includes(`/API/ADSModule/Servers/${INSTANCE_ID}/API/Core/Logout`));
});

test("listInstances returns only configured instances as non-authoritative controller observations", async () => {
  const fixture = createAmpFixture();
  const instances = await createClient(fixture).listInstances();

  assert.equal(instances.length, 1);
  assert.equal(instances[0].instanceName, INSTANCE_NAME);
  assert.equal(instances[0].authoritative, false);
  assert.equal(instances[0].source, "ads_controller");
});

test("stop preflight blocks when active-user data is unknown", async () => {
  const fixture = createAmpFixture({
    statuses: [managedStatus({ includeActiveUsers: false })],
  });
  const preflight = await createClient(fixture).preflight({
    instanceName: INSTANCE_NAME,
    action: "stop",
  });

  assert.equal(preflight.allowed, false);
  assert.equal(preflight.blockers[0].code, "ACTIVE_USERS_UNKNOWN");
  assert.equal(fixture.counts.stop, 0);
});

test("daemon-down stop preflight allows only a wake-for-authoritative-status step", async () => {
  const fixture = createAmpFixture({ daemonRunning: false, controllerState: 0 });
  const preflight = await createClient(fixture).preflight({
    instanceName: INSTANCE_NAME,
    action: "stop",
  });

  assert.equal(preflight.allowed, true);
  assert.equal(preflight.mode, "wake_daemon_for_status");
  assert.equal(preflight.observation.authoritative, false);
  assert.equal(preflight.warnings[0].code, "AUTHORITATIVE_CHECKS_PENDING");
  assert.equal(fixture.counts.daemonStart, 0);
  assert.equal(fixture.counts.stop, 0);
});

test("start wakes the child daemon, then starts and verifies the hosted application", async () => {
  const fixture = createAmpFixture({
    daemonRunning: false,
    controllerState: 0,
    statuses: [
      managedStatus({ state: 0, gamePortListening: false }),
      managedStatus({ state: 10, gamePortListening: false }),
      managedStatus({ state: 20, gamePortListening: true }),
    ],
  });
  const result = await createClient(fixture).startInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(result.after.stateCode, 20);
  assert.equal(result.after.gamePortListening, true);
  assert.equal(fixture.counts.daemonStart, 1);
  assert.equal(fixture.counts.start, 1);
});

test("Ready is not successful until the exact Game Port is listening", async () => {
  const fixture = createAmpFixture({
    statuses: [
      managedStatus({ state: 20, gamePortListening: false }),
      managedStatus({ state: 20, gamePortListening: true }),
    ],
  });
  const result = await createClient(fixture).startInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(fixture.counts.start, 0);
});

test("an ambiguous Start is reconciled by status and never resent", async () => {
  const fixture = createAmpFixture({
    startBehavior: "throw",
    statuses: [
      managedStatus({ state: 0, gamePortListening: false }),
      managedStatus({ state: 10, gamePortListening: false }),
      managedStatus({ state: 20, gamePortListening: true }),
    ],
  });
  const result = await createClient(fixture).startInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(result.mutationDelivery, "ambiguous");
  assert.equal(fixture.counts.start, 1);
});

test("dangerous or unknown states block Start without mutation", async () => {
  for (const state of [75, 100, 999, 12345]) {
    const fixture = createAmpFixture({ statuses: [managedStatus({ state })] });
    const result = await createClient(fixture).startInstance({ instanceName: INSTANCE_NAME });
    assert.equal(result.outcome, "blocked");
    assert.equal(result.blockers[0].code, "STATE_NOT_ALLOWED");
    assert.equal(fixture.counts.start, 0);
  }
});

test("ordinary Stop blocks unknown and positive active-user counts without mutation", async () => {
  for (const status of [
    managedStatus({ includeActiveUsers: false }),
    managedStatus({ activeUsers: 2 }),
  ]) {
    const fixture = createAmpFixture({ statuses: [status] });
    const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });
    assert.equal(result.outcome, "blocked");
    assert.ok(["ACTIVE_USERS_UNKNOWN", "ACTIVE_USERS_PRESENT"].includes(result.blockers[0].code));
    assert.equal(fixture.counts.stop, 0);
  }
});

test("ordinary Stop sends one graceful command only for authoritative Ready with zero users", async () => {
  const fixture = createAmpFixture({
    statuses: [
      managedStatus({ state: 20, activeUsers: 0, gamePortListening: true }),
      managedStatus({ state: 40, activeUsers: 0, gamePortListening: true }),
      managedStatus({ state: 0, activeUsers: 0, gamePortListening: false }),
    ],
  });
  const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(fixture.counts.stop, 1);
});

test("dangerous or unknown states block Stop without mutation", async () => {
  for (const state of [10, 30, 50, 75, 100, 999, 12345]) {
    const fixture = createAmpFixture({ statuses: [managedStatus({ state, activeUsers: 0 })] });
    const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });
    assert.equal(result.outcome, "blocked");
    assert.equal(result.blockers[0].code, "STATE_NOT_ALLOWED");
    assert.equal(fixture.counts.stop, 0);
  }
});

test("an ambiguous Stop is reconciled by status and never resent", async () => {
  const fixture = createAmpFixture({
    stopBehavior: "throw",
    statuses: [
      managedStatus({ state: 20, activeUsers: 0, gamePortListening: true }),
      managedStatus({ state: 40, activeUsers: 0, gamePortListening: true }),
      managedStatus({ state: 0, activeUsers: 0, gamePortListening: false }),
    ],
  });
  const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(result.mutationDelivery, "ambiguous");
  assert.equal(fixture.counts.stop, 1);
});

test("active-user Stop requires a positive exact fresh count", async () => {
  const invalidFixture = createAmpFixture();
  const invalidClient = createClient(invalidFixture);
  await assert.rejects(
    () => invalidClient.stopInstanceWithActiveUsers({
      instanceName: INSTANCE_NAME,
      expectedActiveUsers: 0,
    }),
    (error) => error instanceof AmpClientError && error.code === "INVALID_ACTIVE_USER_CONFIRMATION",
  );
  assert.equal(invalidFixture.calls.length, 0);

  const changedFixture = createAmpFixture({ statuses: [managedStatus({ activeUsers: 3 })] });
  const changed = await createClient(changedFixture).stopInstanceWithActiveUsers({
    instanceName: INSTANCE_NAME,
    expectedActiveUsers: 2,
  });
  assert.equal(changed.outcome, "blocked");
  assert.equal(changed.blockers[0].code, "ACTIVE_USERS_CHANGED");
  assert.equal(changedFixture.counts.stop, 0);
});

test("confirmed active-user Stop sends one graceful command and verifies Stopped", async () => {
  const fixture = createAmpFixture({
    statuses: [
      managedStatus({ state: 20, activeUsers: 2, gamePortListening: true }),
      managedStatus({ state: 40, activeUsers: 2, gamePortListening: true }),
      managedStatus({ state: 0, activeUsers: 0, gamePortListening: false }),
    ],
  });
  const result = await createClient(fixture).stopInstanceWithActiveUsers({
    instanceName: INSTANCE_NAME,
    expectedActiveUsers: 2,
  });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(isStopVerified(result.after), true);
  assert.equal(fixture.counts.stop, 1);
});

test("Stop wakes an offline daemon once to obtain authoritative status", async () => {
  const fixture = createAmpFixture({
    daemonRunning: false,
    controllerState: 0,
    statuses: [managedStatus({ state: 0, gamePortListening: false })],
  });
  const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });

  assert.equal(fixture.counts.daemonStart, 1);
  assert.equal(fixture.counts.stop, 0);
  assert.equal(result.outcome, "no_change");
  assert.equal(result.after.authoritative, true);
  assert.equal(result.verified, true);
});

test("Stopping is observed to completion without sending another Stop", async () => {
  const fixture = createAmpFixture({
    statuses: [
      managedStatus({ state: 40, includeActiveUsers: false, gamePortListening: true }),
      managedStatus({ state: 0, includeActiveUsers: false, gamePortListening: false }),
    ],
  });
  const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "succeeded");
  assert.equal(result.verified, true);
  assert.equal(fixture.counts.stop, 0);
});

test("Stopped without confirmed port closure remains indeterminate", async () => {
  const fixture = createAmpFixture({
    statuses: [managedStatus({ state: 0, includeGamePort: false })],
  });
  const result = await createClient(fixture).stopInstance({ instanceName: INSTANCE_NAME });

  assert.equal(result.outcome, "indeterminate");
  assert.equal(result.verified, false);
  assert.equal(result.blockers[0].code, "GAME_PORT_UNKNOWN");
  assert.equal(fixture.counts.stop, 0);
});

test("one absolute deadline bounds all polling and returns status-only guidance", async () => {
  const clock = createClock();
  const fixture = createAmpFixture({
    statuses: [managedStatus({ state: 10, gamePortListening: false })],
  });
  const client = createClient(fixture, {
    clock,
    timeoutMs: 3,
    pollIntervalMs: 1,
  });
  const result = await client.startInstance({ instanceName: INSTANCE_NAME, timeoutMs: 3 });

  assert.equal(result.outcome, "in_progress");
  assert.equal(result.retryGuidance, "status_only");
  assert.equal(fixture.counts.start, 0);
  const statusCalls = fixture.calls.filter(({ url }) => url.pathname.endsWith("/Core/GetStatus"));
  assert.ok(statusCalls.length <= 3);
});
