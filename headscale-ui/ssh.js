import {Terminal} from './vendor/xterm.js';
import {FitAddon} from './vendor/fit.js';

const el = id => document.getElementById(id);
const state = el('state');
let port, target, client, shell, term, observer, username, read, answer;
let certificate = false, destination, certReply;
let ready = false, started = false, finished = false;
let timer = setTimeout(() => finish('请从管理页的设备列表打开 Web SSH。'), 12000);
const panels = ['login', 'credentials', 'verify', 'terminal', 'end'];
function show(panel) {
  for (const id of panels) el(id).hidden = panel !== id;
}
function finish(reason = '') {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  observer?.disconnect();
  read = answer = certReply = null;
  el('credentials').reset();
  try { shell?.close(); } catch {}
  try { client?.logout(); } catch {}
  port?.postMessage({type:'done'});
  port?.close();
  state.className = '';
  state.textContent = '会话已结束';
  el('leave').textContent = '关闭';
  el('result').textContent = reason ? '连接已停止' : '已断开连接';
  el('message').textContent = reason || '如需再次连接，请从设备列表重新打开终端。';
  show('end');
  term?.dispose();
}
el('leave').onclick = () => finished ? window.close() : finish();
el('back').onclick = () => window.close();
window.addEventListener('pagehide', () => finish());

function prompt(kind, value, reply) {
  if (finished) return;
  if (kind === 'certificate') {
    if (!certificate || certReply) return finish('证书请求异常，请重新连接。');
    state.textContent = '正在申请 5 分钟 SSH 证书…';
    certReply = reply;
    port.postMessage({type:'certificate',public:value,ip:destination});
    return;
  }
  answer = reply;
  if (kind === 'fingerprint') {
    state.textContent = '等待确认主机身份';
    el('fingerprint').textContent = value;
    show('verify');
  } else {
    state.textContent = '等待输入远端账号密码';
    el('identity').textContent = `${username}@${target.name}`;
    show('credentials');
    el('password').focus();
  }
}
for (const id of ['verify','credentials']) {
  el(id).onsubmit = event => {
    event.preventDefault();
    if (!answer || finished) return;
    const reply = answer;
    answer = null;
    const value = id === 'verify' ? 'yes' : el('password').value;
    el('credentials').reset();
    show('');
    state.textContent = '正在验证登录…';
    reply(value);
  };
}

