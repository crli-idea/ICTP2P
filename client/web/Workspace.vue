<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick } from "vue";
import { QrcodeSvg } from "qrcode.vue";
import Scanner from "./Scanner.vue";
import Desktop from "./Desktop.vue";
import { FitAddon } from "@xterm/addon-fit";
import {
  Laptop,
  Monitor,
  Network,
  Blocks,
  ShieldCheck,
  Cable,
  Server,
  Copy,
  ChevronRight,
  Plus,
  ArrowUpRight,
  TerminalSquare,
  Globe,
  KeyRound,
  Bot,
  Download,
  Power,
  RefreshCw,
  X,
  Check,
  ArrowRight,
  Radio,
  Menu,
  Link2,
  Unplug,
  QrCode,
  Activity,
} from "lucide-vue-next";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
const fragment = location.hash.slice(1);
const handoff = fragment.startsWith("browser=")
  ? new URLSearchParams(fragment)
  : undefined;
let token = handoff ? "" : fragment || sessionStorage.getItem("panel") || "";
history.replaceState(null, "", "/");
const state = ref<any>(),
  tab = ref("device"),
  device = ref(""),
  dialog = ref(""),
  busy = ref(false),
  notice = ref(""),
  error = ref(""),
  drawer = ref(false),
  exited = ref(false);
const network = ref<any>({}),
  code = ref(""),
  grants = ref<any>({}),
  remote = ref<any>({}),
  httpPort = ref(8080),
  username = ref(""),
  useCA = ref(false),
  agents = ref<any>({}),
  terminal = ref<HTMLElement>();
const job = ref({
  role: "coordinator",
  up: 100,
  down: 300,
  allow: true,
  coordinator: "http://10.203.0.1:8787",
  token: "",
});
const pages = [
  ["device", "我的设备", Laptop],
  ["network", "虚拟网络", Network],
  ["plugins", "插件中心", Blocks],
  ["permissions", "访问权限", ShieldCheck],
  ["sessions", "当前连接", Cable],
] as const;
const icons: any = {
  "native-ssh": TerminalSquare,
  ssh: TerminalSquare,
  http: Globe,
  rdp: Monitor,
  ca: KeyRound,
  agent: Bot,
  download: Download,
};
const desc: any = {
  "native-ssh": "选择设备打开网页终端，或共享本机终端",
  ssh: "通过 OpenSSH 登录终端",
  http: "在浏览器打开指定网站",
  rdp: "在浏览器中登录远程桌面",
  ca: "为指定账号签发短期证书",
  agent: "查看 Codex 和 Claude 进程",
  download: "协作下载或汇聚文件",
};
const peer = computed(() => state.value?.peers[device.value]),
  net = computed(() => state.value?.network);
const group = ref(""),
  label = ref(""),
  invite = ref<any>(),
  update = ref<any>(),
  manual = ref(false);
const groups = computed<any[]>(() => state.value?.directory.networks || []);
const current = computed(() => groups.value.find((n) => n.id === group.value));
const pending = computed(() => state.value?.directory.incoming || []);
let updateTimer = 0;
let resize: ResizeObserver | undefined;
const sshPending = ref(false);
const caStatus = ref<any>();
const caAccounts = computed(() => [
  ...new Set(
    Object.values<any>(state.value?.peers ?? {})
      .map((p) => p.grants.ca as string)
      .filter(Boolean),
  ),
]);
const localSsh = computed(() => plugins.value.find((p) => p.id === "ssh"));
const link = (p: any) => net.value?.peers.find((item: any) => item.ip === p.ip);
const transfers = computed<any[]>(() => net.value?.automatic ? state.value?.download?.transfers || [] : []);
const incoming = (ip: string) => transfers.value.find(t => t.ip === ip)?.mode.toUpperCase();
const reason: Record<string, string> = {
  stable: "链路正常", loss: "检测到丢包", stall: "传输停顿",
  slow: "持续低速", disconnect: "连接中断",
};
const mib = (bytes: number) => (bytes / 1048576).toFixed(2);
const online = computed(() =>
  peer.value ? link(peer.value)?.direct : !!net.value,
);
const plugins = computed<any[]>(() => state.value?.plugins ?? []);
const labels = computed(() =>
  Object.fromEntries(plugins.value.map((p) => [p.id, p.name])),
);
const services = computed(() =>
  plugins.value.filter((p) => p.access === "device"),
);
const visible = computed(() =>
  peer.value
    ? services.value.filter((p) => p.id === "native-ssh" || (p.id in remote.value && p.id !== "ca"))
    : plugins.value,
);
const sshHint = "请在目标设备上开启「内置 SSH」，再到「访问权限」授权本机。双方需使用 0.3.3 或更高版本。";
const browserLink = ref("");
function shareBrowser() {
  return run(async () => {
    const { ticket } = await api("newBrowserLink");
    const params = new URLSearchParams({ browser: ticket, group: group.value });
    browserLink.value = `${location.origin}/#${params}`;
    show("在其他浏览器打开");
  });
}
let timer: number,
  toastTimer: number,
  refreshing: Promise<void> | undefined,
  term: Terminal | undefined,
  socket: WebSocket | undefined;
