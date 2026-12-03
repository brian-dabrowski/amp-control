import { createHash } from "node:crypto";
import path from "node:path";

export function normalizeControllerOrigin(value) {
  const url = typeof value === "string" && /^https:\/\/[^/\\?#\s]+\/?$/i.test(value) && URL.canParse(value)
    ? new URL(value)
    : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || value.includes("@")) {
    throw new Error("Set AMP_CONTROLLER_ORIGIN to the controller's HTTPS origin, without a path or credentials.");
  }
  return url.origin;
}

export function controllerKey(origin) {
  return createHash("sha256").update(normalizeControllerOrigin(origin)).digest("hex");
}

export function loadAmpConfig(env = process.env) {
  const controllerOrigin = normalizeControllerOrigin(env.AMP_CONTROLLER_ORIGIN);
  const allowedInstanceNames = (env.AMP_INSTANCE_NAMES ?? "").split(",").map((name) => name.trim());
  if (allowedInstanceNames.some((name) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) ||
      new Set(allowedInstanceNames).size !== allowedInstanceNames.length) {
    throw new Error("Set AMP_INSTANCE_NAMES to comma-separated, unique AMP InstanceNames (letters, digits, dot, underscore or hyphen).");
  }
  if (!env.LOCALAPPDATA || !path.isAbsolute(env.LOCALAPPDATA)) {
    throw new Error("LOCALAPPDATA must be available to store AMP operation records.");
  }
  return {
    controllerOrigin,
    allowedInstanceNames: Object.freeze(allowedInstanceNames),
    stateDirectory: path.join(env.LOCALAPPDATA, "AMP-Control", controllerKey(controllerOrigin)),
  };
}