function connect(peer, ip) {
  started = true;
  destination = ip;
  if (certificate && peer.tailscaleSSHEnabled) return finish('该设备已开启 Tailscale SSH，虚拟 IP 的 22 端口未交给 OpenSSH。');
  clearTimeout(timer);
  timer = setTimeout(() => finish('登录超时，请重新连接。'), 120000);
  show('terminal');
  state.textContent = '正在建立 SSH 连接…';
  term = new Terminal({
    cursorBlink:true, fontSize:innerWidth < 600 ? 13 : 15, scrollback:3000,
    fontFamily:'Consolas, "Liberation Mono", monospace',
    theme:{background:'#0d1625',foreground:'#e6eeff',cursor:'#9bc1ff'}
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el('terminal'));
  fit.fit();
  term.onData(input => read?.(input));
  let failure = '';
  shell = client.ssh(ip, username, {
    rows:term.rows, cols:term.cols, timeoutSeconds:120, prompt,
    tailscaleSSH:peer.tailscaleSSHEnabled, certificate,
    setReadFn(fn) { if (!finished) read = fn; },
    writeFn(bytes) { if (!finished) term.write(bytes); },
    writeErrorFn(error) {
      if (finished) return;
      failure = peer.tailscaleSSHEnabled
        ? '请检查 Tailscale SSH 策略和远端用户名。'
        : certificate ? '证书登录失败，请检查目标账号、OpenSSH 的 CA 信任和时钟。'
          : '请检查设备上的 SSH 服务、虚拟网络访问权限和登录凭据。';
      if (/refused|timeout|deadline|timed out/i.test(error)) {
        failure = '无法连接到设备的 22 端口，请检查 SSH 服务、防火墙和虚拟网络策略。';
      }
    },
    onConnectionProgress() {},
    onConnected() {
      if (finished) return;
      clearTimeout(timer);
      show('terminal');
      state.className = 'online';
      state.textContent = `已连接 · ${certificate ? 'SSH CA' : peer.tailscaleSSHEnabled ? 'Tailscale SSH' : 'SSH'} · ${ip}`;
      term.onResize(({rows,cols}) => shell?.resize(rows,cols));
      observer = new ResizeObserver(() => fit.fit());
      observer.observe(el('terminal'));
      fit.fit();
      term.focus();
    },
    onDone() { finish(failure); }
  });
}

let map;
function tryConnect() {
  if (!ready || !map || started || finished) return;
  const peer = map.peers?.find(item => item.machineKey === target.machineKey);
  const ip = peer?.addresses.find(addr => target.addresses.includes(addr));
  if (!ip) return;
  connect(peer,ip);
}

function join(key) {
  let loginRequested = false;
  client = window.newIPN({
    authKey:key, hostname:`webssh-${crypto.randomUUID().slice(0,12)}`, controlURL:location.origin
  });
  state.textContent = '正在加入虚拟网络…';
  client.run({
    notifyState(status) {
      if (finished) return;
      if (status === 'NeedsLogin' && !loginRequested) {
        loginRequested = true;
        queueMicrotask(() => client.login());
      }
      ready = status === 'Running';
      if (ready && !started && !finished) state.textContent = '正在核对目标设备…';
      queueMicrotask(tryConnect);
    },
    notifyNetMap(payload) {
      map = JSON.parse(payload);
      queueMicrotask(tryConnect);
    },
    notifyBrowseToURL() { finish('临时入网失败，请重新登录管理页后再试。'); },
    notifyPanicRecover() { finish('浏览器网络客户端异常，请重新连接。'); }
  });
}

function updateMode(selectDefault=false) {
  const grants=target.grants.filter(g=>g.source===`web:${el('owner').value}`);
  if (selectDefault) el('user').value=grants.length===1?grants[0].user:'';
  const useCA=grants.some(g=>g.user===el('user').value.trim());
  el('login-mode').textContent=useCA
    ? 'SSH CA 免密登录 · 浏览器自动申请 5 分钟证书，私钥仅在当前窗口使用。'
    : grants.length && !el('user').value ? `已授权免密账号：${grants.map(g=>g.user).join('、')}`
      : '此账号没有网页证书授权。连接将使用目标设备的 Tailscale SSH 或 OpenSSH 密码登录。';
  el('connect').textContent=useCA?'使用 SSH CA 连接':'连接';
  return useCA;
}
el('owner').onchange=()=>updateMode(true);
el('user').oninput=()=>updateMode();
el('login').onsubmit = async event => {
  event.preventDefault();
  username = el('user').value.trim();
  if (!username || finished || el('connect').disabled) return;
  certificate = updateMode();
  el('owner').disabled = el('user').disabled = true;
  el('connect').disabled = true;
  el('leave').textContent = '断开';
  el('device').textContent = `${username}@${target.name}`;
  state.textContent = '正在加载浏览器 SSH 客户端…';
  timer = setTimeout(() => finish('连接超时。请检查网络、设备状态和访问权限。'), 90000);
  try {
    const go = new window.Go();
    const {instance} = await WebAssembly.instantiateStreaming(
      fetch('./vendor/client.wasm.gz?v=6'), go.importObject);
    if (finished) return;
    go.run(instance).finally(() => finish('浏览器网络客户端已退出。'));
    port.postMessage({type:'start', owner:el('owner').value,user:username,certificate});
  } catch {
    finish('无法加载 SSH 客户端。请使用支持 WebAssembly 的浏览器并刷新页面。');
  }
};
window.addEventListener('message', event => {
  if (port || finished || !window.opener || event.origin !== location.origin ||
      event.source !== window.opener || event.data.type !== 'ssh-target' || !event.ports.length) return;
  clearTimeout(timer);
  window.opener = null;
  port = event.ports[0];
  target = event.data;
  port.onmessage = ({data}) => {
    if (finished) return;
    if (data.type === 'error') finish(data.value);
    if (data.type === 'stop') finish('管理页已退出登录。');
    if (data.type === 'key' && !client) join(data.value);
    if (data.type === 'certificate' && certReply) {
      const reply=certReply;
      certReply=null;
      state.textContent='正在验证 SSH 证书…';
      reply(data.value);
    }
  };
  el('name').textContent = target.name;
  el('address').textContent = target.addresses.join(' · ');
  for (const user of target.owners) el('owner').add(new Option(user.name,user.id));
  if (!target.owners.length) return finish('请先创建 Headscale 用户。');
  if (target.owners.length > 1) {
    const owners=target.owners.filter(o=>target.grants.some(g=>g.source===`web:${o.id}`));
    if (owners.length===1) el('owner').value=owners[0].id;
    else el('owner').selectedIndex=-1;
  }
  updateMode(true);
  document.title = `${target.name} · Web SSH`;
  state.textContent = '连接期间请保持管理页打开';
  show('login');
  el('user').focus();
});
window.opener?.postMessage('ssh-ready',location.origin);