let fastUntil = 0, nextRefresh = 0, polling = false;
let awaitingInvite = "";
function followConnection() {
  fastUntil = Date.now() + 45_000;
  nextRefresh = Date.now() + 900;
}
async function pollPanel() {
  if (polling || refreshing || document.hidden || busy.value || exited.value ||
      update.value?.restarting || Date.now() < nextRefresh) return;
  const fast = Date.now() < fastUntil;
  const pendingJoin = state.value?.directory.applying.length;
  if (!fast) awaitingInvite = "";
  const inviting = awaitingInvite && awaitingInvite === group.value;
  const connecting = net.value && Object.values(state.value.peers).some(
    (p) => !link(p)?.direct,
  );
  polling = true;
  nextRefresh = Date.now() + (fast && (pendingJoin || inviting || connecting) ? 1000 : 5000);
  try {
    // Only a membership change needs a server sync. Link status is local.
    if (fast && (pendingJoin || inviting)) {
      try {
        await api("sync");
      } catch {
        fastUntil = 0; // fall back to the client's normal retry cadence
      }
    }
    if (!busy.value && !exited.value && !document.hidden) await refresh();
    if (inviting && pending.value.some((t: any) => t.network === awaitingInvite))
      awaitingInvite = "";
  } finally {
    polling = false;
  }
}
async function api(name: string, d: any = {}) {
  const r = await fetch("/api/" + name, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ...d, group: group.value }),
  });
  if (r.status === 403)
    throw Error(name === "redeemBrowserLink"
      ? "链接已失效或已使用。请在原浏览器重新生成一次性链接。"
      : "请从系统托盘打开控制台。要换浏览器，请在已登录的控制台点击「在其他浏览器打开」。");
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "操作失败");
  return data;
}
async function refresh() {
  if (refreshing) {
    await refreshing;
    if (!busy.value) return;
  }
  const requested = group.value;
  refreshing = api("state")
    .then(async (s) => {
      if (requested !== group.value) return;
      const accepted = state.value?.directory.applying.find((t: any) =>
        s.directory.networks.some((n: any) => n.id === t.network),
      );
      if (accepted && !dialog.value && !device.value && !busy.value) {
        group.value = accepted.network;
        s = await api("state");
        followConnection();
        tell("已加入网络");
      }
      if (
        !s.group &&
        !manual.value &&
        !s.network &&
        s.directory.networks.length
      ) {
        group.value = s.directory.networks[0].id;
        s = await api("state");
      }
      if (state.value && s.group !== state.value.group) {
        device.value = "";
        remote.value = {};
        close();
      }
      group.value = s.group;
      if (device.value && !s.peers[device.value]) {
        device.value = "";
        close();
      }
      if (
        dialog.value === "邀请设备" &&
        s.directory.incoming.some((t: any) => t.network === s.group)
      )
        close();
      state.value = s;
    })
    .catch((e) => {
      if (!exited.value) error.value = e.message;
    })
    .finally(() => {
      refreshing = undefined;
    });
  await refreshing;
}
function tell(s: string) {
  notice.value = s;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (notice.value = ""), 3500);
}
async function copy(s: string) {
  try {
    await navigator.clipboard.writeText(s);
    tell("已复制到剪贴板");
  } catch {
    error.value = "复制失败，请手动选择。";
  }
}
function close() {
  if (
    ["浏览器终端", "浏览器远程桌面"].includes(dialog.value) &&
    result.value?.session
  ) {
    api("close", { session: result.value.session }).catch(() => {});
  }
  resize?.disconnect();
  resize = undefined;
  clearTimeout(updateTimer);
  invite.value = undefined;
  browserLink.value = "";
  socket?.close();
  socket = undefined;
  term?.dispose();
  term = undefined;
  dialog.value = "";
  error.value = "";
  network.value.secret = "";
  job.value.token = "";
  code.value = "";
}
function switchNetwork(id: string) {
  return run(async () => {
    awaitingInvite = "";
    manual.value = !id;
    group.value = id;
    drawer.value = false;
    tab.value = "device";
    device.value = "";
    remote.value = {};
    close();
    await refresh();
  });
}
function enroll(op: string) {
  return run(async () => {
    const result = await api(op, {
      label: label.value.trim(),
      link: code.value,
    });
    manual.value = false;
    if (op === "create") group.value = result.network;
    close();
    label.value = "";
    drawer.value = false;
    tab.value = "device";
    await refresh();
    if (op === "join") followConnection();
    tell(op === "create" ? "网络已创建" : "已提交申请，请在邀请设备上确认");
  });
}
function showInvite() {
  return run(async () => {
    invite.value = await api("invite", { network: group.value });
    awaitingInvite = group.value;
    followConnection();
    show("邀请设备");
  });
}
function manage(op: string, id = "") {
  if (
    op === "dissolve" &&
    !confirm(`解散「${current.value.label}」？所有设备都将断开，无法撤销。`)
  )
    return;
  if (
    op === "remove" &&
    !confirm("移除这台设备并更换组网密钥？其他成员将短暂重连。")
  )
    return;
  act(
    op,
    {
      network: group.value,
      target: id,
      allow: !current.value.delegates.includes(id),
    },
    "已更新成员",
  );
}
function checkUpdate(op = "checkUpdate") {
  return run(async () => {
    if (op === "checkUpdate") {
      update.value = await api("updateStatus");
      show("软件更新");
    }
    update.value = await api(op);
    if (dialog.value === "软件更新" && update.value.downloading) {
      clearTimeout(updateTimer);
      updateTimer = window.setTimeout(() => checkUpdate("updateStatus"), 650);
    }
  });
}
function autoUpdate(enabled: boolean) {
  return run(async () => {
    const result = await api("setAutoUpdate", { enabled });
    update.value.automatic = result.automatic;
    tell(enabled ? "启动时自动安装新版" : "已关闭启动时自动更新");
  });
}
function show(name: string) {
  error.value = "";
  dialog.value = name;
}
async function run(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await fn();
  } catch (e: any) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}
