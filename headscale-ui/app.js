const find = selector => document.querySelector(selector);
const dialog = find('dialog');
const fields = find('#fields');
const tabs = {
  nodes: ['设备名', '虚拟 IP', '所属用户', '状态', '最后在线', '操作'],
  users: ['用户名', '设备数量', '创建时间'],
  keys: ['编号', '所属用户', '类型', '有效期至', '状态', '操作']
};
const formatTime = value => value ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '—';
let session;
let data;
let view = 'nodes';
let action;
let showingKey = false;
const requestPattern = /^hskey-authreq-[a-zA-Z0-9_-]{24}$/;
let pendingRequest = '';
let pendingNode;
let retryTimer;
let inboxTimer;
let inboxVersion = 0;
let lastInbox;
const terminals = new Set();

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function logout(message = '', keepRequest = false) {
  for (const stop of terminals) stop();
  session?.controller.abort();
  clearTimeout(retryTimer);
  clearTimeout(inboxTimer);
  inboxVersion++;
  lastInbox = undefined;
  find('#requests').replaceChildren();
  find('#request-count').textContent = '…';
  find('#sync-state').textContent = '正在检查入网申请';
  pendingNode = undefined;
  session = data = action = undefined;
  dialog.close();
  fields.replaceChildren();
  find('tbody').replaceChildren();
  find('#dashboard').hidden = find('#logout').hidden = true;
  find('#login').hidden = false;
  find('#status').textContent = message;
  find('#status').className = '';
  if (!keepRequest) pendingRequest = '';
  find('#pending').hidden = !pendingRequest;
  find('#auth').reset();
  find('#filter').value = '';
  view = 'nodes';
}

async function api(path, body) {
  const current = session;
  const headers = {Authorization: `Bearer ${current.key}`};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers, body: JSON.stringify(body), cache: 'no-store', credentials: 'omit',
    redirect: 'error', mode: 'same-origin',
    signal: AbortSignal.any([current.controller.signal, AbortSignal.timeout(15000)])
  });
  if (response.status === 401 || response.status === 403) {
    if (current === session) logout('密钥无效或已过期，请重新登录。', true);
    throw new Error('请重新登录。');
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `请求失败，HTTP ${response.status}`);
  }
  return response.status === 204 ? {} : response.json();
}

function stateOf(key) {
  if (key.expiration && Date.parse(key.expiration) <= Date.now()) return '已失效';
  return key.used && !key.reusable ? '已使用' : '有效';
}

function badge(value, active) {
  const tag = element('span', value);
  tag.className = active ? 'badge up' : 'badge';
  return tag;
}

function button(text, handler) {
  const control = element('button', text);
  control.type = 'button';
  control.onclick = handler;
  return control;
}

function cells(item) {
  const owner = item.user?.name || '—';
  if (view === 'users') {
    const count = data.nodes.filter(node => node.user?.id === item.id).length;
    return [item.name, count, formatTime(item.createdAt)];
  }
  if (view === 'keys') {
    const state = stateOf(item);
    return [item.id, owner, item.reusable ? '可复用' : '一次性', formatTime(item.expiration),
      badge(state, state === '有效'), state === '有效' ? button('撤销', () => revoke(item)) : '—'];
  }
  const addresses = item.ipAddresses || [];
  const address = element('code', addresses.join(' · ') || '—');
  const controls = element('div', '');
  controls.className = 'node-actions';
  const ssh = button('Web SSH', () => openTerminal(item));
  ssh.className = 'ssh-button';
  ssh.disabled = !item.online || !addresses.length;
  if (ssh.disabled) ssh.title = '请在设备上线后刷新';
  controls.append(button('重命名', () => rename(item)), ssh);
  return [item.givenName || item.name, address, owner,
    badge(item.online ? '在线' : pendingNode?.id === item.id ? '连接中' : '离线', item.online),
    item.online ? '当前在线' : formatTime(item.lastSeen),
    controls];
}

