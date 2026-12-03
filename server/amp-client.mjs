import { normalizeControllerOrigin } from "./config.mjs";

export const AMP_STATES = Object.freeze({
  [-1]: "Undefined",
  0: "Stopped",
  5: "PreStart",
  7: "Configuring",
  10: "Starting",
  20: "Ready",
  30: "Restarting",
  40: "Stopping",
  45: "PreparingForSleep",
  50: "Sleeping",
  60: "Waiting",
  70: "Installing",
  75: "Updating",
  80: "AwaitingUserInput",
  100: "Failed",
  200: "Suspended",
  250: "Maintenance",
  999: "Indeterminate",
});

const MAX_TIMEOUT_MS = 55_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_REQUEST_MS = 15_000;
const GAME_PORT_NAME = "Game Port";
const START_MUTATION_STATES = new Set([0, 50]);
const START_OBSERVE_STATES = new Set([10, 20, 30]);
const START_SETTLING_STATES = new Set([0, 10, 20, 30, 50]);
const STOP_SETTLING_STATES = new Set([0, 20, 40]);

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

export class AmpClientError extends Error {
  constructor(code, message, { cause, retryGuidance = "none" } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AmpClientError";
    this.code = code;
    this.retryGuidance = retryGuidance;
  }
}

function failSchema(message) {
  throw new AmpClientError("RESPONSE_SCHEMA_INVALID", message, {
    retryGuidance: "status_only",
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value, description) {
  if (!isRecord(value)) {
    failSchema(`${description} must be a JSON object.`);
  }
  return value;
}

function requireString(record, key, description, { allowEmpty = false } = {}) {
  if (!hasOwn(record, key) || typeof record[key] !== "string") {
    failSchema(`${description}.${key} must be a string.`);
  }
  if (!allowEmpty && record[key].length === 0) {
    failSchema(`${description}.${key} must not be empty.`);
  }
  return record[key];
}

function optionalString(record, key, description) {
  if (!hasOwn(record, key) || record[key] === null) {
    return null;
  }
  if (typeof record[key] !== "string") {
    failSchema(`${description}.${key} must be a string or null.`);
  }
  return record[key];
}

function requireBoolean(record, key, description) {
  if (!hasOwn(record, key) || typeof record[key] !== "boolean") {
    failSchema(`${description}.${key} must be a boolean.`);
  }
  return record[key];
}

function requireInteger(record, key, description) {
  if (!hasOwn(record, key) || !Number.isSafeInteger(record[key])) {
    failSchema(`${description}.${key} must be an integer.`);
  }
  return record[key];
}

function blocker(code, message) {
  return { code, message };
}

export function stateNameFor(stateCode) {
  if (!Number.isSafeInteger(stateCode)) {
    return "Unknown";
  }
  return AMP_STATES[stateCode] ?? `Unknown (${stateCode})`;
}

function parseActiveUsers(metrics) {
  if (metrics === undefined || metrics === null) {
    return { known: false, value: null };
  }
  requireRecord(metrics, "Core.GetStatus.Metrics");
  if (!hasOwn(metrics, "Active Users") || metrics["Active Users"] === null) {
    return { known: false, value: null };
  }

  const metric = requireRecord(metrics["Active Users"], "Core.GetStatus.Metrics.Active Users");
  if (!hasOwn(metric, "RawValue") || metric.RawValue === null) {
    return { known: false, value: null };
  }
  if (!Number.isSafeInteger(metric.RawValue) || metric.RawValue < 0) {
    failSchema("Core.GetStatus.Metrics.Active Users.RawValue must be a non-negative integer or null.");
  }
  return { known: true, value: metric.RawValue };
}

function parseGamePort(ports) {
  if (ports === undefined || ports === null) {
    return { known: false, port: null, listening: null };
  }
  if (!Array.isArray(ports)) {
    failSchema("Core.GetStatus.Ports must be an array or null.");
  }

  const matches = [];
  for (const [index, rawPort] of ports.entries()) {
    const port = requireRecord(rawPort, `Core.GetStatus.Ports[${index}]`);
    const name = requireString(port, "Name", `Core.GetStatus.Ports[${index}]`);
    if (name === GAME_PORT_NAME) {
      matches.push({ port, index });
    }
  }
  if (matches.length === 0) {
    return { known: false, port: null, listening: null };
  }
  if (matches.length !== 1) {
    failSchema(`Core.GetStatus.Ports must contain at most one exact '${GAME_PORT_NAME}' entry.`);
  }

  const { port, index } = matches[0];
  const number = requireInteger(port, "Port", `Core.GetStatus.Ports[${index}]`);
  if (number < 1 || number > 65_535) {
    failSchema(`Core.GetStatus.Ports[${index}].Port must be between 1 and 65535.`);
  }
  const listening = requireBoolean(port, "Listening", `Core.GetStatus.Ports[${index}]`);
  return { known: true, port: number, listening };
}

function parseControllerInstance(rawInstance, description = "ADS instance") {
  const instance = requireRecord(rawInstance, description);
  return {
    instanceName: requireString(instance, "InstanceName", description),
    friendlyName: optionalString(instance, "FriendlyName", description),
    instanceId: requireString(instance, "InstanceID", description),
    daemonRunning: requireBoolean(instance, "Running", description),
    stateCode: requireInteger(instance, "AppState", description),
  };
}

function controllerObservation(instance, observedAt) {
  return {
    instanceName: instance.instanceName,
    friendlyName: instance.friendlyName,
    authoritative: false,
    source: "ads_controller",
    daemonRunning: instance.daemonRunning,
    stateCode: instance.stateCode,
    stateName: stateNameFor(instance.stateCode),
    activeUsersKnown: false,
    activeUsers: null,
    gamePortKnown: false,
    gamePort: null,
    gamePortListening: null,
    observedAt,
  };
}

export function parseManagedStatus(rawStatus, instanceSummary, observedAt = new Date().toISOString()) {
  const status = requireRecord(rawStatus, "Core.GetStatus");
  const instance = isRecord(instanceSummary) && hasOwn(instanceSummary, "instanceName")
    ? instanceSummary
    : parseControllerInstance(instanceSummary);

  if (typeof instance.instanceName !== "string" || instance.instanceName.length === 0) {
    failSchema("The AMP instance summary must contain an exact non-empty InstanceName.");
  }
  if (instance.friendlyName !== null && instance.friendlyName !== undefined && typeof instance.friendlyName !== "string") {
    failSchema("The AMP instance FriendlyName must be a string or null.");
  }
  if (typeof instance.daemonRunning !== "boolean") {
    failSchema("The AMP instance Running value must be a boolean.");
  }

  const stateCode = requireInteger(status, "State", "Core.GetStatus");
  const activeUsers = parseActiveUsers(status.Metrics);
  const gamePort = parseGamePort(status.Ports);

  return {
    instanceName: instance.instanceName,
    friendlyName: instance.friendlyName ?? null,
    authoritative: true,
    source: "managed_core",
    daemonRunning: instance.daemonRunning,
    stateCode,
    stateName: stateNameFor(stateCode),
    activeUsersKnown: activeUsers.known,
    activeUsers: activeUsers.value,
    gamePortKnown: gamePort.known,
    gamePort: gamePort.port,
    gamePortListening: gamePort.listening,
    observedAt,
  };
}

export function isStartVerified(status) {
  return status?.authoritative === true
    && status.stateCode === 20
    && status.gamePortKnown === true
    && status.gamePortListening === true;
}

export function isStopVerified(status) {
  return status?.authoritative === true
    && status.stateCode === 0
    && status.gamePortKnown === true
    && status.gamePortListening === false;
}

export function evaluateStartStatus(status) {
  if (!isRecord(status)) {
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker("STATUS_UNKNOWN", "AMP status is unavailable.")],
    };
  }

  if (status.authoritative !== true) {
    if (status.daemonRunning === false && START_MUTATION_STATES.has(status.stateCode)) {
      return { allowed: true, mode: "wake_daemon", blockers: [] };
    }
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker(
        "STATUS_NOT_AUTHORITATIVE",
        "The child AMP daemon is unavailable and the cached application state is not safe for Start.",
      )],
    };
  }

  if (START_MUTATION_STATES.has(status.stateCode)) {
    return { allowed: true, mode: "mutate", blockers: [] };
  }
  if (START_OBSERVE_STATES.has(status.stateCode)) {
    return { allowed: true, mode: "observe", blockers: [] };
  }
  return {
    allowed: false,
    mode: "blocked",
    blockers: [blocker(
      "STATE_NOT_ALLOWED",
      `Refusing to start from AMP state ${status.stateName}.`,
    )],
  };
}

