import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { resolve, join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, networkInterfaces } from "node:os";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const cwd = resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith("--")) ||
    "artifacts/web-test/ICTP2P/app",
);
const dir = await mkdtemp(join(tmpdir(), "ictp-plugin-"));
const secret = randomBytes(32).toString("hex");
const host =
  Object.values(networkInterfaces())
    .flat()
    .find(
      (a) =>
        a.family === "IPv4" &&
        !a.internal &&
        /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
    )?.address || "127.0.0.1";
const children = [];
const linuxNative = process.argv.includes("--native-ssh-headless");
async function noSystemSSH() {
  assert.equal(process.platform, "linux");
  assert.notEqual(process.getuid(), 0);
  for (const bin of ["ssh", "sshd", "ssh-keygen"]) {
    assert.throws(() => execFileSync("sh", ["-c", `command -v ${bin}`]));
  }
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const sockets = await readFile(file, "utf8");
    assert.doesNotMatch(sockets, /^\s*\d+:\s+\S+:0016\s+\S+\s+0A\b/m);
  }
}
const docker = (args, input) =>
  execFileSync("docker", args, {
    input,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
async function device(i) {
  const child = spawn(
    join(
      cwd,
      "bin",
      process.platform === "win32" ? "ictp-client.exe" : "ictp-client",
    ),
    [],
    {
      cwd,
      env: {
        ...process.env,
        ICTP_CLIENT_DIR: join(dir, String(i)),
        COMPUTERNAME: "lab-" + i,
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  children.push(child);
  const url = new URL(
    (await once(createInterface({ input: child.stdout }), "line"))[0],
  );
  const call = async (op, data = {}) => {
    const r = await fetch(url.origin + "/api/" + op, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + url.hash.slice(1),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw Error(op + " " + (await r.text()));
    return r.json();
  };
  child.call = call;
  call.panel = url.href;
  call.terminal = async (session, native) => {
    const ws = new WebSocket(url.origin.replace("http:", "ws:") + "/terminal", {
      headers: { Origin: url.origin },
    });
    ws.binaryType = "arraybuffer";
    let output = "";
    ws.onmessage = (e) => {
      output +=
        typeof e.data === "string" ? e.data : Buffer.from(e.data).toString();
    };
    try {
      await Promise.race([
        once(ws, "open"),
        delay(3000).then(() => {
          throw Error("terminal upgrade timeout");
        }),
      ]);
      ws.send(JSON.stringify({ token: url.hash.slice(1), session }));
      ws.send("id -un\n");
      await waitFor(() =>
        output.split(/[\r\n]+/).includes(native?.account || "tester"),
      );
      if (native) {
        await noSystemSSH();
        ws.send("stty size\n");
        await waitFor(() => /[\r\n]24 86[\r\n]/.test(output));
        ws.send(Uint8Array.of(0, 95, 0, 31));
        ws.send("stty size\n");
        await waitFor(() => /[\r\n]31 95[\r\n]/.test(output));
        await native.revoke();
        await waitFor(() => ws.readyState === WebSocket.CLOSED);
        console.log("PASS Linux without OpenSSH or port 22, id -un, PTY resize and live revocation");
      }
    } catch (e) {
      throw Error(e.message + " " + output.slice(-260));
    } finally {
      ws.close();
    }
  };
  assert.equal(
    (
      await fetch(url.origin + "/api/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    ).status,
    403,
  );
  const offline = await call("state");
  assert.equal(offline.network, null);
  assert.deepEqual(offline.plugins.map((p) => p.id).sort(), [
    "agent",
    "ca",
    "download",
    "http",
    "native-ssh",
    "rdp",
    "ssh",
  ]);
  assert.ok(offline.plugins.every((p) => !p.active && p.version));
  await call("connect", {
    secret,
    ip: `10.203.0.${i}`,
    port: 31600 + i,
    udp: 31700 + i,
    pluginPort: 31800 + i,
    seed: `udp://${host}:${i === 1 ? 31702 : 31701}`,
    quic: true,
  });
  return call;
}
async function waitFor(fn) {
  for (let i = 0; i < 50; i++) {
    if (await fn()) return;
    await delay(450);
  }
  throw Error("timeout");
}
const page = createServer((req, res) => res.end("plugin test"));
page.listen(0, "127.0.0.1");
await once(page, "listening");
try {
  if (linuxNative) await noSystemSSH();
  const a = await device(1),
    b = await device(2);
  await waitFor(async () =>
    (await a("state")).network.peers.some((p) => p.direct),
  );
  const A = (await a("state")).self,
    B = (await b("state")).self;
  const open = (plugin) => a("open", { id: B.id, plugin });
  await a("pair", { code: B.code });
  await assert.rejects(open("list"));
  await b("pair", { code: A.code });
  await assert.rejects(b("grant", { id: A.id, grants: { download: "allow" } }));
  await assert.rejects(b("enable", { plugin: "download" }));
  assert.deepEqual((await open("list")).services, {});
  await b("enable", { plugin: "http", port: page.address().port });
  await assert.rejects(open("http"));
  await b("enable", { plugin: "agent" });
  await b("grant", { id: A.id, grants: { http: "allow", agent: "allow" } });
  const session = await open("http");
  const url = "http://127.0.0.1:" + session.port;
  assert.equal(await (await fetch(url)).text(), "plugin test");
  console.log("Direct EasyTier, mutual TLS, default deny and HTTP passed");
  await b("disable", { plugin: "http" });
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(3000) }));
  assert.ok((await open("agent")).agents);
  await b("grant", { id: A.id, grants: {} });
  await assert.rejects(open("agent"));
  console.log("Independent stop and revocation passed");
  if (process.argv.includes("--native-ssh") || linuxNative) {
    const plugin = "native-ssh";
    assert.ok(B.account);
    await b("enable", { plugin });
    await assert.rejects(open(plugin));
    await b("grant", { id: A.id, grants: { ssh: "allow" } });
    await assert.rejects(open(plugin));
    await assert.rejects(
      b("grant", { id: A.id, grants: { [plugin]: "other-" + B.account } }),
    );
    await b("grant", { id: A.id, grants: { [plugin]: B.account } });
    assert.equal((await open("list")).services[plugin], B.account);
    await assert.rejects(
      a("open", { id: B.id, plugin, account: "other-" + B.account }),
    );
    const revoke = async () => {
      const session = (await a("state")).sessions.find(
        (s) => s.plugin === plugin,
      );
      assert.ok(session?.attached && !session.port && !session.key);
      await b("grant", { id: A.id, grants: {} });
    };
    if (linuxNative) {
      await a.terminal((await open(plugin)).session, { account: B.account, revoke });
    } else {
      const { verifyNativeSSH } = await import("./web-sessions.mjs");
      await verifyNativeSSH(a.panel, B.account, revoke);
    }
    await assert.rejects(open(plugin));
    await b("disable", { plugin });
    console.log(
      "PASS embedded SSH: default deny, separate grant, account binding and revoked reconnect",
    );
  }
  const browserTest = process.argv.includes("--browser");
  if (process.argv.includes("--ssh") || browserTest) {
    const image =
      "lscr.io/linuxserver/openssh-server@sha256:a4fbc36e47f31ff1c2283d010e71f8b6579e546b4cba90dde14610eeb710dc05";
    const cid = docker([
      "run",
      "--rm",
      "-d",
      "--cpus=1",
      "--memory=256m",
      "--tmpfs",
      "/lab:mode=0700",
      "-p",
      "127.0.0.1::2222",
      "--entrypoint",
      "/bin/sleep",
      image,
      "300",
    ]);
    const run = (...args) => docker(["exec", cid, ...args]);
    const write = (name, text) =>
      docker(["exec", "-i", cid, "tee", `/lab/${name}`], text + "\n");
    try {
      await b("enable", { plugin: "ca" });
      const ca = (await b("state")).plugins.find((p) => p.id === "ca").active
        .publicKey;
      write("ca.pub", ca);
      run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/lab/host");
      run("adduser", "-D", "-s", "/bin/sh", "tester");
      const password = randomBytes(18).toString("hex");
      docker(["exec", "-i", cid, "chpasswd"], "tester:" + password + "\n");
      write(
        "sshd_config",
        `Port 2222
HostKey /lab/host
TrustedUserCAKeys /lab/ca.pub
AuthorizedKeysFile none
AuthenticationMethods ${browserTest ? "any" : "publickey"}
PasswordAuthentication ${browserTest ? "yes" : "no"}
KbdInteractiveAuthentication no
DisableForwarding yes
AllowUsers tester`,
      );
      docker([
        "exec",
        "-d",
        cid,
        "/usr/sbin/sshd.pam",
        "-D",
        "-E",
        "/lab/log",
        "-f",
        "/lab/sshd_config",
      ]);
      const sshPort = Number(
        docker(["port", cid, "2222/tcp"]).split(":").at(-1),
      );
      await delay(400);
      await b("enable", { plugin: "ssh", port: sshPort });
      await b("grant", { id: A.id, grants: { ssh: "allow", ca: "tester" } });
      const ssh = (account) =>
        a("open", { id: B.id, plugin: "ssh", account, certificate: true });
      await assert.rejects(ssh("other"));
      const signed = await ssh("tester");
      await a.terminal(signed.session);
      await a("close", { session: signed.session });
      console.log("SSH CA, account check and WebSocket terminal login passed");
      if (browserTest) {
        const { verifySSH } = await import("./web-sessions.mjs");
        await verifySSH(a.panel, password, () =>
          b("grant", { id: A.id, grants: {} }),
        );
      }
    } finally {
      docker(["stop", "-t", "1", cid]);
    }
  }
  if (process.argv.includes("--desktop")) {
    const cid = docker([
      "run",
      "--rm",
      "-d",
      "--init",
      "--cpus=1",
      "--memory=512m",
      "-p",
      "127.0.0.1::3389",
      "ictp-xrdp:lab",
    ]);
    try {
      const password = randomBytes(14).toString("hex");
      docker(["exec", "-i", cid, "chpasswd"], "tester:" + password + "\n");
      const port = Number(docker(["port", cid, "3389/tcp"]).split(":").at(-1));
      await b("enable", { plugin: "rdp", port });
      await b("grant", { id: A.id, grants: { rdp: "allow" } });
      const { verifyDesktop } = await import("./web-sessions.mjs");
      const marker = "/tmp/desktop-" + randomBytes(6).toString("hex");
      await verifyDesktop(a.panel, password, marker, async () => {
        await waitFor(
          () =>
            docker([
              "exec",
              cid,
              "find",
              "/tmp",
              "-path",
              marker,
              "-user",
              "tester",
            ]) === marker,
        );
        await b("grant", { id: A.id, grants: {} });
      });
    } finally {
      docker(["stop", "-t", "1", cid]);
    }
  }
  await a("download", { role: "coordinator", up: 100, down: 300, allow: true });
  const download = (await a("state")).plugins.find((p) => p.id === "download");
  assert.equal(download.access, "token");
  assert.equal(download.active.role, "coordinator");
  assert.ok(!("token" in download.active));
  const { token } = await a("token");
  await b("download", {
    role: "agent",
    coordinator: "http://10.203.0.1:31601",
    token,
    up: 100,
    down: 300,
    allow: true,
  });
  await waitFor(async () => (await b("state")).download.registered);
  await b("stop");
  await a("stop");
  const stopped = await a("state");
  assert.equal(stopped.plugins.find((p) => p.id === "download").active, null);
  assert.ok(stopped.network.peers.some((p) => p.direct));
  console.log("Download registration, stop without disconnect passed");
  await b("forget", { id: A.id });
  await assert.rejects(open("list"));
  await a("disconnect");
  await b("disconnect");
  assert.equal((await a("state")).network, null);
} finally {
  page.close();
  await Promise.allSettled(
    children.map(async (c) => {
      const end = once(c, "exit");
      try {
        await c.call?.("quit");
        await Promise.race([end, delay(2500)]);
      } finally {
        if (c.exitCode === null) c.kill();
      }
    }),
  );
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
