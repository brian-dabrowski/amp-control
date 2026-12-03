import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { controllerKey } from "./config.mjs";

export const WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
export const CREDENTIAL_HELPER = fileURLToPath(new URL("../scripts/Windows-Credential.ps1", import.meta.url));
const MESSAGES = Object.freeze({
  WINDOWS_CREDENTIAL_MISSING: "The local AMP credential is missing from Windows Credential Manager. Run npm run setup in a local terminal.",
  WINDOWS_CREDENTIAL_INVALID: "The local AMP credential has an unsupported or invalid format.",
  WINDOWS_CREDENTIAL_CONFLICT: "A different local AMP credential already exists. It was not replaced.",
  WINDOWS_CREDENTIAL_READ_FAILED: "Windows Credential Manager could not read the local AMP credential for this Windows user.",
  WINDOWS_CREDENTIAL_WRITE_FAILED: "Windows Credential Manager could not store and verify the local AMP credential.",
  WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE: "The local Windows credential helper is unavailable.",
});
export class WindowsCredentialError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(MESSAGES, code) ? code : "WINDOWS_CREDENTIAL_READ_FAILED";
    super(MESSAGES[safe]); this.name = "WindowsCredentialError"; this.code = safe;
  }
}

export function createWindowsCredentialRunner({controllerOrigin, execFileImpl=execFile, platform=process.platform}={}) {
  return async (operation="read", input, testTarget) => {
    if (platform !== "win32") throw new WindowsCredentialError("WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE");
    if (!["read","test-write","test-read","test-delete"].includes(operation))
      throw new WindowsCredentialError("WINDOWS_CREDENTIAL_INVALID");
    const args = ["-NoLogo","-NoProfile","-NonInteractive","-File",CREDENTIAL_HELPER,"-Operation",operation];
    if (operation === "read") args.push("-ControllerKey", controllerKey(controllerOrigin));
    else args.push("-TestTarget", testTarget);
    return await new Promise((resolve,reject) => {
      try {
        const child = execFileImpl(WINDOWS_POWERSHELL,args,{
          encoding:"utf8",windowsHide:true,shell:false,timeout:10000,maxBuffer:32768,
        },(error,stdout) => {
          let result;
          try { result = JSON.parse(stdout); } catch { /* Never forward process output. */ }
          if (result?.error && Object.hasOwn(MESSAGES,result.error)) return reject(new WindowsCredentialError(result.error));
          if (error) return reject(new WindowsCredentialError(error.code === "ENOENT"
            ? "WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE" : "WINDOWS_CREDENTIAL_READ_FAILED"));
          if (!result || typeof result !== "object" || Array.isArray(result))
            return reject(new WindowsCredentialError("WINDOWS_CREDENTIAL_INVALID"));
          resolve(result);
        });
        child.stdin?.on("error",()=>{});
        child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
      } catch { reject(new WindowsCredentialError("WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE")); }
    });
  };
}

export class WindowsCredentialProvider {
  #run;
  constructor({controllerOrigin, runCredentialHelper=createWindowsCredentialRunner({controllerOrigin})}={}) {
    this.#run = runCredentialHelper;
  }
  async getAmpCredentials() {
    let result;
    try { result = await this.#run("read"); }
    catch (error) { throw error instanceof WindowsCredentialError ? error : new WindowsCredentialError("WINDOWS_CREDENTIAL_READ_FAILED"); }
    if (typeof result?.username !== "string" || result.username.length === 0 || result.username.length > 513 ||
        result.username.includes("\0") || typeof result?.password !== "string" || result.password.length === 0 ||
        Buffer.byteLength(result.password,"utf16le") > 2560)
      throw new WindowsCredentialError("WINDOWS_CREDENTIAL_INVALID");
    // Read each operation so a local credential rotation takes effect without a restart.
    return Object.freeze({username:result.username,password:result.password});
  }
}