export function evaluateStopStatus(status, { expectedActiveUsers = 0 } = {}) {
  if (!isRecord(status) || status.authoritative !== true) {
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker(
        "STATUS_NOT_AUTHORITATIVE",
        "A fresh managed-instance status is required before Stop.",
      )],
    };
  }

  if (status.stateCode === 0) {
    return { allowed: true, mode: "already_stopped", blockers: [] };
  }
  if (status.stateCode === 40) {
    return { allowed: true, mode: "observe", blockers: [] };
  }
  if (status.stateCode !== 20) {
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker(
        "STATE_NOT_ALLOWED",
        `Refusing to stop from AMP state ${status.stateName}.`,
      )],
    };
  }
  if (status.activeUsersKnown !== true) {
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker(
        "ACTIVE_USERS_UNKNOWN",
        "The active-user count is unknown, so Stop is blocked.",
      )],
    };
  }
  if (status.activeUsers !== expectedActiveUsers) {
    return {
      allowed: false,
      mode: "blocked",
      blockers: [blocker(
        expectedActiveUsers === 0 ? "ACTIVE_USERS_PRESENT" : "ACTIVE_USERS_CHANGED",
        expectedActiveUsers === 0
          ? "Active users are present, so ordinary Stop is blocked."
          : "The active-user count changed after confirmation, so Stop is blocked.",
      )],
    };
  }
  return { allowed: true, mode: "mutate", blockers: [] };
}

