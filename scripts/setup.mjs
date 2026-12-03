import { spawnSync } from "node:child_process";
import { controllerKey, normalizeControllerOrigin } from "../server/config.mjs";
import { CREDENTIAL_HELPER, WINDOWS_POWERSHELL } from "../server/windows-credentials.mjs";

try {
  if (process.platform !== "win32" || !process.stdin.isTTY || process.argv.length !== 3) {
    throw new Error("In an interactive Windows terminal, run npm run setup -- https://your-amp-host.example");
  }
  const controllerOrigin = normalizeControllerOrigin(process.argv[2]);
  const key = controllerKey(controllerOrigin);
  console.log(`AMP controller: ${controllerOrigin}\nCredential Manager entry: AMP-Control/${key}`);
  const result = spawnSync(WINDOWS_POWERSHELL, [
    "-NoLogo", "-NoProfile", "-File", CREDENTIAL_HELPER,
    "-Operation", "setup", "-ControllerKey", key,
  ], { stdio: "inherit" });
  if (result.error || result.status !== 0) {
    throw new Error("Credential setup failed. See the README for existing entries and PowerShell execution policy.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
