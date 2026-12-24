// RDCleanPath for one already authorized Rust gateway session. The WebSocket
// request cannot select a host, port or raw TCP destination.
import { WebSocketServer, createWebSocketStream } from "ws";
import {
  fromBER,
  Constructed,
  Sequence,
  Integer,
  OctetString,
  Utf8String,
} from "asn1js";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { connect as secure } from "node:tls";
import { once } from "node:events";
const active = new Map();
const probe = Buffer.from("030000130ee000000000000100080003000000", "hex");
const tag = (tagNumber, field) =>
  new Constructed({ idBlock: { tagClass: 3, tagNumber }, value: [field] });
const bytes = (value) =>
  new OctetString({ valueHex: Uint8Array.from(value).buffer });
function request(raw, token) {
  if (raw.length > 8192) throw Error("请求过大");
  const pdu = fromBER(raw);
  if (pdu.offset !== raw.length || !(pdu.result instanceof Sequence))
    throw Error("桌面协议无效");
  const get = (n) =>
    pdu.result.valueBlock.value.find(
      (v) => v.idBlock.tagClass === 3 && v.idBlock.tagNumber === n,
    )?.valueBlock.value[0];
  if (
    get(0)?.valueBlock.valueDec !== 3390 ||
    get(3)?.valueBlock.value !== token ||
    !(get(6) instanceof OctetString)
  )
    throw Error("桌面会话无效");
  const packet = Buffer.from(get(6).valueBlock.valueHexView);
  if (
    packet.length < 11 ||
    packet[0] !== 3 ||
    packet[5] !== 224 ||
    packet.readUInt16BE(2) !== packet.length
  )
    throw Error("RDP 协商失败");
  return packet;
}
function response(packet, cert) {
  return Buffer.from(
    new Sequence({
      value: [
        tag(0, new Integer({ value: 3390 })),
        tag(6, bytes(packet)),
        tag(7, new Sequence({ value: [bytes(cert.raw)] })),
        tag(9, new Utf8String({ value: "127.0.0.1" })),
      ],
    }).toBER(false),
  );
}
async function negotiate(port, packet, state) {
  const raw = connect({ host: "127.0.0.1", port });
  state.socket = raw;
  raw.setTimeout(15000, () => raw.destroy());
  const answer = await new Promise((ok, fail) => {
    let data = Buffer.alloc(0);
    const read = (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 4) return;
      if (data[0] !== 3 || data.readUInt16BE(2) > 4096) return raw.destroy();
      if (data.length < data.readUInt16BE(2)) return;
      raw.off("data", read);
      ok(data);
    };
    raw.once("error", fail);
    raw.once("close", () => fail(Error("目标 RDP 服务没有响应。")));
    raw.on("data", read);
    raw.write(packet);
  });
  if (
    answer.length < 19 ||
    answer.at(-8) !== 2 ||
    ![1, 2, 8].includes(answer.readUInt32LE(answer.length - 4))
  )
    throw Error("目标机未接受 RDP 安全协商。");
  // RDP commonly uses a self-signed certificate. The preflight goes through
  // the mutually authenticated device tunnel; pin this certificate before NLA.
  raw.setTimeout(0);
  const socket = secure({
    socket: raw,
    rejectUnauthorized: false,
    minVersion: "TLSv1.2",
  });
  state.socket = socket;
  socket.setTimeout(20000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  await Promise.race([
    once(socket, "secureConnect"),
    once(socket, "close").then(() => {
      throw Error("RDP TLS 连接已关闭");
    }),
  ]);
  socket.setTimeout(0);
  const cert = socket.getPeerCertificate();
  if (!cert?.raw) throw Error("目标机未返回证书。");
  return { socket, answer, cert };
}
export function end(id) {
  const state = active.get(id);
  if (state) {
    active.delete(id);
    clearTimeout(state.timer);
    state.ws?.terminate();
    state.socket?.destroy();
    state.server?.close();
  }
  return {};
}
export async function start({ id, port, origin }) {
  end(id);
  const state = {};
  active.set(id, state);
  const stop = () => {
    if (active.get(id) === state) end(id);
  };
  try {
    const fingerprint = (await negotiate(port, probe, state)).cert
      .fingerprint256;
    state.socket.destroy();
    const token = randomBytes(32).toString("base64url");
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      perMessageDeflate: false,
      maxPayload: 2 ** 20,
      verifyClient: (info) => info.origin === origin && !state.ws,
    });
    state.server = server;
    server.on("error", stop);
    await once(server, "listening");
    state.timer = setTimeout(stop, 90000);
    server.once("connection", async (ws) => {
      state.ws = ws;
      server.close();
      ws.on("error", stop);
      ws.once("close", stop);
      try {
        const [first] = await once(ws, "message");
        const { socket, answer, cert } = await negotiate(
          port,
          request(first, token),
          state,
        );
        if (cert.fingerprint256 !== fingerprint || active.get(id) !== state)
          throw Error("证书已变化");
        clearTimeout(state.timer);
        socket.once("close", stop);
        const stream = createWebSocketStream(ws);
        stream.on("error", stop);
        ws.send(response(answer, cert));
        stream.pipe(socket).pipe(stream);
      } catch {
        stop();
      }
    });
    return {
      proxy: `ws://127.0.0.1:${server.address().port}/`,
      token,
      fingerprint,
    };
  } catch (e) {
    stop();
    throw Error(
      "无法连接目标远程桌面，请检查目标机 RDP 服务和 TLS 配置。" +
        (e.code || e.message),
    );
  }
}
