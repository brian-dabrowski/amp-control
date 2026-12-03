import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { WindowsCredentialProvider, WindowsCredentialError, createWindowsCredentialRunner, WINDOWS_POWERSHELL } from "../server/windows-credentials.mjs";
import { toPublicToolError } from "../server/service.mjs";

const controllerOrigin = "https://amp.example.test";

test("local runner uses hidden bounded PowerShell with stdin only for secrets", async () => {
  let call, input;
  const runner = createWindowsCredentialRunner({controllerOrigin,platform:"win32",execFileImpl(executable,args,options,callback) {
    call = {executable,args,options};
    queueMicrotask(()=>callback(null,'{"ok":true}'));
    return {stdin:{on(){},end(value){input=value;}}};
  }});
  const secret = {username:"fixture-user",password:"fixture-secret"};
  await runner("test-write",secret,"AMP-Control.Test/"+randomUUID());
  assert.equal(call.executable,WINDOWS_POWERSHELL);
  assert.equal(call.options.shell,false); assert.equal(call.options.windowsHide,true);
  assert.equal(call.options.timeout,10000); assert.equal(call.options.maxBuffer,32768);
  assert.equal(call.args.includes("-NoProfile"),true); assert.equal(call.args.includes("-NonInteractive"),true);
  assert.equal(call.args.includes("-ExecutionPolicy"),false);
  assert.equal(JSON.stringify(call).includes(secret.password),false);
  assert.equal(JSON.stringify(call).includes(secret.username),false);
  assert.deepEqual(JSON.parse(input),secret);
});

test("provider preserves unicode and whitespace, reads again for rotations", async () => {
  let calls = 0;
  const provider = new WindowsCredentialProvider({runCredentialHelper:async () => ({username:" u\u00e9 ",password: calls++ ? "new" : " \u{1f680} \"\\\n"})});
  assert.equal((await provider.getAmpCredentials()).password," \u{1f680} \"\\\n");
  assert.deepEqual(await provider.getAmpCredentials(),{username:" u\u00e9 ",password:"new"});
  assert.equal(calls,2);
});

test("provider rejects invalid credentials without exposing values", async () => {
  for (const result of [null,[],{}, {username:"",password:"secret"}, {username:"u\0",password:"secret"},
    {username:"u",password:""},{username:"u",password:"s".repeat(1281)}]) {
    const provider = new WindowsCredentialProvider({runCredentialHelper:async()=>result});
    await assert.rejects(provider.getAmpCredentials(),e=>e.code==="WINDOWS_CREDENTIAL_INVALID" && !e.message.includes("secret"));
  }
});

test("native and process errors remain sanitized", async () => {
  for (const [error,stdout,expected] of [
    [new Error("private-payload"),'private-payload',"WINDOWS_CREDENTIAL_READ_FAILED"],
    [Object.assign(new Error("private-payload"),{code:"ENOENT"}),"", "WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE"],
    [new Error("private-payload"),'{"error":"WINDOWS_CREDENTIAL_MISSING"}',"WINDOWS_CREDENTIAL_MISSING"],
    [null,'{"error":"private-payload"}',"WINDOWS_CREDENTIAL_INVALID"],
  ]) {
    const runner = createWindowsCredentialRunner({controllerOrigin,platform:"win32",execFileImpl(_exe,_args,_options,callback) {
      queueMicrotask(()=>callback(error,stdout,"private-payload")); return {stdin:{on(){},end(){}}};
    }});
    const provider = new WindowsCredentialProvider({runCredentialHelper:runner});
    await assert.rejects(provider.getAmpCredentials(),e=>e.code===expected && !JSON.stringify(toPublicToolError(e)).includes("private-payload"));
  }
  const provider = new WindowsCredentialProvider({runCredentialHelper:async()=>{throw new Error("private-payload");}});
  await assert.rejects(provider.getAmpCredentials(),e=>!e.message.includes("private-payload"));
});

test("non-Windows operation fails without running a process", async () => {
  const runner = createWindowsCredentialRunner({platform:"linux",execFileImpl(){throw new Error("must not run");}});
  await assert.rejects(runner(),e=>e.code==="WINDOWS_CREDENTIAL_HELPER_UNAVAILABLE");
});

test("built runtime contains no Azure credential runner", async () => {
  const source = await readFile(new URL('../dist/server.mjs',import.meta.url),'utf8');
  for (const marker of ['azure.cli','amp-api-password','AzureCliCredentialProvider']) assert.equal(source.includes(marker),false);
  assert.equal(source.includes('WindowsCredentialProvider'),true);
});

test("actual Windows store roundtrip, conflict protection and scoped cleanup", {skip:process.platform!=="win32"}, async () => {
  const target = 'AMP-Control.Test/'+randomUUID();
  const run = createWindowsCredentialRunner();
  const secret = {username:'fixture-\u00e9',password:' \u{1f680} escaped " \\ newline\n '};
  try {
    assert.deepEqual(await run('test-write',secret,target),{ok:true,verified:true,persistence:1});
    assert.deepEqual(await run('test-read',undefined,target),secret);
    await assert.rejects(run('test-write',{...secret,password:'different'},target),e=>e.code==='WINDOWS_CREDENTIAL_CONFLICT');
    assert.deepEqual(await run('test-read',undefined,target),secret);
    await assert.rejects(run('test-delete',undefined,'AMP-Control/'+'0'.repeat(64)),e=>e.code==='WINDOWS_CREDENTIAL_INVALID');
  } finally { await run('test-delete',undefined,target); }
  await assert.rejects(run('test-read',undefined,target),e=>e.code==='WINDOWS_CREDENTIAL_MISSING');
});
