<script lang="ts">
import type * as Rdp from "@devolutions/iron-remote-desktop-rdp";
let moduleReady: Promise<typeof Rdp> | undefined;
function load() {
  return (moduleReady ??= import("@devolutions/iron-remote-desktop-rdp").then(
    async (m) => {
      await m.init("error");
      return m;
    },
  ));
}
</script>
<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, nextTick } from "vue";
const props = defineProps<{
  session: any;
  name: string;
  api: (op: string, d: any) => Promise<any>;
}>();
const emit = defineEmits(["end"]);
const canvas = ref<HTMLCanvasElement>(),
  username = ref(""),
  password = ref(""),
  domain = ref(""),
  status = ref("正在检查目标机的远程桌面服务…"),
  fingerprint = ref(""),
  active = ref(false),
  busy = ref(false),
  failed = ref(false);
let backend: typeof Rdp.Backend;
let remote:
  | Awaited<
      ReturnType<InstanceType<typeof Rdp.Backend.SessionBuilder>["connect"]>
    >
  | undefined;
let closed = false,
  auth: any;
async function prepare() {
  failed.value = false;
  busy.value = true;
  status.value = "正在验证桌面连接…";
  try {
    auth = await props.api("desktop", { session: props.session.session });
    fingerprint.value = auth.fingerprint;
    status.value = "请使用目标电脑的系统账号和密码登录。";
  } catch (e: any) {
    failed.value = true;
    status.value = e.message;
  } finally {
    busy.value = false;
  }
}
onMounted(prepare);
onBeforeUnmount(() => {
  closed = true;
  password.value = "";
  remote?.shutdown();
});
async function login() {
  if (busy.value || !auth) return;
  busy.value = true;
  status.value = "正在登录远程桌面…";
  failed.value = false;
  try {
    const m = await load();
    if (closed) return;
    backend = m.Backend;
    const target = /^[\w.-]+$/.test(props.name) ? props.name : "ictp-device";
    const key = "rdp-cert-" + props.session.id;
    if (
      localStorage.getItem(key) &&
      localStorage.getItem(key) !== fingerprint.value &&
      !confirm("目标电脑的 RDP 证书已更改。已核对新指纹并继续吗？")
    ) {
      emit("end");
      return;
    }
    const credentials = {
      username: username.value,
      password: password.value,
      domain: domain.value || undefined,
    };
    let builder = new backend.SessionBuilder()
      .extension(m.credentialsCallback(() => credentials))
      .destination(target + ":3389")
      .proxyAddress(auth.proxy)
      .authToken(auth.token)
      .desktopSize(new backend.DesktopSize(1280, 800))
      .renderCanvas(canvas.value!)
      .setCursorStyleCallbackContext(canvas.value!)
      .setCursorStyleCallback((...args: unknown[]) => {
        const style = args.find(
          (v) => typeof v === "string" &&
            /^(default|pointer|text|wait|crosshair|move|progress|help|[a-z]+-resize)$/.test(v),
        );
        if (canvas.value)
          canvas.value.style.cursor = typeof style === "string" ? style : "default";
      })
      .extension(m.enableCredssp(true))
      .extension(m.displayControl(true));
    password.value = "";
    auth = undefined;
    remote = await builder.connect();
    if (closed) {
      remote.shutdown();
      return;
    }
    localStorage.setItem(key, fingerprint.value);
    active.value = true;
    status.value = "已连接，如出现系统登录框，请在画面中完成登录。";
    await nextTick();
    canvas.value!.focus();
    const run = remote.run();
    remote.invokeExtension(m.displayUpdates(true));
    const info = await run;
    status.value = "桌面连接已结束。" + info.reason();
    failed.value = true;
  } catch (e: any) {
    failed.value = true;
    const detail =
      typeof e?.message === "string"
        ? e.message
        : typeof e?.backtrace === "function"
          ? e.backtrace().split("\n")[0]
          : "";
    status.value = active.value
      ? "桌面连接已断开，请检查网络和目标端授权。"
      : "连接未完成，请核对目标机 RDP 登录权限、账号、密码和连接状态。" +
        detail.slice(0, 180);
  } finally {
    password.value = "";
    active.value = false;
    remote = undefined;
    busy.value = false;
    auth = undefined;
  }
}
function input(event: any) {
  if (!remote || !active.value) return;
  const t = new backend.InputTransaction();
  t.addEvent(event);
  remote.applyInputs(t);
}
function move(e: MouseEvent) {
  if (!remote) return;
  const c = canvas.value!,
    r = c.getBoundingClientRect();
  input(
    backend.DeviceEvent.mouseMove(
      Math.floor(((e.clientX - r.left) * c.width) / r.width),
      Math.floor(((e.clientY - r.top) * c.height) / r.height),
    ),
  );
}
function button(e: MouseEvent, down: boolean) {
  if (!remote) return;
  canvas.value?.focus();
  move(e);
  input(
    down
      ? backend.DeviceEvent.mouseButtonPressed(e.button)
      : backend.DeviceEvent.mouseButtonReleased(e.button),
  );
}
function wheel(e: WheelEvent) {
  if (remote)
    input(
      backend.DeviceEvent.wheelRotations(
        true,
        -e.deltaY,
        e.deltaMode as 0 | 1 | 2,
      ),
    );
}
const keys: Record<string, number> = {
  Escape: 1,
  Backspace: 14,
  Tab: 15,
  Enter: 28,
  ControlLeft: 29,
  ShiftLeft: 42,
  ShiftRight: 54,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  ControlRight: 0xe01d,
  AltRight: 0xe038,
  ArrowUp: 0xe048,
  ArrowDown: 0xe050,
  ArrowLeft: 0xe04b,
  ArrowRight: 0xe04d,
  Home: 0xe047,
  End: 0xe04f,
  Delete: 0xe053,
  Insert: 0xe052,
  PageUp: 0xe049,
  PageDown: 0xe051,
  MetaLeft: 0xe05b,
  MetaRight: 0xe05c,
  Minus: 12,
  Equal: 13,
  BracketLeft: 26,
  BracketRight: 27,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  Backslash: 43,
  Comma: 51,
  Period: 52,
  Slash: 53,
  F11: 87,
  F12: 88,
};
for (const [row, base] of [
  ["QWERTYUIOP", 16],
  ["ASDFGHJKL", 30],
  ["ZXCVBNM", 44],
] as const)
  Array.from(row).forEach((k, i) => (keys["Key" + k] = base + i));
