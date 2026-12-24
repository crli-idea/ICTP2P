import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { resolve, join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
const cwd = resolve(process.argv[2] || "artifacts/web-test/ICTP2P/app");
const dir = await mkdtemp(join(tmpdir(), "ictp-net-"));
const sessions = new Set();
async function start(name) {
  const child = spawn(join(cwd, "bin/ictp-client.exe"), [], {
    cwd,
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      ICTP_CLIENT_DIR: join(dir, name),
      COMPUTERNAME: name,
    },
  });
  const done = once(child, "exit");
  const url = new URL(
    (
      await Promise.race([
        once(createInterface({ input: child.stdout }), "line"),
        done,
      ])
    )[0],
  );
  const api = async (op, body = {}) => {
    const r = await fetch(url.origin + "/api/" + op, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + url.hash.slice(1),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(65000),
    });
    const data = await r.json();
    if (!r.ok) throw Error(op + " " + data.error);
    return data;
  };
  api.quit = async () => {
    if (child.exitCode === null) await api("quit").catch(() => child.kill());
    await done;
    sessions.delete(api);
  };
  sessions.add(api);
  return api;
}
let a, b, x, y;
async function joinGroup(net) {
  const { link } = await a("invite", { network: net });
  await b("join", { link });
  await assert.rejects(b("join", { link }), /已使用/);
  assert.equal((await b("state")).directory.applying.length, 1);
  await a("sync");
  const [req] = (await a("state")).directory.incoming;
  await a("approve", req);
  await b("sync");
  const st = await b("state", { group: net });
  assert.ok(st.network, JSON.stringify(st.directory));
  assert.equal(st.network.ip.split(".").pop(), "2");
  assert.equal(Object.keys(st.peers).length, 1);
  assert.ok(!JSON.stringify(st).includes('"secret"'));
}
try {
  a = await start("owner");
  b = await start("guest");
  x = (await a("create", { label: "实验室 A" })).network;
  await joinGroup(x);
  const B = (await b("state", { group: x })).self.id;
  await assert.rejects(b("invite", { network: x }));
  await a("delegate", { network: x, target: B, allow: true });
  await b("sync");
  assert.ok((await b("invite", { network: x })).link);
  await a("enable", { group: x, plugin: "agent" });
  const owner = (await a("state", { group: x })).self;
  assert.ok(owner.account);
  await a("enable", { group: x, plugin: "native-ssh" });
  await a("grant", {
    group: x,
    id: B,
    grants: { agent: "allow", "native-ssh": owner.account },
  });
  y = (await a("create", { label: "实验室 B" })).network;
  await joinGroup(y);
  const second = await a("state", { group: y });
  assert.notEqual(
    second.network.ip,
    (await a("state", { group: x })).network.ip,
  );
  assert.deepEqual(second.peers[B].grants, {});
  assert.ok(second.plugins.every((p) => !p.active));
  console.log(
    "PASS approval, single use, delegation, two concurrent networks, isolated grants",
  );
  for (let i = 0; i < 20; i++) {
    const s = await b("state", { group: x });
    if (s.network.peers.some((p) => p.direct)) {
      const { services } = await b("open", {
        group: x,
        id: owner.id,
        plugin: "list",
      });
      assert.equal(services["native-ssh"], owner.account);
      assert.ok(
        (
          await b("open", {
            group: x,
            plugin: "agent",
            id: Object.keys(s.peers)[0],
          })
        ).agents,
      );
      console.log("PASS direct P2P agent call");
      break;
    }
    if (i === 19) {
      console.log(
        "No direct link observed",
        s.network.seedOnline,
        s.network.peers.length,
      );
      if (process.env.ICTP_EXPECT_DIRECT) assert.fail("no P2P");
    }
    await sleep(650);
  }
  await a("disconnect", { group: y });
  await a.quit();
  a = await start("owner");
  await a("sync");
  const resumed = await a("state", { group: x });
  assert.ok(resumed.plugins.find((p) => p.id === "agent").active);
  assert.equal(resumed.peers[B].grants.agent, "allow");
  assert.equal(resumed.peers[B].grants["native-ssh"], owner.account);
  assert.equal((await a("state", { group: y })).network, null);
  await a("resume", { group: y });
  await a("remove", { network: x, target: B });
  await b("sync");
  assert.equal((await b("state")).directory.networks.length, 1);
  await joinGroup(x);
  assert.deepEqual((await a("state", { group: x })).peers[B].grants, {});
  console.log(
    "PASS restart, pause, resume, removal, key rotation, no inherited SSH grant on rejoin",
  );
} finally {
  for (const network of [x, y].filter(Boolean))
    await a("dissolve", { network }).catch((e) => console.error(e.message));
  await Promise.allSettled(Array.from(sessions, (s) => s.quit()));
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
