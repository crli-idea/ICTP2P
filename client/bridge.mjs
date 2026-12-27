// Private newline-delimited IPC. Only the parent process owns this pipe.
import { createInterface } from "node:readline";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { startMesh, startMeshDownload } from "./src/easytier.js";
import { validateMeshTarget } from "./src/easytier.js";
import { control, updates } from "./registry.mjs";
import { readFile } from "node:fs/promises";

let mesh, runtime, gate;
const sockets = new Set();
function reserve(port) {
  // Keep the whitelisted port occupied even while downloads are disabled.
  const server = createServer((local) => {
    if (!runtime || sockets.size >= 256) return local.destroy();
    const remote = connect(runtime.port, "127.0.0.1");
    sockets.add(local);
    const close = () => {
      sockets.delete(local);
      local.destroy();
      remote.destroy();
    };
    for (const stream of [local, remote]) {
      stream.on("error", close);
      stream.on("close", close);
    }
    local.pipe(remote).pipe(local);
  });
  return new Promise((ok, fail) =>
    server.once("error", fail).listen(port, "127.0.0.1", () => ok(server)),
  );
}
async function stopDownload() {
  const active = runtime;
  runtime = null;
  for (const s of sockets) s.destroy();
  await active?.close();
}
async function disconnect() {
  const current = mesh;
  mesh = null;
  try {
    await stopDownload();
  } finally {
    await current?.close();
    gate?.close();
    gate = null;
  }
}
async function call({ action, data: d }) {
  if (action === "desktop" || action === "endDesktop") {
    const rdp = await import("./rdp.mjs");
    return action === "desktop" ? rdp.start(d) : rdp.end(d.id);
  }
  if (action === "registry") return control(d.op, d.body);
  if (action === "update") return updates(d.op, d.current, d.enabled);
  if (action === "connect") {
    if (mesh || gate) throw Error("请先断开当前网络。");
    const { ip, udp, seed, secret, port, quic, pluginPort } = d;
    if (
      ![port, udp, pluginPort].every(
        (n) => Number.isInteger(n) && n >= 1024 && n <= 65535,
      )
    )
      throw Error("端口范围为 1024 到 65535。");
    gate = await reserve(port);
    try {
      // Local to this network's data directory. Never accept a listener
      // or a public endpoint from a remote invitation or an API request.
      const direct = await readFile(join(process.argv[2], "direct.json"), "utf8")
        .then(JSON.parse, (error) => {
          if (error.code !== "ENOENT") throw error;
        });
      const policy = process.env.ICTP_MANAGED_QUIC;
      const automatic = d.epoch == null ? quic === "auto" : !["0", "1"].includes(policy);
      mesh = await startMesh({
        automatic,
        direct,
        ip,
        udp,
        seed,
        secret,
        port,
        quic: !automatic && (d.epoch == null ? quic === true : policy === "1"),
        pluginPort,
        onExit: async () => {
          await disconnect();
          process.exit(1);
        },
      });
      return await mesh.status();
    } catch (e) {
      await disconnect();
      throw e;
    }
  }
  if (action === "disconnect") {
    await disconnect();
    return {};
  }
  if (action === "state") {
    return {
      network: mesh ? await mesh.status() : null,
      download: runtime
        ? {
            role: runtime.config.role,
            address: runtime.url,
            local: runtime.localURL,
            tasks: runtime.peer.tasks.size,
            transfers: runtime.config.adaptive?.snapshot(),
            registered: runtime.registered,
          }
        : null,
    };
  }
  if (!mesh) throw Error("请先连接虚拟网络。");
  if (action === "forward") {
    const peer = (await mesh.status()).peers.find((p) => p.ip === d.ip);
    if (!peer?.direct) throw Error("尚未建立直连，请稍后重试。");
    return { port: Number(new URL(await mesh.forward(d.ip, d.port)).port) };
  }
  if (action === "download") {
    if (runtime) throw Error("下载插件已启动。");
    const { role, coordinator, up, down, allow } = d;
    const agent = role === "agent";
    const dataDir = join(process.argv[2], "easytier", role);
    const token = agent && d.restore
      ? JSON.parse(await readFile(join(dataDir,"identity.json"),"utf8")).token
      : d.token;
    if (
      !["agent", "coordinator"].includes(role) ||
      ![up, down].every((n) => Number.isFinite(n) && n >= 0.01 && n <= 100000)
    )
      throw Error("请检查下载角色和带宽。");
    if (
      agent &&
      (typeof token !== "string" ||
        token.length < 16 ||
        validateMeshTarget(coordinator).origin !== coordinator)
    )
      throw Error("请检查汇聚机地址和下载令牌。");
    runtime = await startMeshDownload(mesh, {
      role,
      port: 0,
      coordinator: agent ? coordinator : undefined,
      token: agent ? token : undefined,
      dataDir,
      name: process.argv[3],
      upMbps: up,
      downMbps: down,
      allowDownload: allow === true,
    });
    return {};
  }
  if (action === "stop") {
    await stopDownload();
    return {};
  }
  if (action === "token" && runtime?.coordinator)
    return { token: runtime.config.token };
  throw Error("当前操作不可用。");
}
const input = createInterface({ input: process.stdin });
input.on("close", () => {
  setTimeout(() => process.exit(), 5000).unref();
});
for await (const line of input) {
  try {
    process.stdout.write(
      JSON.stringify({ result: await call(JSON.parse(line)) }) + "\n",
    );
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        error:
          e.code === "EADDRINUSE"
            ? "端口被占用，请更换端口。"
            : e.code
              ? "网络组件执行失败。"
              : e.message,
      }) + "\n",
    );
  }
}
await disconnect();