for (let i = 0; i < 10; i++) {
  keys["Digit" + ((i + 1) % 10)] = 2 + i;
  keys["F" + (i + 1)] = 59 + i;
}
function key(e: KeyboardEvent, down: boolean) {
  if (!remote) return;
  const n = keys[e.code],
    D = backend.DeviceEvent;
  if (n) input(down ? D.keyPressed(n) : D.keyReleased(n));
  else if (e.key.length === 1)
    input(down ? D.unicodePressed(e.key) : D.unicodeReleased(e.key));
}
function release() {
  remote?.releaseAllInputs();
}
</script>
<template>
  <div class="deskbar">
    <strong>{{ name }}</strong
    ><span>{{ status }}</span
    ><button v-if="active" @click="canvas?.requestFullscreen()">全屏</button
    ><button @click="emit('end')">断开</button>
  </div>
  <form v-if="!active" @submit.prevent="login" class="desktop-auth">
    <template v-if="!failed">
      <label
        >系统账号<input
          autocomplete="username"
          required
          v-model.trim="username"
      /></label>
      <label
        >密码<input
          type="password"
          autocomplete="current-password"
          required
          v-model="password"
      /></label>
      <label>域（可选）<input v-model.trim="domain" /></label>
      <details v-if="fingerprint">
        <summary>RDP 证书指纹 · SHA-256</summary>
        <code>{{ fingerprint }}</code>
      </details>
      <button class="primary" :disabled="busy || !fingerprint">登录桌面</button>
    </template>
    <button v-else type="button" @click="prepare">重新连接</button>
    <details>
      <summary>使用系统客户端</summary>
      <code>mstsc /v:127.0.0.1:{{ session.port }}</code>
    </details>
  </form>
  <canvas
    v-show="active"
    ref="canvas"
    tabindex="0"
    width="1280"
    height="800"
    aria-label="远程桌面"
    @contextmenu.prevent
    @mousemove="move"
    @mousedown.prevent="button($event, true)"
    @mouseup.prevent="button($event, false)"
    @wheel.prevent="wheel"
    @keydown.stop.prevent="key($event, true)"
    @keyup.stop.prevent="key($event, false)"
    @blur="release"
  />
</template>
<style scoped>
.desktop-auth {
  display: grid;
  gap: 14px;
  width: min(100%, 430px);
  margin: 4px auto 22px;
}
.deskbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.deskbar span {
  flex: 1;
  min-width: 120px;
  overflow-wrap: anywhere;
}
canvas {
  display: block;
  max-width: 100%;
  max-height: 70vh;
  width: auto;
  height: auto;
  margin: auto;
  background: #101c25;
  outline: none;
}
canvas:fullscreen {
  max-height: none;
  width: 100%;
  height: 100%;
  object-fit: fill;
}
</style>