function operationResult({
  action,
  outcome,
  mutationDelivery = "not_sent",
  before,
  after = before,
  blockers = [],
  warnings = [],
  retryGuidance = "none",
}) {
  const verified = action === "start" ? isStartVerified(after) : isStopVerified(after);
  return {
    action,
    outcome,
    mutationDelivery,
    before,
    after,
    verified,
    blockers,
    warnings,
    retryGuidance,
  };
}

function mergeMutationDelivery(current, next) {
  if (current === "ambiguous" || next === "ambiguous") {
    return "ambiguous";
  }
  if (current === "acknowledged" || next === "acknowledged") {
    return "acknowledged";
  }
  return "not_sent";
}

function normalizeTimeout(value, fallback) {
  const timeout = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new AmpClientError(
      "INVALID_TIMEOUT",
      `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return Math.min(timeout, fallback);
}

function assertExactInstanceName(instanceName) {
  if (typeof instanceName !== "string" || instanceName.length < 1 || instanceName.length > 128) {
    throw new AmpClientError("INVALID_INSTANCE", "An exact AMP InstanceName is required.");
  }
}

function normalizeAllowedInstanceNames(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AmpClientError(
      "INVALID_CONFIGURATION",
      "allowedInstanceNames must contain at least one exact AMP InstanceName.",
    );
  }
  const names = new Set();
  for (const name of value) {
    assertExactInstanceName(name);
    names.add(name);
  }
  return names;
}

function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class AmpClient {
  #allowedInstanceNames;
  #controllerOrigin;

  constructor(options = {}) {
    if (!isRecord(options)) {
      throw new AmpClientError("INVALID_CONFIGURATION", "AmpClient options must be an object.");
    }
    const {
      credentialProvider,
      controllerOrigin,
      allowedInstanceNames,
      fetchImpl = globalThis.fetch,
      timeoutMs = MAX_TIMEOUT_MS,
      pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
      now = () => Date.now(),
      sleep = defaultSleep,
    } = options;

    if (typeof fetchImpl !== "function" || typeof now !== "function" || typeof sleep !== "function") {
      throw new AmpClientError(
        "INVALID_CONFIGURATION",
        "fetchImpl, now, and sleep must be functions.",
      );
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new AmpClientError(
        "INVALID_CONFIGURATION",
        `The client timeout must be between 1 and ${MAX_TIMEOUT_MS} milliseconds.`,
      );
    }
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10_000) {
      throw new AmpClientError(
        "INVALID_CONFIGURATION",
        "pollIntervalMs must be between 1 and 10000 milliseconds.",
      );
    }

    this.credentialProvider = credentialProvider;
    this.#controllerOrigin = normalizeControllerOrigin(controllerOrigin);
    this.#allowedInstanceNames = normalizeAllowedInstanceNames(allowedInstanceNames);
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.now = now;
    this.sleep = sleep;
  }

  async listInstances({ timeoutMs } = {}) {
    const deadline = this.#createDeadline(timeoutMs);
    return this.#withController(deadline, async ({ controllerSession }) => {
      const instances = await this.#getControllerInstances(controllerSession, deadline);
      return instances
        .filter((instance) => this.#allowedInstanceNames.has(instance.instanceName))
        .map((instance) => controllerObservation(instance, this.#observedAt()));
    });
  }

  async getStatus({ instanceName, timeoutMs } = {}) {
    this.#assertAllowedInstance(instanceName);
    const deadline = this.#createDeadline(timeoutMs);
    return this.#withController(deadline, async (context) => {
      const instance = await this.#findExactInstance(context.controllerSession, instanceName, deadline);
      return this.#getStatusForInstance(context, instance, deadline);
    });
  }

  async preflight({ instanceName, action, timeoutMs } = {}) {
    this.#assertAllowedInstance(instanceName);
    if (action !== "start" && action !== "stop") {
      throw new AmpClientError("INVALID_ACTION", "Preflight action must be 'start' or 'stop'.");
    }

    const deadline = this.#createDeadline(timeoutMs);
    return this.#withController(deadline, async (context) => {
      const instance = await this.#findExactInstance(context.controllerSession, instanceName, deadline);
      const observation = await this.#getStatusForInstance(context, instance, deadline);
      if (action === "stop" && observation.authoritative === false && observation.daemonRunning === false) {
        return {
          action,
          allowed: true,
          mode: "wake_daemon_for_status",
          observation,
          blockers: [],
          warnings: [blocker(
            "AUTHORITATIVE_CHECKS_PENDING",
            "Stop must wake the child AMP daemon before application state and active users can be checked authoritatively.",
          )],
        };
      }
      const evaluation = action === "start"
        ? evaluateStartStatus(observation)
        : evaluateStopStatus(observation);
      return {
        action,
        allowed: evaluation.allowed,
        mode: evaluation.mode,
        observation,
        blockers: evaluation.blockers,
        warnings: [],
      };
    });
  }

  async startInstance({ instanceName, timeoutMs } = {}) {
    this.#assertAllowedInstance(instanceName);
    const deadline = this.#createDeadline(timeoutMs);

    return this.#withController(deadline, async (context) => {
      let instance = await this.#findExactInstance(context.controllerSession, instanceName, deadline);
      let before = controllerObservation(instance, this.#observedAt());
      let mutationDelivery = "not_sent";
      const warnings = [];

      if (!instance.daemonRunning) {
        const initialEvaluation = evaluateStartStatus(before);
        if (!initialEvaluation.allowed) {
          return operationResult({
            action: "start",
            outcome: "blocked",
            before,
            blockers: initialEvaluation.blockers,
          });
        }

        const daemonMutation = await this.#sendMutation({
          apiBasePath: "/API",
          module: "ADSModule",
          method: "StartInstance",
          sessionId: context.controllerSession,
          data: { InstanceName: instance.instanceName },
          deadline,
        });
        mutationDelivery = mergeMutationDelivery(mutationDelivery, daemonMutation.delivery);
        warnings.push(...daemonMutation.warnings);

        const daemonWait = await this.#waitForDaemon(
          context.controllerSession,
          instanceName,
          instance,
          deadline,
        );
        instance = daemonWait.instance;
        if (!instance.daemonRunning) {
          const after = controllerObservation(instance, this.#observedAt());
          return operationResult({
            action: "start",
            outcome: mutationDelivery === "ambiguous" ? "indeterminate" : "in_progress",
            mutationDelivery,
            before,
            after,
            warnings,
            retryGuidance: "status_only",
          });
        }
      }

      return this.#withManaged(context, instance, deadline, async ({ remoteApiPath, remoteSession }) => {
        let current = await this.#getManagedStatus(remoteApiPath, remoteSession, instance, deadline);
        if (before.authoritative === false && before.daemonRunning === true) {
          before = current;
        }

        const evaluation = evaluateStartStatus(current);
        if (!evaluation.allowed) {
          return operationResult({
            action: "start",
            outcome: "blocked",
            mutationDelivery,
            before,
            after: current,
            blockers: evaluation.blockers,
            warnings,
          });
        }

        if (isStartVerified(current)) {
          return operationResult({
            action: "start",
            outcome: mutationDelivery === "not_sent" ? "no_change" : "succeeded",
            mutationDelivery,
            before,
            after: current,
            warnings,
          });
        }

        if (evaluation.mode === "mutate") {
          const appMutation = await this.#sendMutation({
            apiBasePath: remoteApiPath,
            module: "Core",
            method: "Start",
            sessionId: remoteSession,
            deadline,
          });
          mutationDelivery = mergeMutationDelivery(mutationDelivery, appMutation.delivery);
          warnings.push(...appMutation.warnings);
        }

        const waited = await this.#waitForApplication({
          remoteApiPath,
          remoteSession,
          instance,
          current,
          deadline,
          verify: isStartVerified,
          settlingStates: START_SETTLING_STATES,
        });
        current = waited.observation;

        if (isStartVerified(current)) {
          return operationResult({
            action: "start",
            outcome: "succeeded",
            mutationDelivery,
            before,
            after: current,
            warnings,
          });
        }
        if (waited.blocker !== null) {
          return operationResult({
            action: "start",
            outcome: "failed",
            mutationDelivery,
            before,
            after: current,
            blockers: [waited.blocker],
            warnings,
            retryGuidance: "status_only",
          });
        }
        return operationResult({
          action: "start",
          outcome: mutationDelivery === "ambiguous" ? "indeterminate" : "in_progress",
          mutationDelivery,
          before,
          after: current,
          warnings,
          retryGuidance: "status_only",
        });
      });
    });
  }

  async stopInstance({ instanceName, timeoutMs } = {}) {
    return this.#stopInstance({ instanceName, expectedActiveUsers: 0, timeoutMs });
  }

  async stopInstanceWithActiveUsers({ instanceName, expectedActiveUsers, timeoutMs } = {}) {
    if (!Number.isSafeInteger(expectedActiveUsers) || expectedActiveUsers < 1) {
      throw new AmpClientError(
        "INVALID_ACTIVE_USER_CONFIRMATION",
        "expectedActiveUsers must be a positive integer from the confirmed fresh preflight.",
      );
    }
    return this.#stopInstance({ instanceName, expectedActiveUsers, timeoutMs });
  }

  async #stopInstance({ instanceName, expectedActiveUsers, timeoutMs }) {
    this.#assertAllowedInstance(instanceName);
    const deadline = this.#createDeadline(timeoutMs);

    return this.#withController(deadline, async (context) => {
      let instance = await this.#findExactInstance(context.controllerSession, instanceName, deadline);
      const initialControllerStatus = controllerObservation(instance, this.#observedAt());
      let mutationDelivery = "not_sent";
      const warnings = [];

      if (!instance.daemonRunning) {
        const daemonMutation = await this.#sendMutation({
          apiBasePath: "/API",
          module: "ADSModule",
          method: "StartInstance",
          sessionId: context.controllerSession,
          data: { InstanceName: instance.instanceName },
          deadline,
        });
        mutationDelivery = daemonMutation.delivery;
        warnings.push(...daemonMutation.warnings);

        const daemonWait = await this.#waitForDaemon(
          context.controllerSession,
          instanceName,
          instance,
          deadline,
        );
        instance = daemonWait.instance;
        if (!instance.daemonRunning) {
          return operationResult({
            action: "stop",
            outcome: mutationDelivery === "ambiguous" ? "indeterminate" : "in_progress",
            mutationDelivery,
            before: initialControllerStatus,
            after: controllerObservation(instance, this.#observedAt()),
            warnings,
            retryGuidance: "status_only",
          });
        }
      }

      return this.#withManaged(context, instance, deadline, async ({ remoteApiPath, remoteSession }) => {
        let current = await this.#getManagedStatus(remoteApiPath, remoteSession, instance, deadline);
        const before = current;
        const evaluation = evaluateStopStatus(current, { expectedActiveUsers });
        if (!evaluation.allowed) {
          return operationResult({
            action: "stop",
            outcome: "blocked",
            mutationDelivery,
            before,
            blockers: evaluation.blockers,
            warnings,
          });
        }

        if (evaluation.mode === "already_stopped") {
          const waited = await this.#waitForApplication({
            remoteApiPath,
            remoteSession,
            instance,
            current,
            deadline,
            verify: isStopVerified,
            settlingStates: STOP_SETTLING_STATES,
          });
          current = waited.observation;
          if (isStopVerified(current)) {
            return operationResult({
              action: "stop",
              outcome: "no_change",
              mutationDelivery,
              before,
              after: current,
              warnings,
            });
          }
          return operationResult({
            action: "stop",
            outcome: "indeterminate",
            mutationDelivery,
            before,
            after: current,
            blockers: [blocker(
              current.gamePortKnown ? "GAME_PORT_STILL_LISTENING" : "GAME_PORT_UNKNOWN",
              "AMP reports Stopped, but the game port is not confirmed closed.",
            )],
            warnings,
            retryGuidance: "status_only",
          });
        }

        if (evaluation.mode === "mutate") {
          const mutation = await this.#sendMutation({
            apiBasePath: remoteApiPath,
            module: "Core",
            method: "Stop",
            sessionId: remoteSession,
            deadline,
          });
          mutationDelivery = mergeMutationDelivery(mutationDelivery, mutation.delivery);
          warnings.push(...mutation.warnings);
        }

        const waited = await this.#waitForApplication({
          remoteApiPath,
          remoteSession,
          instance,
          current,
          deadline,
          verify: isStopVerified,
          settlingStates: STOP_SETTLING_STATES,
        });
        current = waited.observation;

        if (isStopVerified(current)) {
          return operationResult({
            action: "stop",
            outcome: "succeeded",
            mutationDelivery,
            before,
            after: current,
            warnings,
          });
        }
        if (waited.blocker !== null) {
          return operationResult({
            action: "stop",
            outcome: "failed",
            mutationDelivery,
            before,
            after: current,
            blockers: [waited.blocker],
            warnings,
            retryGuidance: "status_only",
          });
        }
        const portUnverified = current.stateCode === 0 && !isStopVerified(current);
        return operationResult({
          action: "stop",
          outcome: portUnverified || mutationDelivery === "ambiguous" ? "indeterminate" : "in_progress",
          mutationDelivery,
          before,
          after: current,
          blockers: portUnverified
            ? [blocker(
              current.gamePortKnown ? "GAME_PORT_STILL_LISTENING" : "GAME_PORT_UNKNOWN",
              "AMP reached Stopped, but the game port is not confirmed closed.",
            )]
            : [],
          warnings,
          retryGuidance: "status_only",
        });
      });
    });
  }

  #createDeadline(timeoutMs) {
    const timeout = normalizeTimeout(timeoutMs, this.timeoutMs);
    return this.now() + timeout;
  }

  #remaining(deadline) {
    return Math.max(0, deadline - this.now());
  }

  #assertTimeRemaining(deadline) {
    if (this.#remaining(deadline) <= 0) {
      throw new AmpClientError("DEADLINE_EXCEEDED", "The AMP operation deadline was exceeded.", {
        retryGuidance: "status_only",
      });
    }
  }

  #observedAt() {
    return new Date(this.now()).toISOString();
  }

  #assertAllowedInstance(instanceName) {
    assertExactInstanceName(instanceName);
    if (!this.#allowedInstanceNames.has(instanceName)) {
      throw new AmpClientError(
        "INSTANCE_NOT_ALLOWED",
        "The requested AMP InstanceName is not authorized by this local server.",
      );
    }
  }

  async #getCredentials(deadline) {
    this.#assertTimeRemaining(deadline);
    let promise;
    if (typeof this.credentialProvider === "function") {
      promise = this.credentialProvider();
    } else if (typeof this.credentialProvider?.getAmpCredentials === "function") {
      promise = this.credentialProvider.getAmpCredentials();
    } else {
      throw new AmpClientError(
        "CREDENTIAL_PROVIDER_UNAVAILABLE",
        "The local AMP credential provider is not configured.",
      );
    }

    const credentials = await this.#awaitWithinDeadline(promise, deadline);
    if (!isRecord(credentials)
      || typeof credentials.username !== "string"
      || credentials.username.length === 0
      || typeof credentials.password !== "string"
      || credentials.password.length === 0) {
      throw new AmpClientError(
        "CREDENTIALS_INVALID",
        "The local credential provider did not return valid AMP credentials.",
      );
    }
    return { username: credentials.username, password: credentials.password };
  }

  async #awaitWithinDeadline(promise, deadline) {
    const remaining = this.#remaining(deadline);
    if (remaining <= 0) {
      this.#assertTimeRemaining(deadline);
    }
    let timer;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new AmpClientError(
            "DEADLINE_EXCEEDED",
            "The AMP operation deadline was exceeded.",
            { retryGuidance: "status_only" },
          )), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #withController(deadline, callback) {
    const credentials = await this.#getCredentials(deadline);
    let controllerSession = null;
    try {
      controllerSession = await this.#login(
        "/API",
        { username: credentials.username, password: credentials.password, token: "" },
        deadline,
      );
      return await callback({ credentials, controllerSession });
    } finally {
      try {
        await this.#safeLogout("/API", controllerSession, deadline);
      } finally {
        credentials.username = null;
        credentials.password = null;
      }
    }
  }

  async #withManaged(context, instance, deadline, callback) {
    const managed = await this.#api(
      "/API",
      "ADSModule",
      "ManageInstance",
      context.controllerSession,
      { InstanceId: instance.instanceId },
      deadline,
    );
    const result = requireRecord(managed, "ADSModule.ManageInstance");
    if (requireBoolean(result, "Status", "ADSModule.ManageInstance") !== true) {
      throw new AmpClientError(
        "MANAGED_TOKEN_FAILED",
        "AMP refused to create a managed-instance session.",
      );
    }
    const token = requireString(result, "Result", "ADSModule.ManageInstance");
    const remoteApiPath = `/API/ADSModule/Servers/${encodeURIComponent(instance.instanceId)}/API`;
    const remoteSession = await this.#login(
      remoteApiPath,
      { username: context.credentials.username, password: "", token },
      deadline,
    );
    try {
      return await callback({ remoteApiPath, remoteSession });
    } finally {
      await this.#safeLogout(remoteApiPath, remoteSession, deadline);
    }
  }

  async #login(apiBasePath, credentials, deadline) {
    const raw = await this.#postJson(
      `${apiBasePath}/Core/Login`,
      {
        username: credentials.username,
        password: credentials.password,
        token: credentials.token,
        rememberMe: false,
      },
      deadline,
    );
    const response = requireRecord(raw, "Core.Login");
    if (requireBoolean(response, "success", "Core.Login") !== true) {
      throw new AmpClientError("AUTH_FAILED", "AMP authentication failed.");
    }
    return requireString(response, "sessionID", "Core.Login");
  }

  async #safeLogout(apiBasePath, sessionId, deadline) {
    if (typeof sessionId !== "string" || sessionId.length === 0 || this.#remaining(deadline) <= 0) {
      return;
    }
    try {
      await this.#api(apiBasePath, "Core", "Logout", sessionId, {}, deadline, { allowEmpty: true });
    } catch {
      // Logout is best effort and must not hide the primary operation result.
    }
  }

  async #api(
    apiBasePath,
    module,
    method,
    sessionId,
    data,
    deadline,
    { allowEmpty = false, mutation = false } = {},
  ) {
    return this.#postJson(
      `${apiBasePath}/${module}/${method}`,
      { ...data, SESSIONID: sessionId },
      deadline,
      {
        allowEmpty,
        mutation,
        headers: { Authorization: `Bearer ${sessionId}` },
      },
    );
  }

  async #postJson(
    path,
    body,
    deadline,
    { allowEmpty = false, mutation = false, headers = {} } = {},
  ) {
    this.#assertTimeRemaining(deadline);
    const url = new URL(path, this.#controllerOrigin);
    if (url.origin !== this.#controllerOrigin || url.protocol !== "https:") {
      throw new AmpClientError(
        "CONTROLLER_ORIGIN_VIOLATION",
        "Refusing to send AMP credentials outside the configured HTTPS controller origin.",
      );
    }

    const remaining = this.#remaining(deadline);
    const reserve = mutation ? Math.min(2_000, Math.floor(remaining / 2)) : 0;
    const requestTimeout = Math.max(1, Math.min(MAX_REQUEST_MS, remaining - reserve));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeout);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      const timedOut = controller.signal.aborted || this.#remaining(deadline) <= 0;
      throw new AmpClientError(
        timedOut ? "DEADLINE_EXCEEDED" : "REQUEST_FAILED",
        timedOut
          ? "The AMP request did not complete before the operation deadline."
          : "The AMP request failed before a trustworthy response was received.",
        { cause: error, retryGuidance: "status_only" },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response || !Number.isInteger(response.status) || typeof response.text !== "function") {
      throw new AmpClientError("RESPONSE_INVALID", "AMP returned an invalid HTTP response.");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new AmpClientError(
        "REDIRECT_REJECTED",
        "AMP returned a redirect; credentials were not forwarded.",
      );
    }
    if (!response.ok) {
      throw new AmpClientError(
        "HTTP_ERROR",
        `AMP returned HTTP ${response.status}.`,
        { retryGuidance: "status_only" },
      );
    }

    let text;
    try {
      text = await this.#awaitWithinDeadline(response.text(), deadline);
    } catch (error) {
      if (error instanceof AmpClientError) {
        throw error;
      }
      throw new AmpClientError(
        "RESPONSE_INVALID",
        "AMP response content could not be read safely.",
        { cause: error, retryGuidance: "status_only" },
      );
    }
    if (text.length === 0) {
      if (allowEmpty) {
        return null;
      }
      throw new AmpClientError("RESPONSE_SCHEMA_INVALID", "AMP returned an empty JSON response.");
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new AmpClientError("RESPONSE_SCHEMA_INVALID", "AMP returned malformed JSON.", {
        cause: error,
      });
    }
  }

  async #getControllerInstances(controllerSession, deadline) {
    const raw = await this.#api(
      "/API",
      "ADSModule",
      "GetInstances",
      controllerSession,
      { ForceIncludeSelf: false },
      deadline,
    );
    if (!Array.isArray(raw)) {
      failSchema("ADSModule.GetInstances must return an array.");
    }

    const instances = [];
    for (const [targetIndex, rawTarget] of raw.entries()) {
      const target = requireRecord(rawTarget, `ADSModule.GetInstances[${targetIndex}]`);
      if (!hasOwn(target, "AvailableInstances") || !Array.isArray(target.AvailableInstances)) {
        failSchema(`ADSModule.GetInstances[${targetIndex}].AvailableInstances must be an array.`);
      }
      for (const [instanceIndex, rawInstance] of target.AvailableInstances.entries()) {
        instances.push(parseControllerInstance(
          rawInstance,
          `ADSModule.GetInstances[${targetIndex}].AvailableInstances[${instanceIndex}]`,
        ));
      }
    }
    return instances;
  }

  async #findExactInstance(controllerSession, instanceName, deadline) {
    const instances = await this.#getControllerInstances(controllerSession, deadline);
    const matches = instances.filter((instance) => instance.instanceName === instanceName);
    if (matches.length === 0) {
      throw new AmpClientError(
        "INSTANCE_NOT_FOUND",
        "The exact authorized AMP InstanceName was not found.",
      );
    }
    if (matches.length !== 1) {
      throw new AmpClientError(
        "INSTANCE_AMBIGUOUS",
        "More than one AMP instance has the configured exact InstanceName.",
      );
    }
    return matches[0];
  }

  async #getStatusForInstance(context, instance, deadline) {
    if (!instance.daemonRunning) {
      return controllerObservation(instance, this.#observedAt());
    }
    return this.#withManaged(context, instance, deadline, ({ remoteApiPath, remoteSession }) => (
      this.#getManagedStatus(remoteApiPath, remoteSession, instance, deadline)
    ));
  }

  async #getManagedStatus(remoteApiPath, remoteSession, instance, deadline) {
    const raw = await this.#api(
      remoteApiPath,
      "Core",
      "GetStatus",
      remoteSession,
      {},
      deadline,
    );
    return parseManagedStatus(raw, instance, this.#observedAt());
  }

  async #sendMutation({ apiBasePath, module, method, sessionId, data = {}, deadline }) {
    if (this.#remaining(deadline) <= 0) {
      return { delivery: "not_sent", warnings: ["DEADLINE_EXCEEDED"] };
    }
    try {
      const raw = await this.#api(
        apiBasePath,
        module,
        method,
        sessionId,
        data,
        deadline,
        { allowEmpty: true, mutation: true },
      );
      if (isRecord(raw) && hasOwn(raw, "Status") && typeof raw.Status === "boolean") {
        return raw.Status
          ? { delivery: "acknowledged", warnings: [] }
          : { delivery: "ambiguous", warnings: ["MUTATION_REJECTED_OR_UNCERTAIN"] };
      }
      return { delivery: "ambiguous", warnings: ["MUTATION_RESPONSE_UNVERIFIED"] };
    } catch {
      return { delivery: "ambiguous", warnings: ["MUTATION_DELIVERY_UNCERTAIN"] };
    }
  }

  async #waitForDaemon(controllerSession, instanceName, initialInstance, deadline) {
    let instance = initialInstance;
    while (this.#remaining(deadline) > 0) {
      try {
        instance = await this.#findExactInstance(controllerSession, instanceName, deadline);
        if (instance.daemonRunning) {
          return { instance };
        }
      } catch (error) {
        if (error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID") {
          throw error;
        }
      }
      if (!(await this.#sleepForPoll(deadline))) {
        break;
      }
    }
    return { instance };
  }

  async #waitForApplication({
    remoteApiPath,
    remoteSession,
    instance,
    current,
    deadline,
    verify,
    settlingStates,
  }) {
    let observation = current;
    while (true) {
      if (verify(observation)) {
        return { observation, blocker: null };
      }
      if (observation.authoritative !== true || !settlingStates.has(observation.stateCode)) {
        return {
          observation,
          blocker: blocker(
            "UNEXPECTED_STATE",
            `AMP entered unexpected state ${observation.stateName}.`,
          ),
        };
      }
      if (!(await this.#sleepForPoll(deadline))) {
        return { observation, blocker: null };
      }
      try {
        observation = await this.#getManagedStatus(
          remoteApiPath,
          remoteSession,
          instance,
          deadline,
        );
      } catch (error) {
        if (error instanceof AmpClientError && error.code === "RESPONSE_SCHEMA_INVALID") {
          return {
            observation,
            blocker: blocker("STATUS_SCHEMA_INVALID", "AMP status became malformed during verification."),
          };
        }
        if (this.#remaining(deadline) <= 0) {
          return { observation, blocker: null };
        }
      }
    }
  }

  async #sleepForPoll(deadline) {
    const remaining = this.#remaining(deadline);
    if (remaining <= 0) {
      return false;
    }
    const delay = Math.min(this.pollIntervalMs, remaining);
    await this.sleep(delay);
    return this.#remaining(deadline) > 0;
  }
}