function act(op: string, d: any = {}, msg = "") {
  return run(async () => {
    await api(op, d);
    close();
    if (op === "quit") {
      exited.value = true;
      clearInterval(timer);
      return;
    }
    await refresh();
    if (op === "approve" || op === "resume" || op === "connect") followConnection();
    if (msg) tell(msg);
  });
}
function connect() {
  network.value = { ...state.value.settings, secret: "" };
  if (!("epoch" in state.value.settings))
    network.value.quic = "auto";
  show("连接虚拟网络");
}
function generate() {
  network.value.secret = Array.from(
    crypto.getRandomValues(new Uint8Array(32)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  copy(network.value.secret);
}
function disconnect() {
  if (confirm("断开后，本机共享、当前连接和下载任务都会停止。继续吗？"))
    act("disconnect");
}
function navigate(name: string, id = "") {
  if (busy.value) return;
  drawer.value = false;
  tab.value = name;
  device.value = id;
  remote.value = {};
  sshPending.value = false;
  error.value = "";
  if (id && name === "device" && online.value)
    run(async () => {
      const info = await api("open", { id, plugin: "list" });
      remote.value = info.services;
      sshPending.value =
        info.sshPending || (!!info.services.ca && !info.services.ssh);
    });
}
function grant(id: string) {
  device.value = id;
  grants.value = { ...state.value.peers[id].grants };
  show("设备授权");
}
function toggleGrant(id: string, enabled: boolean) {
  if (enabled)
    grants.value[id] =
      id === "native-ssh"
        ? state.value.self.account
        : id === "ca"
          ? ""
          : "allow";
  else {
    delete grants.value[id];
    if (id === "ssh") delete grants.value.ca;
  }
}
const selected = ref<any>(),
  result = ref<any>();
function configure(p: any) {
  caStatus.value = undefined;
  selected.value = p;
  httpPort.value =
    p.active?.port ?? (p.id === "ssh" ? 22 : p.id === "rdp" ? 3389 : 8080);
  show(p.name);
}
function remoteAction(id: string) {
  if (id === "ssh") {
    username.value = remote.value.ca || "";
    useCA.value = !!remote.value.ca;
    show("登录远程设备");
    return;
  }
  openService(id);
}
function openService(plugin: string, id = device.value) {
  run(async () => {
    let account = username.value;
    if (plugin === "native-ssh") {
      const info = await api("open", { id, plugin: "list" });
      if (id === device.value) remote.value = info.services;
      account = info.services[plugin];
      if (!account) throw Error(`${state.value.peers[id].name} 尚未开放内置 SSH。${sshHint}`);
    }
    const s = await api("open", {
      id,
      plugin,
      account,
      certificate: plugin === "ssh" && useCA.value,
    });
    await refresh();
    if (plugin === "agent") {
      agents.value = s.agents;
      show("Agent 进程");
      return;
    }
    await present(s);
  });
}
async function present(s: any) {
  result.value = s;
  if (s.plugin === "rdp") {
    show("浏览器远程桌面");
  } else if (s.plugin === "ssh" || s.plugin === "native-ssh") {
    show("浏览器终端");
    await nextTick();
    term = new Terminal({
      fontSize: 14,
      cols: 86,
      rows: 24,
      cursorBlink: true,
      theme: { background: "#10272d" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(terminal.value!);
    fit.fit();
    const ws = new WebSocket("ws://" + location.host + "/terminal");
    socket = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          token,
          session: s.session,
          group: group.value,
          pty: true,
          cols: term?.cols,
          rows: term?.rows,
        }),
      );
    term.onResize(({ cols, rows }) => {
      const data = new DataView(new ArrayBuffer(4));
      data.setUint16(0, cols);
      data.setUint16(2, rows);
      if (ws.readyState === 1) ws.send(data);
    });
    resize = new ResizeObserver(() => fit.fit());
    resize.observe(terminal.value!);
    ws.onmessage = (e) => {
      if (socket === ws)
        term?.write(
          typeof e.data === "string" ? e.data : new Uint8Array(e.data),
        );
    };
    ws.onclose = () => {
      if (socket === ws) term?.writeln("\r\n连接已结束");
    };
    term.onData((data) => {
      if (ws.readyState === 1) ws.send(data);
    });
    term.focus();
  } else show("连接已建立");
}
const command = computed(() =>
  result.value?.plugin === "rdp"
    ? `mstsc /v:127.0.0.1:${result.value.port}`
    : `ssh -o HostKeyAlias=ictp-${result.value?.id} -p ${result.value?.port} ${result.value?.account}@127.0.0.1`,
);
onMounted(async () => {
  if (handoff) {
    try {
      const reply = await api("redeemBrowserLink", { ticket: handoff.get("browser") });
      token = reply.token;
      group.value = handoff.get("group") || "";
      manual.value = !group.value;
      tab.value = "plugins";
    } catch (e: any) {
      error.value = e.message;
      return;
    }
  }
  if (token) sessionStorage.setItem("panel", token);
  await refresh();
  if (state.value) {
    const watchStartup = async () => {
      const status = await api("updateStatus").catch(() => null);
      if (!status || dialog.value || exited.value) return;
      if (status.checking) {
        updateTimer = window.setTimeout(watchStartup, 900);
      } else if (status.downloading || status.error || status.restarting) {
        update.value = status;
        show("软件更新");
        checkUpdate("updateStatus");
      }
    };
    watchStartup();
  }
  nextRefresh = Date.now() + 5000;
  timer = window.setInterval(pollPanel, 1000);
});
onUnmounted(() => {
  close();
  clearInterval(timer);
});
</script>
<template>
  <div v-if="exited" class="empty">已退出 ICTP2P，可以关闭此标签页。</div>
  <div v-else-if="!state" class="empty">{{ error || "正在连接本机服务…" }}</div>
  <div
    v-else
    class="layout"
    @keydown.esc="!['浏览器终端', '浏览器远程桌面'].includes(dialog) && close()"
  >
    <aside :class="{ expanded: drawer }">
      <div class="brand">
        <svg viewBox="0 0 36 36">
          <path
            d="M5 18 18 5 31 18 18 31Z"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
          />
          <circle
            v-for="[x, y] in [
              [5, 18],
              [18, 5],
              [31, 18],
              [18, 31],
            ]"
            :cx="x"
            :cy="y"
            r="5"
          /></svg
        >ICTP2P
      </div>
      <div class="switcher">
        <label v-if="groups.length"
          >当前网络
          <select
            :value="group"
            @change="switchNetwork(($event.target as HTMLSelectElement).value)"
            :disabled="busy"
          >
            <option v-for="n in groups" :key="n.id" :value="n.id">
              {{ n.label }} · {{ n.ip }}
            </option>
            <option value="">手动配置</option>
          </select>
        </label>
        <div class="inline">
          <button @click="show('创建网络')"><Plus />创建</button>
          <button @click="show('加入网络')"><QrCode />加入</button>
        </div>
      </div>
      <nav>
        <button
          v-for="[key, text, icon] in pages"
          :class="{ current: tab === key && !peer }"
          @click="navigate(key)"
        >
          <component :is="icon" />{{ text
          }}<small v-if="key === 'sessions'">{{ state.sessions.length }}</small>
        </button>
      </nav>
      <div class="section">
        {{ current ? "网络成员" : "已配对设备"
        }}<button
          v-if="!current || current.invite"
          :title="current ? '邀请设备' : '配对设备'"
          @click="current ? showInvite() : show('配对设备')"
        >
          <Plus />
        </button>
      </div>
      <nav class="devices">
        <button
          v-for="(p, id) in state.peers"
          :class="{ current: peer === p }"
          @click="navigate('device', String(id))"
        >
          <Monitor /><span>{{ p.name }}</span
          ><i :class="{ on: link(p)?.direct }"></i>
        </button>
      </nav>
      <p v-if="!Object.keys(state.peers).length" class="hint">
        {{
          current
            ? "其他设备加入后会显示在这里。"
            : "创建或加入网络后查看设备。"
        }}
      </p>
      <div class="bottom">
        <button @click="shareBrowser"><ArrowUpRight />在其他浏览器打开</button>
        <button @click="checkUpdate()">
          <RefreshCw />检查更新 · {{ state.version }}
        </button>
        <a
          href="https://et.1663543.xyz/"
          target="_blank"
          rel="noopener noreferrer"
          ><Server />EasyTier 管理<ArrowUpRight /></a
        ><button @click="show('退出客户端')"><Power />退出客户端</button>
      </div>
    </aside>
    <main>
      <header>
        <button class="mobile" @click="drawer = !drawer"><Menu /></button
        ><strong>{{ pages.find((p) => p[0] === tab)?.[1] }}</strong
        ><span class="crumb" v-if="peer"><ChevronRight />{{ peer.name }}</span>
        <div class="grow"></div>
        <button
          class="subtle"
          title="刷新"
          @click="refresh().then(() => navigate(tab, device))"
        >
          <RefreshCw /></button
        ><button v-if="current?.invite" @click="showInvite">
          <QrCode />邀请设备
        </button>
        <button v-else @click="show('加入网络')"><QrCode />加入网络</button>
      </header>
      <div class="body">
        <p class="error" v-if="error && !dialog">{{ error }}</p>
        <p v-if="state.syncError" class="error">
          成员同步中断，正在重试。{{ state.syncError }}
        </p>
        <p v-if="current?.warning" class="error">{{ current.warning }}</p>
        <section class="request" v-for="t in pending" :key="t.request">
          <div>
            <strong>{{ t.name }} 申请加入「{{ t.label }}」</strong>
            <p>请核对申请设备指纹。入网后默认无插件权限。</p>
            <code>{{ t.target }}</code>
          </div>
          <button class="danger" @click="act('reject', t, '已拒绝申请')">
            拒绝
          </button>
          <button class="primary" @click="act('approve', t, '已允许加入')">
            允许加入
          </button>
        </section>
        <div
          class="request"
          v-for="t in state.directory.applying"
          :key="t.network"
        >
          <div>
            <strong>正在等待「{{ t.label }}」邀请方确认</strong>
            <p>本机设备指纹</p>
            <code>{{ state.self.id }}</code>
          </div>
        </div>
        <div v-if="current" class="network-name">
          <Network /><strong>{{ current.label }}</strong
          ><span
            >{{ current.ip }} · {{ current.owner ? "所有者" : "成员" }}</span
          >
        </div>
        <template v-if="tab === 'device' || tab === 'network'">
          <section class="hero">
            <svg viewBox="0 0 420 226" class="mesh" aria-hidden="true">
              <g fill="none" stroke="currentColor">
                <circle
                  v-for="r in [46, 85, 124, 163, 202]"
                  cx="240"
                  cy="116"
                  :r="r"
                  opacity=".24"
                />
                <path
                  d="M0 148 91 78 240 116 344 59 427 85 M91 78 145 -9 240 116 182 242 M240 116 354 178 427 85 M344 59 354 178 271 237"
                  opacity=".52"
                />
                <path
                  d="M91 78 240 116 344 59"
                  stroke-width="2"
                  stroke-dasharray="5 6"
                />
              </g>
              <circle
                v-for="[x, y] in [
                  [91, 78],
                  [344, 59],
                  [354, 178],
                ]"
                :cx="x"
                :cy="y"
                r="5"
                fill="currentColor"
              />
              <circle
                cx="240"
                cy="116"
                r="30"
                fill="#235953"
                stroke="currentColor"
              />
              <path
                d="M226 107h28v17h-28z M234 129h12m-6 0v-5"
                stroke="white"
                stroke-width="2"
                fill="none"
                stroke-linejoin="round"
              />
            </svg>
            <div>
              <span class="eyebrow"
                ><i :class="{ on: online }"></i
                >{{
                  peer
                    ? online
                      ? "P2P 直连"
                      : "未直连"
                    : net
                      ? "EasyTier 已启动"
                      : "网络未连接"
                }}</span
              >
              <h1>{{ peer?.name || state.self.name }}</h1>
              <p v-if="peer">{{ peer.ip }} · {{ link(peer)?.ms ?? "—" }} ms</p>
              <p v-else>
                {{ state.self.os === "windows" ? "Windows" : state.self.os }} ·
                本机　{{
                  net
                    ? net.ip
                    : current?.paused
                      ? "网络已暂停"
                      : current
                        ? "等待连接"
                        : "尚未加入虚拟网络"
                }}
              </p>
              <div class="buttons" v-if="!peer">
                <template v-if="!net && !current">
                  <button class="bright" @click="show('创建网络')">
                    <Plus />创建网络
                  </button>
                  <button @click="show('加入网络')"><QrCode />扫码加入</button>
                  <button @click="show('加入网络')">
                    <Link2 />粘贴邀请链接
                  </button>
                </template>
                <button v-else-if="!net" @click="act('resume')">
                  <Power />恢复连接
                </button>
                <button v-else @click="disconnect">
                  <Unplug />{{ current ? "暂停网络" : "断开网络" }}
                </button>
                <button
                  v-if="current"
                  class="bright"
                  @click="navigate('network')"
                >
                  管理网络
                </button>
                <button
                  v-if="net && !current"
                  class="bright"
                  @click="copy(state.self.code)"
                >
                  <Copy />复制设备名片
                </button>
                <button v-if="net && !current" @click="show('配对设备')">
                  配对设备
                </button>
              </div>
              <div v-else class="buttons">
                <button @click="grant(device)"><ShieldCheck />访问权限</button
                ><button
                  v-if="online"
                  class="bright"
                  @click="navigate('device', device)"
                >
                  重新查询
                </button>
              </div>
            </div>
          </section>
          <button
            v-if="!net && !current && !peer"
            class="text tip"
            @click="connect"
          >
            使用旧版密钥手动连接
          </button>
          <div class="stats" v-if="!peer">
            <div>
              <Radio />引导节点<strong>{{
                net?.seedOnline ? "已连接" : net ? "连接中" : "未连接"
              }}</strong>
            </div>
            <div>
              <Network />直连设备<strong
                >{{
                  net?.peers.filter((p: any) => p.direct).length || 0
                }}
                台</strong
              >
            </div>
            <div>
              <Activity />下载传输<strong>{{
                net ? (net.automatic ? "自动" : net.quic ? "QUIC" : "TCP") : "—"
              }}</strong>
            </div>
          </div>
        </template>
        <template v-if="tab === 'device' || tab === 'plugins'">
          <div class="heading">
            <h2>
              {{
                peer
                  ? "远程应用"
                  : tab === "plugins"
                    ? "内置插件"
                    : "本机插件"
              }}
            </h2>
            <span>{{
              peer
                ? "由对方授权"
                : `${plugins.filter((p) => p.active).length} / ${plugins.length} 已开启`
            }}</span>
          </div>
          <p class="bundled" v-if="tab === 'plugins'">
            以下插件已随客户端安装，按需开启。更新客户端时会一并更新。
          </p>
          <p class="error" v-if="peer && sshPending">
            目标设备尚未开启已授权的系统 OpenSSH
            插件。要免配置连接，请对方单独开启并授权「内置 SSH」。
          </p>
          <p
            class="error"
            v-if="
              !peer &&
              plugins.find((p) => p.id === 'ca')?.active &&
              !localSsh?.active
            "
          >
            本机已开启系统 OpenSSH CA，尚未开启系统 OpenSSH。<button
              @click="configure(localSsh)"
            >
              配置系统 OpenSSH
            </button>
          </p>
          <div class="cards">
            <button
              v-for="p in visible"
              :key="p.id"
              :class="['tile', p.id]"
              :disabled="p.id === 'native-ssh' && !!peer && (!online || busy)"
              @click="peer ? remoteAction(p.id) : configure(p)"
            >
              <div>
                <em><component :is="icons[p.id]" /></em>
                <small v-if="p.id === 'native-ssh'" :class="{ ok: peer ? remote[p.id] && online : p.active }">
                  {{ peer ? !online ? "未直连" : remote[p.id] ? "可连接" : "检查授权" : p.active ? "已共享本机" : "本机未共享" }}
                </small>
                <small v-else :class="{ ok: peer || p.active }">{{
                  peer ? "可连接" : p.active ? "已开启" : "未开启"
                }}</small>
              </div>
              <strong>{{ p.name }}</strong>
              <p v-if="peer && p.id === 'native-ssh'">
                {{ !online ? "请等待设备直连" : remote[p.id] ? `打开 ${remote[p.id]} 的网页终端` : "点击检查对方是否已开启并授权" }}
              </p>
              <p v-else>{{ desc[p.id] }}</p>
              <small v-if="tab === 'plugins'" class="version"
                >v{{ p.version }} ·
                {{ p.access === "device" ? "按设备授权" : "下载令牌" }}</small
              ><ChevronRight class="go" />
            </button>
          </div>
          <div v-if="peer && !Object.keys(remote).length" class="empty">
            {{
              busy
                ? "正在查询对端授权…"
                : online
                  ? "对端没有开放服务，请在目标设备上开启插件并授权。"
                  : "请确认两台设备已加入同一网络。"
            }}
          </div>
          <p class="tip" v-if="!peer">
            {{
              net
                ? "按需开启共享，并在访问权限里选择允许使用的设备。下载使用独立令牌。"
                : "先连接网络，再开启需要的插件。只访问其他设备时，无需开启本机共享。"
            }}
          </p>
        </template>
        <template v-if="tab === 'network'"
          ><div class="heading"><h2>网络中的设备</h2></div>
          <div
            v-if="current"
            v-for="(p, id) in state.peers"
            class="line member"
          >
            <Monitor /><strong>{{ p.name }}</strong
            ><code>{{ p.ip }}</code>
            <span>{{
              link(p)?.direct ? `直连 · ${link(p).ms} ms` : "未直连"
            }}</span>
            <span v-if="incoming(p.ip)">接收 · {{ incoming(p.ip) }}</span>
            <button @click="grant(String(id))">授权</button>
            <template v-if="current.owner">
              <button @click="manage('delegate', String(id))">
                {{ current.delegates.includes(id) ? "收回邀请权" : "允许邀请" }}
              </button>
              <button class="danger" @click="manage('remove', String(id))">
                移除
              </button>
            </template>
          </div>
          <div v-if="!current" v-for="p in net?.peers" class="line">
            <Monitor /><strong>{{ p.name || p.ip }}</strong
            ><code>{{ p.ip }}</code
            ><span>{{ p.direct ? `直连 · ${p.ms} ms` : "等待直连" }}</span>
            <span v-if="incoming(p.ip)">接收 · {{ incoming(p.ip) }}</span>
          </div>
          <p
            v-if="
              current ? !Object.keys(state.peers).length : !net?.peers.length
            "
            class="empty"
          >
            暂未发现其他设备。
          </p>
          <button
            v-if="current?.owner"
            class="danger"
            @click="manage('dissolve')"
          >
            解散网络
          </button>
          <p class="tip">引导地址　{{ state.settings.seed }}</p></template
        >
        <template v-if="tab === 'permissions'"
          ><div class="heading"><h2>谁可以访问本机</h2></div>
          <div class="line" v-for="(p, id) in state.peers">
            <Monitor /><strong>{{ p.name }}</strong
            ><span>{{
              Object.keys(p.grants)
                .map((k) => labels[k])
                .join("、") || "无权限"
            }}</span
            ><button @click="grant(String(id))">编辑授权</button>
          </div>
          <p v-if="!Object.keys(state.peers).length" class="empty">
            暂无其他设备。加入网络后可以分别设置权限。
          </p></template
        >
        <template v-if="tab === 'sessions'"
          ><div class="heading"><h2>本机打开的连接</h2></div>
          <div v-for="s in state.sessions" class="line">
            <component :is="icons[s.plugin]" /><strong
              >{{ state.peers[s.id]?.name }} · {{ labels[s.plugin] }}</strong
            ><code v-if="s.plugin === 'native-ssh'"
              >{{ s.account }} · 内置证书</code
            ><code v-else>127.0.0.1:{{ s.port }}</code
            ><button v-if="!s.attached" @click="present(s)">打开</button
            ><button @click="act('close', { session: s.session })">断开</button>
          </div>
          <p v-if="!state.sessions.length" class="empty">
            没有正在使用的远程连接。
          </p></template
        >
      </div>
    </main>
    <div v-if="dialog" class="overlay" @click.self="!busy && close()">
      <section
        role="dialog"
        aria-modal="true"
        :class="{
          terminal: dialog === '浏览器终端',
          desktop: dialog === '浏览器远程桌面',
        }"
      >
        <div class="heading">
          <h2>{{ dialog }}</h2>
          <button
            aria-label="关闭"
            class="subtle"
            :disabled="busy"
            @click="close"
          >
            <X />
          </button>
        </div>
        <template v-if="dialog === '创建网络'">
          <label
            >网络名称<input
              maxlength="40"
              placeholder="例如，家庭网络"
              v-model="label"
              @keyup.enter="enroll('create')"
          /></label>
          <p>本机成为网络所有者。加入的设备默认无权访问本机服务。</p>
          <button
            class="primary"
            :disabled="!label.trim() || busy"
            @click="enroll('create')"
          >
            创建并连接
          </button>
        </template>
        <template v-else-if="dialog === '加入网络'">
          <Scanner @decoded="code = $event" />
          <label
            >邀请链接<textarea
              rows="3"
              v-model.trim="code"
              placeholder="粘贴另一台设备生成的完整链接"
            ></textarea>
          </label>
          <button
            class="primary"
            :disabled="!code || busy"
            @click="enroll('join')"
          >
            申请加入
          </button>
        </template>
        <template v-else-if="dialog === '邀请设备' && invite">
          <strong>{{ current.label }}</strong>
          <QrcodeSvg
            class="qr"
            :value="invite.link"
            :size="264"
            :margin="4"
            level="M"
          />
          <p>
            在另一台设备上选择「扫码加入」。二维码仅可使用一次，{{
              new Date(invite.expires * 1000).toLocaleTimeString()
            }}
            到期。
          </p>
          <details>
            <summary>查看邀请链接</summary>
            <code>{{ invite.link }}</code>
          </details>
          <button class="primary" @click="copy(invite.link)">
            <Copy />复制邀请链接
          </button>
          <button @click="close">返回等待确认</button>
        </template>
        <template v-else-if="dialog === '软件更新'">
          <strong>当前版本 {{ state.version }}</strong>
          <label v-if="update?.portable" class="inline">
            <input type="checkbox" :checked="update.automatic" :disabled="busy || update.downloading || update.restarting"
              @change="autoUpdate(($event.target as HTMLInputElement).checked)" />
            启动时自动更新
          </label>
          <p>
            更新来源 ·
            <a
              href="https://github.com/crli-idea/ICTP2P/releases"
              target="_blank"
              rel="noopener noreferrer"
              >GitHub Releases</a
            >
          </p>
          <template v-if="update?.version">
            <p>
              {{
                update.available
                  ? `发现新版本 ${update.version}`
                  : "已是最新版本"
              }}
            </p>
            <p>{{ update.notes }}</p>
            <template v-if="update.available && update.windows">
              <p v-if="update.restarting">正在重启客户端。新版控制台将自动打开，可以关闭本页。</p>
              <p v-else-if="update.preparing">校验通过，正在准备安装文件…</p>
              <template v-else-if="update.downloading">
                <p>正在下载 {{ Math.floor(100 * update.received / update.size) }}% · 校验后自动安装并重启</p>
                <progress :max="update.size" :value="update.received"></progress>
              </template>
              <p v-else-if="!update.portable">请通过 ICTP2P.exe 启动客户端以使用自动更新。</p>
              <button
                v-else
                class="primary"
                :disabled="busy"
                @click="checkUpdate('installUpdate')"
              >
                更新并重启 ·
                {{ (update.size / 1048576).toFixed(1) }} MiB
              </button>
              <p v-if="!update.restarting">更新会中断当前会话和下载，保留设备身份、网络与授权。重启后自动打开控制台。</p>
              <p v-if="update.error" class="error">{{ update.error }}</p>
            </template>
          </template>
        </template>
        <template v-else-if="dialog === '连接虚拟网络'">
          <label>本机虚拟 IP<input v-model.trim="network.ip" /></label>
          <p>使用 10.203.0.1 至 10.203.0.253，每台设备选不同地址。</p>
          <label
            >组网密钥<input
              type="password"
              v-model="network.secret"
              placeholder="同一网络使用相同密钥，至少 24 位"
          /></label>
          <button class="text" @click="generate">
            <Copy />生成并复制新密钥
          </button>
          <details>
            <summary>高级网络设置</summary>
            <label>引导地址<input v-model.trim="network.seed" /></label>
            <div class="inline">
              <label
                >UDP 端口<input
                  type="number"
                  v-model.number="network.udp" /></label
              ><label
                >插件入口<input
                  type="number"
                  v-model.number="network.pluginPort" /></label
              ><label
                >下载端口<input type="number" v-model.number="network.port"
              /></label>
            </div>
            <label>传输策略
              <select v-model="network.quic">
                <option value="auto">自动 · 仅下载按链路切换</option>
                <option :value="false">TCP · 关闭 QUIC 代理</option>
                <option :value="true">QUIC · 启用全网代理</option>
              </select>
            </label>
          </details>
          <button
            class="primary"
            @click="act('connect', network, '网络已启动')"
          >
            连接网络<ArrowRight />
          </button>
        </template>
        <template v-else-if="dialog === '配对设备'"
          ><p>
            两端分别复制本机名片，发送给对方并互相导入。请核对指纹。配对不会自动授予访问权限。
          </p>
          <label
            >我的设备指纹<code>{{ state.self.id }}</code></label
          ><button @click="copy(state.self.code)"><Copy />复制本机名片</button
          ><label
            >对方的设备名片<textarea
              rows="3"
              v-model.trim="code"
              placeholder="ictp1.…"
            ></textarea></label
          ><button
            class="primary"
            @click="
              act('pair', { code }, '设备名片已保存，请在访问权限中核对指纹。')
            "
          >
            导入名片
          </button></template
        >
        <template v-else-if="dialog === '设备授权'"
          ><strong>{{ peer.name }} · {{ peer.ip }}</strong
          ><code>{{ device }}</code>
          <p>选择允许它在本机使用的服务。共享插件也需要开启。</p>
          <div v-for="p in services" :key="p.id">
            <label class="check"
              ><input
                type="checkbox"
                :checked="p.id in grants"
                :disabled="p.id === 'native-ssh' && !state.self.account"
                @change="
                  toggleGrant(p.id, ($event.target as HTMLInputElement).checked)
                "
              />{{ p.name }} · {{ p.action }}</label
            >
            <p v-if="p.id === 'native-ssh' && 'native-ssh' in grants">
              允许 {{ peer.name }} 以本机账号
              {{
                state.self.account
              }}
              运行命令、读写该账号可访问的文件。连接时自动验证设备并签发证书。
            </p>
            <label v-if="p.id === 'ca' && 'ca' in grants"
              >允许签证的本机账号<input v-model.trim="grants.ca"
            /></label>
          </div>
          <p>系统 OpenSSH 单独验证登录账号和密码或证书。</p>
          <button
            class="primary"
            @click="act('grant', { id: device, grants }, '已更新授权')"
          >
            保存授权</button
          ><button
            v-if="!current"
            class="danger"
            @click="act('forget', { id: device })"
          >
            移除配对
          </button></template
        >
        <template v-else-if="dialog === '分布式下载'">
          <template v-if="state.download"
            ><strong>{{
              state.download.role === "coordinator"
                ? "汇聚机"
                : state.download.registered
                  ? "协作中"
                  : "等待汇聚机"
            }}</strong
            ><code>{{ state.download.address }}</code
            ><p v-if="net?.automatic && !transfers.length">自动选择传输方式，等待对端测速或发送文件。</p>
            <p v-for="t in transfers" :key="t.ip">
              <strong>{{ t.ip }} → 本机 · {{ t.mode.toUpperCase() }}</strong><br />
              {{ reason[t.reason] }} · 切换 {{ t.switches }} 次
              <template v-if="t.resumed"> · 上次从 {{ t.resumed.toLocaleString() }} 字节续传</template><br />
              累计接收（含测速）：TCP {{ mib(t.tcpBytes) }} MiB · QUIC {{ mib(t.quicBytes) }} MiB
            </p>
            <template v-if="state.download.role === 'coordinator'"
              ><button
                @click="run(async () => copy((await api('token')).token))"
              >
                复制下载令牌</button
              ><a
                :href="state.download.local"
                target="_blank"
                rel="noopener noreferrer"
                >打开下载面板 ↗</a
              ></template
            ><button class="danger" @click="act('stop')">
              停止下载插件
            </button></template
          >
          <template v-else
            ><label
              >本机角色<select v-model="job.role">
                <option value="coordinator">汇聚机 · 管理任务和接收文件</option>
                <option value="agent">协作节点 · 下载并转发文件块</option>
              </select></label
            >
            <template v-if="job.role === 'agent'"
              ><label>汇聚机地址<input v-model.trim="job.coordinator" /></label
              ><label
                >下载令牌<input type="password" v-model="job.token" /></label
            ></template>
            <div class="inline">
              <label
                >上传 Mbps<input type="number" v-model.number="job.up" /></label
              ><label
                >下载 Mbps<input type="number" v-model.number="job.down"
              /></label>
            </div>
            <label class="check"
              ><input
                type="checkbox"
                v-model="job.allow"
              />允许从源站下载</label
            >
            <p>下载插件使用独立的下载令牌，持有者可以操作下载任务。</p>
            <button
              :disabled="!net"
              class="primary"
              @click="act('download', job, '下载插件已启动')"
            >
              {{ net ? "启动下载插件" : "请先连接网络" }}
            </button></template
          >
        </template>
        <template v-else-if="dialog === '登录远程设备'"
          ><label>系统账号<input v-model.trim="username" /></label
          ><label v-if="remote.ca" class="check"
            ><input type="checkbox" v-model="useCA" />申请 5
            分钟证书并打开浏览器终端</label
          >
          <p v-if="!useCA">
            在网页终端中按提示输入目标系统密码。目标 SSH 服务需要允许密码登录。
          </p>
          <p v-else>
            目标机的 SSH 服务需要信任当前网络的 CA。授权账号为 {{ remote.ca }}。
          </p>
          <button
            class="primary"
            :disabled="!username || (useCA && username !== remote.ca)"
            @click="openService('ssh')"
          >
            打开网页终端
          </button></template
        >
        <template v-else-if="dialog === '浏览器终端'"
          ><p v-if="result.plugin === 'native-ssh'">
            {{ result.account }} @ {{ state.peers[result.id]?.name }} · 内置 SSH
            · 临时证书认证
          </p>
          <div ref="terminal" class="terminalBox"></div>
          <button @click="close">结束连接</button></template
        >
        <template v-else-if="dialog === '浏览器远程桌面'">
          <Desktop
            :session="result"
            :api="api"
            :name="state.peers[result.id]?.name"
            @end="close"
          />
        </template>
        <template v-else-if="dialog === '连接已建立'"
          ><a
            v-if="result.plugin === 'http'"
            :href="`http://127.0.0.1:${result.port}/`"
            target="_blank"
            rel="noopener noreferrer"
            >在新标签页打开网页 ↗</a
          ><template v-else
            ><p>在本机终端运行</p>
            <code>{{ command }}</code
            ><button @click="copy(command)">复制命令</button></template
          ><button @click="act('close', { session: result.session })">
            结束连接
          </button></template
        >
        <template v-else-if="dialog === 'Agent 进程'"
          ><div class="line" v-for="(n, key) in agents">
            <Bot />{{ key }}<strong>{{ n }} 个进程</strong>
          </div>
          <p>仅统计同名进程，不读取会话内容。</p></template
        >
        <template v-else-if="dialog === '在其他浏览器打开'">
          <p>把一次性链接粘贴到这台电脑的另一个浏览器，打开插件中心。链接生成后 60 秒内有效，只能使用一次。</p>
          <p>打开后可管理整个本机客户端。请勿将链接发给他人。其他电脑请从各自的 ICTP2P 访问。</p>
          <button class="primary" @click="copy(browserLink)"><Copy />复制一次性链接</button>
          <input v-if="error" aria-label="一次性链接" readonly :value="browserLink" @focus="($event.target as HTMLInputElement).select()" />
          <button @click="shareBrowser"><RefreshCw />重新生成链接</button>
        </template>
        <template v-else-if="dialog === '退出客户端'"
          ><p>这将停止本次连接、共享和下载。</p>
          <button class="danger" @click="act('quit')">
            确认退出
          </button></template
        >
        <template v-else-if="selected">
          <template v-if="selected.id === 'native-ssh'">
            <strong>连接其他设备</strong>
            <p v-if="!Object.keys(state.peers).length">加入同一网络后，其他设备会显示在这里。</p>
            <button
              v-for="(target, id) in state.peers"
              :key="id"
              class="ssh-target"
              :disabled="busy || !link(target)?.direct"
              @click="openService('native-ssh', String(id))"
            >
              <Monitor />
              <span>{{ target.name }}<small>{{ target.ip }}</small></span>
              {{ link(target)?.direct ? "打开终端" : "未直连" }}
              <ChevronRight />
            </button>
            <p>连接其他设备无需开启本机共享。由对方在「访问权限」中授权本机。</p>
            <strong class="share-heading">共享本机终端</strong>
          </template>
          <p>
            {{
              (
                {
                  "native-ssh": `授权设备可以直接使用本机 ${state.self.account || ""} 账号的终端。每次连接自动签发 5 分钟 SSH 证书，无需配置系统 OpenSSH 或 22 端口。撤销授权会断开会话。`,
                  ssh: "将获准设备连接到本机 OpenSSH 服务（22）。",
                  rdp: "共享本机已有的 RDP 服务。访问端使用浏览器连接，目标系统验证登录账号。",
                  ca: "仅允许已配对且获授权的设备申请指定账号的证书。请在本机 sshd 配置中信任此 CA 公钥后使用。",
                  http: "仅共享指定的本机 HTTP 服务。请确认该页面适合分享给获准设备。",
                  agent: "允许获准设备查看 Codex 和 Claude 的同名进程数量。",
                } as any
              )[selected.id]
            }}
          </p>
          <label v-if="['http', 'ssh', 'rdp'].includes(selected.id)"
            >本机 {{ selected.id.toUpperCase() }} 端口<input
              v-model.number="httpPort"
              type="number"
              :disabled="!!selected.active"
          /></label>
          <button
            v-if="selected.id === 'agent'"
            @click="
              run(async () => {
                agents = await api('agents');
                show('Agent 进程');
              })
            "
          >
            查看本机进程
          </button>
          <template v-if="selected.active"
            ><template v-if="selected.active.publicKey"
              ><code>{{ selected.active.publicKey }}</code
              ><button @click="copy(selected.active.publicKey)">
                复制 CA 公钥
              </button>
              <p v-if="!localSsh?.active">
                系统 OpenSSH 插件未启动，此 CA 仅用于系统 OpenSSH。
              </p>
              <p v-if="!caAccounts.length">
                请先在访问权限中选择设备并授权登录账号。
              </p>
              <button
                v-for="user in caAccounts"
                @click="
                  run(async () => {
                    caStatus = await api('caStatus', { account: user });
                  })
                "
              >
                检查 {{ user }} 的 CA 信任
              </button>
              <div v-if="caStatus" :class="{ error: !caStatus.trusted }">
                {{ caStatus.account }} · 本机默认 sshd 配置（来源 127.0.0.1）<br />
                {{
                  caStatus.trusted
                    ? "已信任本网络 CA"
                    : !caStatus.pubkey
                      ? "公钥认证未开启"
                      : caStatus.configured
                        ? "已设置信任文件，但未包含本网络 CA"
                        : "未为此账号配置 TrustedUserCAKeys"
                }}
                <p v-if="!caStatus.trusted && caStatus.password">
                  可以在访问端取消勾选证书，改用系统密码登录。
                </p>
              </div>
            </template>
            <p v-if="selected.active.port">
              正在共享 127.0.0.1:{{ selected.active.port }}
            </p>
            <button
              class="danger"
              @click="act('disable', { plugin: selected.id })"
            >
              停止共享
            </button></template
          >
          <button
            v-else
            class="primary"
            :disabled="!net"
            @click="
              act(
                'enable',
                { plugin: selected.id, port: httpPort },
                '已开启，请在访问权限中指定设备',
              )
            "
          >
            {{ net ? "开启本机共享" : "请先连接网络" }}
          </button>
        </template>
        <div v-if="error" class="error">{{ error }}</div>
        <p v-if="busy">正在处理…</p>
      </section>
    </div>
    <div v-if="notice" class="toast"><Check />{{ notice }}</div>
  </div>
</template>