function render() {
  const query = find('#filter').value.trim().toLowerCase();
  const body = find('tbody');
  body.replaceChildren();
  const heading = document.createElement('tr');
  for (const label of tabs[view]) heading.append(element('th', label));
  find('thead').replaceChildren(heading);
  for (const item of data[view]) {
    const row = document.createElement('tr');
    for (const value of cells(item)) {
      const cell = row.insertCell();
      cell.append(value);
    }
    if (row.textContent.toLowerCase().includes(query)) body.append(row);
  }
  const empty = find('#empty');
  empty.hidden = body.rows.length !== 0;
  empty.textContent = query ? '没有符合条件的记录' : {
    nodes: '还没有已入网设备。新的申请会自动显示在上方。',
    users: '先添加用户，再为设备生成入网密钥。',
    keys: '还没有入网密钥'
  }[view];
  find('#valid').textContent = data.keys.filter(key => stateOf(key) === '有效').length;
  find('#join').hidden = view !== 'nodes';
  find('#add').textContent = {nodes:'生成入网密钥', users:'添加用户', keys:'生成密钥'}[view];
  find('#filter').placeholder = {nodes:'搜索设备或 IP', users:'搜索用户', keys:'搜索编号或用户'}[view];
  for (const tab of document.querySelectorAll('[data-view]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.view === view));
  }
}

async function refresh() {
  const current = session;
  clearTimeout(retryTimer);
  find('#refresh').disabled = true;
  find('#status').textContent = '';
  find('#status').className = '';
  try {
    const [devices, users, keys] = await Promise.all([api('node'), api('user'), api('preauthkey')]);
    if (session !== current) return;
    data = {
      nodes: devices.nodes || [], users: users.users || [],
      keys: (keys.preAuthKeys || []).map(({id, user, reusable, expiration, used}) =>
        ({id, user, reusable, expiration, used}))
    };
    find('#updated').textContent = `更新于 ${formatTime(Date.now())}`;
    find('#online').textContent = data.nodes.filter(item => item.online).length;
    find('#total').textContent = data.nodes.length;
    find('#members').textContent = data.users.length;
    if (pendingNode) {
      const joined = data.nodes.find(node => node.id === pendingNode.id);
      if (joined?.online || Date.now() >= pendingNode.deadline) {
        find('#status').textContent = joined?.online
          ? `${joined.givenName || joined.name} 已在线　${joined.ipAddresses.join(' · ')}`
          : '设备已注册，尚未在线。请检查新设备上的 Tailscale 连接后刷新。';
        if (joined?.online) find('#status').className = 'success';
        pendingNode = undefined;
      } else {
        find('#status').textContent = '设备已注册，等待客户端连接…';
        find('#status').className = 'success';
        retryTimer = setTimeout(refresh, 1500);
      }
    }
    render();
    find('#login').hidden = true;
    find('#dashboard').hidden = find('#logout').hidden = false;
    refreshInbox();
    if (pendingRequest && !dialog.open) registerDevice(pendingRequest);
  } catch (error) {
    if (current !== session) return;
    if (!data) logout(error.message, true);
    else find('#status').textContent = `刷新失败，当前显示上次的数据。${error.message}`;
  } finally {
    find('#refresh').disabled = false;
  }
}

function edit(title, submit, handler) {
  showingKey = false;
  find('#submit').classList.remove('danger');
  fields.replaceChildren();
  find('#problem').textContent = '';
  find('#title').textContent = title;
  find('#submit').textContent = submit;
  find('#close').textContent = '取消';
  action = handler;
  dialog.showModal();
}

function input(label, name, value = '') {
  const field = document.createElement('input');
  field.id = name;
  field.value = value;
  field.required = true;
  field.pattern = '.*\\S.*';
  field.autocomplete = 'off';
  const caption = element('label', label);
  caption.htmlFor = name;
  fields.append(caption, field);
  return field;
}

function rename(node) {
  const previous = node.givenName || node.name;
  edit('重命名设备', '保存', async () => {
    const name = field.value.trim().toLowerCase();
    if (name === previous) return;
    if (data.nodes.some(other => other.id !== node.id && (other.givenName || other.name) === name)) {
      throw new Error('已有设备使用此名称，请换一个。');
    }
    try {
      await api(`node/${node.id}/rename/${encodeURIComponent(name)}`, {});
    } catch (err) {
      throw new Error(`重命名失败，请检查名称是否可用。${err.message}`);
    }
    find('#filter').value = '';
    return `已将 ${previous} 重命名为 ${name}`;
  });
  fields.append(element('p', `原主机名为 ${node.name}。此处修改组网名称和 MagicDNS 记录，虚拟 IP 保持不变。`));
  const field = input('设备名', 'device', previous);
  field.pattern = '[a-zA-Z0-9]([a-zA-Z0-9\\-]*[a-zA-Z0-9])?';
  field.maxLength = 63;
  field.title = '请使用字母、数字和中间的短横线';
  fields.append(element('small', '最多 63 个字符，字母会转为小写。'));
  field.select();
}

function openTerminal(node) {
  const current = session;
  const popup = window.open('./ssh.html', '_blank');
  if (!popup) {
    find('#status').className = '';
    find('#status').textContent = '请允许当前站点打开新窗口后重试。';
    return;
  }
  const channel = new MessageChannel();
  const port = channel.port1;
  let issued = false;
  function stop() {
    terminals.delete(stop);
    window.removeEventListener('message', ready);
    clearInterval(watch);
    port.postMessage({type:'stop'});
    port.close();
  }
  const watch = setInterval(() => { if (popup.closed) stop(); }, 1500);
  terminals.add(stop);
  function ready(event) {
    if (event.origin !== location.origin || event.source !== popup || event.data !== 'ssh-ready') return;
    window.removeEventListener('message', ready);
    popup.postMessage({
      type:'ssh-target', name:node.givenName || node.name, addresses:node.ipAddresses,
      machineKey:node.machineKey, owners:data.users.map(({id,name}) => ({id,name}))
    }, location.origin, [channel.port2]);
  }
  window.addEventListener('message', ready);
  port.onmessage = async ({data:message}) => {
    if (message.type === 'done') return stop();
    if (message.type !== 'start' || issued || current !== session) return;
    issued = true;
    try {
      if (!data.users.some(user => String(user.id) === message.owner)) throw new Error('请选择组网身份。');
      const {node:target} = await api(`node/${node.id}`);
      if (!target?.online || !target.machineKey || target.machineKey !== node.machineKey ||
          !target.ipAddresses.some(ip => node.ipAddresses.includes(ip))) {
        throw new Error('设备已离线或身份已变更，请刷新设备列表。');
      }
      if (!terminals.has(stop) || current !== session || popup.closed) return;
      const expiration = new Date(Date.now()+120000).toISOString();
      const {preAuthKey:key} = await api('preauthkey', {
        user:message.owner, reusable:false, ephemeral:true, expiration
      });
      if (!key?.key) throw new Error('创建临时入网密钥失败。');
      if (current === session && terminals.has(stop)) port.postMessage({type:'key', value:key.key});
    } catch (error) {
      port.postMessage({type:'error', value:error.message});
    }
  };
}

function addUser() {
  edit('添加用户', '创建', () => api('user', {name: find('#user').value.trim()}));
  input('用户名', 'user').focus();
}

function revoke(key) {
  edit('撤销入网密钥', '确认撤销', () => api('preauthkey/expire', {id:key.id}));
  fields.append(element('p', `撤销后，密钥 #${key.id} 将无法注册新设备。已入网的设备仍可使用。`));
}

function ownerSelect() {
  const users = document.createElement('select');
  users.id = 'owner';
  for (const user of data.users) users.add(new Option(user.name, user.id));
  const label = element('label', '所属用户');
  label.htmlFor = users.id;
  fields.append(label, users);
  return users;
}

function describeRequest(request) {
  const parts = [request.os || '未知系统', `申请于 ${formatTime(request.createdAt)}`];
  if (request.tags?.length) parts.push(`申请标签 ${request.tags.join('、')}`);
  return parts.join(' · ');
}

function requestCard(request) {
  const card = element('div', '');
  card.className = 'application';
  const info = element('div', '');
  info.append(element('strong', request.hostname || '未命名设备'),
    element('small', describeRequest(request)), element('code', `…${request.authId.slice(-6)}`));
  const controls = element('div', '');
  controls.className = 'actions';
  const reject = button('拒绝', () => reviewRequest(request, false));
  reject.className = 'danger';
  const approve = button('允许加入', () => reviewRequest(request, true));
  approve.className = 'primary';
  controls.append(reject, approve);
  card.append(info, controls);
  return card;
}

async function refreshInbox() {
  clearTimeout(inboxTimer);
  const version = ++inboxVersion;
  if (!session || !data || document.hidden) return;
  try {
    const response = await api('auth/pending');
    if (version !== inboxVersion) return;
    const requests = response.requests;
    if (!Array.isArray(requests)) throw new Error('无法读取申请');
    const snapshot = JSON.stringify(requests);
    if (snapshot !== lastInbox) {
      find('#requests').replaceChildren(...requests.map(requestCard));
      find('#request-count').textContent = requests.length;
      lastInbox = snapshot;
    }
    find('#sync-state').textContent = requests.length ? '每 5 秒更新' : '暂无申请 · 自动更新中';
  } catch {
    if (version !== inboxVersion) return;
    lastInbox = undefined;
    find('#requests').replaceChildren();
    find('#request-count').textContent = '—';
    find('#sync-state').textContent = '暂时无法读取申请，正在重试';
  } finally {
    if (version === inboxVersion) inboxTimer = setTimeout(refreshInbox, 5000);
  }
}

async function approveDevice(authId, user) {
  const current = session;
  const result = await api('auth/register', {authId, user});
  if (session !== current) return;
  if (!result.node) throw new Error('未收到注册结果，请刷新设备列表确认。');
  view = 'nodes';
  find('#filter').value = '';
  pendingNode = {id:result.node.id, deadline:Date.now()+20000};
}

function reviewRequest(request, allow) {
  if (allow && !data.users.length) return addUser();
  const {authId} = request;
  edit(allow ? '允许设备加入' : '拒绝本次申请', allow ? '确认入网' : '确认拒绝', async () => {
    const {requests} = await api('auth/pending');
    if (!requests.some(entry => entry.authId === authId)) {
      refreshInbox();
      throw new Error('申请已过期或已处理，请关闭窗口查看最新列表。');
    }
    if (allow) await approveDevice(authId, users.selectedOptions[0].textContent);
    else await api('auth/pending/reject', {authId});
  });
  fields.append(element('p', `${request.hostname || '未命名设备'} · ${describeRequest(request)}`));
  const code = element('code', `请求尾号　${authId.slice(-6)}`);
  code.className = 'request-code';
  fields.append(code, element('p', `申请到期时间　${formatTime(request.expiresAt)}`));
  const users = allow ? ownerSelect() : null;
  if (allow) {
    const message = element('p', '设备名由申请方提供。请与新设备上注册链接的末 6 位核对，避免同名设备误入网。');
    message.className = 'request-warning';
    fields.append(message);
  } else {
    find('#submit').classList.add('danger');
  }
}

function registrationId(value) {
  const text = value.trim();
  if (requestPattern.test(text)) return text;
  const prefix = `${location.origin}/register/`;
  const id = text.slice(prefix.length);
  return text.startsWith(prefix) && requestPattern.test(id) ? id : '';
}

function registerDevice(initial = '') {
  if (!data.users.length) return addUser();
  pendingRequest = '';
  find('#pending').hidden = true;
  edit('授权设备入网', '确认入网', async () => {
    const authId = registrationId(request.value);
    if (!authId || !confirmed.checked) throw new Error('请核对新设备上的注册请求。');
    const user = users.selectedOptions[0].textContent;
    await approveDevice(authId, user).catch(error => {
      if (/not found|expired|not in cache|no pending|not exist/i.test(error.message)) {
        throw new Error('注册请求已失效或已处理。请刷新设备列表，必要时在新设备重新发起申请。');
      }
      throw error;
    });
  });
  if (!initial) {
    fields.append(element('p', '在装有 Tailscale 的新设备上运行以下命令。用手机相机扫码，或把命令输出的注册链接粘贴到下方。'));
    const command = element('code', `tailscale up --login-server=${location.origin} --qr`);
    command.className = 'join-command';
    fields.append(command);
  }
  const request = input('注册链接或请求编号', 'request', initial);
  request.placeholder = `${location.origin}/register/…`;
  request.spellcheck = false;
  request.autocapitalize = 'none';
  request.hidden = Boolean(initial);
  if (initial) {
    request.labels[0].hidden = true;
    fields.append(element('p','请与发起申请的设备核对注册链接最后一段。'));
  }
  const code = element('code', '');
  code.className = 'request-code';
  fields.append(code);
  const users = ownerSelect();
  const label = element('label', '');
  label.className = 'check';
  const confirmed = document.createElement('input');
  confirmed.type = 'checkbox';
  confirmed.required = true;
  label.append(confirmed, '我已与新设备核对上方编号，确认允许它加入私有网络。');
  fields.append(label);
  function preview() {
    const id = registrationId(request.value);
    code.hidden = !id;
    code.textContent = id;
    confirmed.checked = false;
    confirmed.disabled = !id;
    request.setCustomValidity(id ? '' : '请使用本服务器的注册链接或请求编号。');
    find('#problem').textContent = request.value && !id ? '链接无效，请核对服务器地址和完整的请求编号。' : '';
  }
  request.oninput = users.onchange = preview;
  preview();
  if (!initial) request.focus();
}

function receiveRequest() {
  if (!location.hash.startsWith('#register=')) return;
  const id = location.hash.slice('#register='.length);
  history.replaceState(null, '', location.pathname);
  if (!requestPattern.test(id)) {
    find('#status').textContent = '注册请求无效，请重新扫码。';
    return;
  }
  if (dialog.open) {
    find('#status').textContent = '请先完成当前操作，再打开注册链接。';
    return;
  }
  pendingRequest = id;
  find('#pending').textContent = `待确认的新设备 · ${id.slice(-6)}。请登录后核对完整编号。`;
  find('#pending').hidden = false;
  if (session && data) registerDevice(id);
}

function createKey() {
  if (!data.users.length) return addUser();
  edit('添加设备', '生成一次性密钥', async () => {
    const expiration = new Date(Date.now() + 15 * 60000).toISOString();
    const result = await api('preauthkey', {user:users.value, reusable:false, ephemeral:false, expiration});
    if (!session) return;
    const key = result.preAuthKey?.key;
    if (!key) throw new Error('未收到密钥。请关闭窗口，刷新密钥列表。');
    fields.replaceChildren(element('p', `在设备上将控制服务器设为 ${location.origin}，密钥有效至 ${formatTime(expiration)}，仅显示一次。`));
    const output = input('一次性入网密钥', 'result', key);
    output.readOnly = true;
    showingKey = true;
    find('#title').textContent = '设备入网';
    find('#submit').textContent = '复制密钥';
    find('#close').textContent = '完成';
    action = async () => {
      output.select();
      await navigator.clipboard.writeText(output.value);
      find('#submit').textContent = '已复制';
    };
  });
  fields.append(element('p', '密钥在 15 分钟内可使用一次，设备入网后会长期保留。'));
  const users = ownerSelect();
}

find('#editor').onsubmit = async event => {
  event.preventDefault();
  const current = action;
  const copying = showingKey;
  find('#problem').textContent = '';
  find('#submit').disabled = find('#close').disabled = true;
  try {
    const notice = await current();
    if (!showingKey) dialog.close();
    if (session && !copying) await refresh();
    if (session && typeof notice === 'string' && !find('#status').textContent) {
      find('#status').textContent = notice;
      find('#status').className = 'success';
    }
  } catch (error) {
    find('#problem').textContent = error.message;
  } finally {
    find('#submit').disabled = find('#close').disabled = false;
  }
};
dialog.oncancel = event => { if (find('#close').disabled) event.preventDefault(); };
dialog.onclose = () => {
  fields.replaceChildren();
  action = undefined;
};
find('#close').onclick = () => dialog.close();
find('#join-command').textContent = `tailscale up --login-server=${location.origin}`;
find('#copy-command').onclick = async event => {
  const control = event.currentTarget;
  try {
    await navigator.clipboard.writeText(find('#join-command').textContent);
    control.textContent = '已复制';
  } catch {
    control.textContent = '请手动复制';
  }
  setTimeout(() => { control.textContent = '复制命令'; }, 2500);
};
document.addEventListener('visibilitychange', refreshInbox);
find('#join').onclick = () => registerDevice();
find('#add').onclick = () => view === 'users' ? addUser() : createKey();
find('#auth').onsubmit = async event => {
  event.preventDefault();
  const key = find('#token').value.trim();
  find('#auth').reset();
  if (!key) return;
  session = {key, controller:new AbortController()};
  find('#auth button').disabled = true;
  await refresh();
  find('#auth button').disabled = false;
};
find('#logout').onclick = () => logout();
find('#refresh').onclick = refresh;
find('#filter').oninput = render;
for (const tab of document.querySelectorAll('[data-view]')) {
  tab.onclick = () => {
    view = tab.dataset.view;
    find('#filter').value = '';
    render();
  };
}
window.addEventListener('pagehide', () => logout());
window.addEventListener('hashchange', receiveRequest);
receiveRequest();
find('#host').textContent = location.hostname;
fetch('/health', {cache:'no-store', credentials:'omit', signal:AbortSignal.timeout(8000)})
  .then(response => response.json())
  .then(result => {
    if (result.status !== 'pass') throw new Error();
    find('#health').textContent = '服务正常';
    find('#health').className = 'up';
  }).catch(() => {find('#health').textContent = '检查失败';});
