// Device credentials only enter over the local Rust -> Node pipe. The server
// gets signed requests and a separate encrypted JWE for each network member.
import { CompactEncrypt, compactDecrypt, importPKCS8, importX509 } from "jose";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import { createServer } from "node:net";
import { mkdir, open, unlink, link, copyFile, rm, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
const base = process.env.ICTP_REGISTRY || "https://et.1663543.xyz/ictp";
if (
  !/^https:\/\/[\w.-]+(:\d+)?\/ictp$|^http:\/\/127\.0\.0\.1:\d+\/ictp$/.test(
    base,
  )
)
  throw Error("无效的协调服务地址");
const fresh = () => randomBytes(32).toString("base64url");
const fingerprint = (cert) =>
  createHash("sha256")
    .update(Buffer.from(cert, "base64url"))
    .digest("base64url");
const idPattern = /^[\w-]{43}$/;
let key, decryptKey, device, self, directory;
const keys = new Map();
async function post(op, fields = {}) {
  const body = JSON.stringify({
    Op: op,
    Device: device,
    Time: Math.floor(Date.now() / 1000),
    Nonce: fresh(),
    ...fields,
  });
  const signature = sign(
    "sha256",
    Buffer.from("ictp-registry-v1\n" + body),
    key,
  ).toString("base64url");
  const r = await fetch(base + "/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Signature": signature,
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(8500),
  }).catch(() => {
    throw Error("无法连接组网服务，请检查网络。");
  });
  const data = await r.json().catch(() => {
    throw Error("组网服务暂时不可用。");
  });
  if (!r.ok) throw Error(data.error || "同步失败");
  return data;
}
async function seal(cert, network, epoch, secret) {
  const recipient = await importX509(
    new X509Certificate(Buffer.from(cert, "base64url")).toString(),
    "ECDH-ES",
  );
  return new CompactEncrypt(
    Buffer.from(JSON.stringify({ network, epoch, secret })),
  )
    .setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM" })
    .encrypt(recipient);
}
async function sync() {
  const view = await post("sync");
  const networks = [];
  for (const n of view.networks) {
    if (!idPattern.test(n.id) || n.me.Cert !== device.Cert)
      throw Error("网络身份不匹配");
    let cached = keys.get(n.id);
    if (cached?.box !== n.box) {
      const { plaintext } = await compactDecrypt(n.box, decryptKey, {
        keyManagementAlgorithms: ["ECDH-ES"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      const data = JSON.parse(Buffer.from(plaintext));
      if (
        data.network !== n.id ||
        data.epoch !== n.epoch ||
        !idPattern.test(data.secret)
      )
        throw Error("网络配置无法验证");
      cached = { box: n.box, epoch: n.epoch, secret: data.secret };
      keys.set(n.id, cached);
    }
    if (cached.epoch !== n.epoch) throw Error("网络版本不一致");
    const peers = {};
    for (const [id, m] of Object.entries(n.members)) {
      if (fingerprint(m.Cert) !== id) throw Error("成员指纹无效");
      if (id !== self)
        peers[id] = { name: m.Name, ip: m.IP, cert: m.Cert, port: m.Port };
    }
    const delegates = Object.keys(n.members).filter(
      (id) => n.members[id].Invite,
    );
    const memberships = Object.fromEntries(
      Object.entries(n.members).map(([id, m]) => [id, m.Membership]),
    );
    networks.push({
      id: n.id,
      label: n.label,
      ip: n.me.IP,
      pluginPort: n.me.Port,
      owner: n.owner,
      invite: n.invite,
      epoch: n.epoch,
      delegates,
      peers,
      memberships,
      secret: cached.secret,
    });
  }
  directory = view;
  for (const id of keys.keys())
    if (!networks.some((n) => n.id === id)) keys.delete(id);
  return {
    networks,
    incoming: view.incoming.map(({ cert, ...rest }) => rest),
    applying: view.applying.map(({ label, network, expires }) => ({
      label,
      network,
      expires,
    })),
  };
}
async function freePort() {
  const s = createServer();
  await new Promise((ok, fail) =>
    s.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  const port = s.address().port;
  await new Promise((ok) => s.close(ok));
  return port;
}
export async function control(op, d) {
  if (op === "identity") {
    key = createPrivateKey({
      key: Buffer.from(d.key, "base64url"),
      type: "pkcs8",
      format: "der",
    });
    decryptKey = await importPKCS8(
      key.export({ type: "pkcs8", format: "pem" }).toString(),
      "ECDH-ES",
    );
    device = { Cert: d.cert, Name: process.argv[3] };
    self = fingerprint(d.cert);
    return {};
  }
  if (op === "sync") return sync();
  if (op === "create") {
    const Network = fresh();
    return post(op, {
      Network,
      Label: d.label,
      Device: { ...device, Port: await freePort() },
      Box: await seal(device.Cert, Network, 1, fresh()),
    });
  }
  if (op === "join") {
    const parts = String(d.link).trim().split("#");
    const [Network, Token, ...rest] = String(parts[1]).split(".");
    if (
      parts.length !== 2 ||
      parts[0] !== base + "/join" ||
      rest.length ||
      !idPattern.test(Network) ||
      !idPattern.test(Token)
    )
      throw Error("请使用本服务器生成的完整邀请链接。");
    return post(op, {
      Network,
      Token,
      Device: { ...device, Port: await freePort() },
    });
  }
  const n = directory?.networks.find((n) => n.id === d.network);
  if (!n) throw Error("请选择已加入的网络。");
  const fields = { Network: n.id, Revision: n.revision, Target: d.target };
  if (op === "invite") {
    const { token, expires } = await post(op, fields);
    return { link: base + "/join#" + n.id + "." + token, expires };
  }
  if (op === "approve" || op === "reject") {
    const t = directory.incoming.find(
      (t) =>
        t.request === d.request && t.network === n.id && t.target === d.target,
    );
    if (!t || fingerprint(t.cert) !== d.target)
      throw Error("邀请已失效，请刷新。");
    fields.Token = t.request;
    if (op === "approve")
      fields.Box = await seal(t.cert, n.id, n.epoch, keys.get(n.id).secret);
  } else if (op === "remove") {
    const next = fresh();
    fields.Boxes = {};
    for (const [id, m] of Object.entries(n.members))
      if (id !== d.target)
        fields.Boxes[id] = await seal(m.Cert, n.id, n.epoch + 1, next);
  } else if (op === "delegate") fields.Allow = d.allow === true;
  else if (op !== "dissolve") throw Error("无效的网络操作");
  return post(op, fields);
}
// Release requests are anonymous and independent of the network registry.
const releases = "https://github.com/crli-idea/ICTP2P/releases";
async function releaseAsset(path, timeout) {
  const signal = AbortSignal.timeout(timeout);
  let url = new URL(`${releases}/${path}`);
  for (let hop = 0; hop < 5; hop++) {
    if (
      url.protocol !== "https:" || url.username || url.password ||
      !["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.host)
    ) throw Error("GitHub 更新地址无效。");
    const r = await fetch(url, { redirect: "manual", signal }).catch(() => {
      throw Error("无法连接 GitHub Releases，请检查网络后重试。");
    });
    if (r.status === 200) return r;
    await r.body?.cancel();
    const location = r.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(r.status) || !location)
      throw Error(`无法获取 GitHub 发布文件（HTTP ${r.status}）。`);
    url = new URL(location, url);
  }
  throw Error("GitHub 更新地址重定向次数过多。");
}
const releaseKey = createPublicKey({
  key: Buffer.from(
    "MCowBQYDK2VwAyEAcPndScurAeF8MV5xei6a+LCPR3gT+yZoHq9mGj32/ZE=",
    "base64",
  ),
  format: "der",
  type: "spki",
});
let update = {}, automatic = true, checking;
const portable = process.platform === "win32" && !!process.env.ICTP_UPDATE_EVENT;
function newer(a, b) {
  const rhs = b.split(".").map(Number);
  for (const [i, n] of a.split(".").map(Number).entries())
    if (n !== rhs[i]) return n > rhs[i];
  return false;
}
async function download(info, target) {
  const dir = target || join(homedir(), "Downloads");
  await mkdir(dir, { recursive: true });
  const dest = join(dir, target ? "package.zip" : info.file),
    tmp = target ? dest : dest + "." + fresh() + ".part";
  // Pin the version even if a newer release appears after the user checks.
  const r = await releaseAsset(`download/v${info.version}/${info.file}`, 900000);
  const hash = createHash("sha256");
  const out = await open(tmp, "wx", 0o600);
  try {
    for await (const chunk of r.body) {
      info.received += chunk.length;
      if (info.received > info.size) throw Error("文件长度异常。");
      hash.update(chunk);
      await out.writeFile(chunk);
    }
    await out.close();
    if (info.received !== info.size || hash.digest("hex") !== info.sha256)
      throw Error("校验失败，已丢弃下载文件。");
    if (!target) {
      await link(tmp, dest);
      info.path = dest;
    }
  } finally {
    await out.close();
    if (!target) await unlink(tmp).catch(() => {});
  }
}
async function install(info) {
  // Work beside the program so replacement and rollback stay on one volume.
  const dir = resolve("..", ".ictp-update-" + randomBytes(16).toString("hex"));
  await mkdir(dir);
  try {
    await download(info, dir);
    info.preparing = true;
    const worker = join(dir, "apply.exe");
    await copyFile(resolve("bin", "ictp-update.exe"), worker);
    await new Promise((ok, fail) => {
      // Windows otherwise ties the worker to Node's job and kills it on exit.
      const child = spawn(worker, [info.sha256], {
        cwd: dir, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
      child.once("error", fail);
      const lines = createInterface({ input: child.stdout });
      let failure;
      lines.on("line", (line) => {
        if (line === "ready") {
          info.restarting = true;
          ok();
        } else failure = line;
      });
      child.once("close", () => fail(Error(failure || "更新程序未能启动。")));
    });
  } catch (error) {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
    throw error;
  }
}
async function check(current) {
    const r = await releaseAsset("latest/download/latest.json", 20000);
    const { manifest, signature } = await r.json();
    if (
      !verify(
        null,
        Buffer.from(manifest),
        releaseKey,
        Buffer.from(signature, "base64url"),
      )
    )
      throw Error("发布签名无效。");
    const { version, sha256, size, notes } = JSON.parse(manifest);
    if (
      !/^\d+\.\d+\.\d+$/.test(version) ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 300000000
    )
      throw Error("发布信息无效。");
    update = {
      version,
      sha256,
      size,
      notes,
      file: `ICTP2P-${version}-Windows-x64.zip`,
      available: newer(version, current),
      windows: process.platform === "win32",
      automatic,
      portable,
    };
}
export async function updates(op, current, enabled) {
  if (op === "bootUpdate" || op === "setAutoUpdate") {
    if (!portable) return {};
    const setting = join(process.argv[2], "auto-update");
    if (op === "setAutoUpdate") {
      if (typeof enabled !== "boolean") throw Error("更新设置无效。");
      await writeFile(setting, enabled ? "on" : "off");
      automatic = enabled;
      update.automatic = automatic;
    } else {
      automatic = (await readFile(setting, "utf8").catch(e => e.code === "ENOENT" ? "on" : "off")) === "on";
      if (automatic && !process.env.ICTP_UPDATE_READY) {
        updates("checkUpdate", current).then(info => {
          if (automatic && info.available) return updates("installUpdate", current);
        }).catch(() => {});
      }
    }
    return { automatic };
  }
  if (op === "updateStatus") return { ...update, portable, automatic, checking: !!checking };
  if (update.downloading || update.restarting) return update;
  if (op === "checkUpdate") {
    checking ??= check(current).finally(() => { checking = undefined; });
    await checking;
  } else if (op === "downloadUpdate" || op === "installUpdate") {
    if (checking) await checking;
    if (update.downloading || update.restarting) return update;
    if (!update.available || !update.windows) throw Error("没有适用更新。");
    if (op === "installUpdate" && !portable) throw Error("请通过 ICTP2P.exe 启动客户端后更新。");
    Object.assign(update, { downloading: true, received: 0, error: null });
    const task = op === "installUpdate" ? install(update) : download(update);
    task
      .catch((e) => {
        update.error =
          ["EPERM","EACCES"].includes(e.code)
            ? "无法写入程序目录，请检查该目录的写入权限。"
            : e.message;
      })
      .finally(() => {
        update.preparing = false;
        update.downloading = false;
      });
  }
  return update;
}
