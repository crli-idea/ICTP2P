// Run from the extracted app directory inside a disposable guest.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const windows = process.platform === "win32";
const dir = await mkdtemp(join(tmpdir(), "ictp-guest-"));
const child = spawn(windows ? "bin/ictp-client.exe" : "./ictp-client", [], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, ICTP_CLIENT_DIR: dir },
});
const done = once(child, "exit");
const [line] = await once(createInterface({ input: child.stdout }), "line");
const url = new URL(line);
async function api(op, body = {}) {
  const r = await fetch(`${url.origin}/api/${op}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${url.hash.slice(1)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw Error(`${op}: ${(await r.json()).error}`);
  return r.json();
}

try {
  const initial = await api("state");
  assert.deepEqual(initial.plugins.map(p => p.id).sort(),
    ["agent", "ca", "download", "http", "native-ssh", "rdp", "ssh"]);
  assert.ok(initial.plugins.every(p => !p.active));
  console.log("PASS: built-in plugins disabled on startup", initial.self.name);
  console.log("Agent status", await api("agents"));
  const ip = windows ? "10.203.0.1" : "10.203.0.2";
  await api("connect", {
    ip, udp: 31995, port: 31996, pluginPort: 31997,
    secret: randomBytes(32).toString("hex"), quic: true,
    seed: "udp://127.0.0.1:31998",
  });
  await api("enable", { plugin: "agent" });
  await api("download", { role: "coordinator", up: 20, down: 50, allow: true });
  assert.equal((await api("state")).download.role, "coordinator");
  await api("stop");
  const state = await api("state");
  assert.equal(state.network.ip, ip);
  assert.equal(state.download, null);
  assert.ok(state.plugins.find(p => p.id === "agent").active);
  console.log("PASS: download stopped, network and Agent retained", ip);
} finally {
  await api("quit").catch(() => child.kill());
  await done;
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
