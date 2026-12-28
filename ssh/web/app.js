'use strict';
const $ = id => document.getElementById(id);
const note = text => $('note').textContent = text;
const net = $('net'), connect = $('connect'), share = $('share');
let token, selected, status, devices = [], socket, term, fit;
const messages = new Map(Object.entries({
  provider_denied:'尚未授权或授权已撤销，请检查 SSH 插件的组网权限。',
  provider_disabled:'已绑定的组网插件被禁用，请先启用它。',
  provider_missing:'找不到已绑定的组网插件。',
  provider_not_ready:'已绑定的组网插件尚未就绪，请检查其运行状态。',
  provider_incompatible:'组网能力版本不匹配，请检查提供方和授权版本。',
  provider_busy:'组网插件繁忙，请稍后重试。',
  provider_timeout:'组网插件响应超时，请检查状态后再试。',
  provider_disconnected:'组网插件连接已断开。',
  provider_rejected:'组网插件拒绝了请求。',
  stream_changed:'连接已失效，请重新选择设备并授权。',
  network_offline:'当前网络不可用，请刷新设备。',
  not_member:'该设备不在所选网络中。'
}));
const target = () => ({network:net.value, device:selected.device});

async function api(op, data={}) {
  const res = await fetch('/api/'+op, {method:'POST',
    headers:{'Content-Type':'application/json', Authorization:'Bearer '+(token||'')},
    body:JSON.stringify(data)});
  if (res.status===503) {
    const reason=await res.json().catch(()=>({}));
    throw Error(messages.get(reason.error)||'组网服务暂时不可用。');
  }
  if (!res.ok) throw Error(res.status===403 ? '链接失效，请从 SSH 插件重新打开。' :
    res.status===409 ? '无法共享，请检查已有授权或当前账户。' : '请启动组网插件并检查插件授权。');
  return res.json();
}
const run = fn => (...args) => Promise.resolve(fn(...args)).catch(e => note(e.message));
function controls() {
  connect.disabled = !socket && !selected?.direct;
  net.disabled = $('refresh').disabled = Boolean(socket);
  share.disabled = !selected || !status?.can_share ||
    status.shares.some(s => s.device===selected.device && s.network===net.value);
  for (const b of $('devices').children) b.disabled = Boolean(socket);
}
function render() {
  $('name').textContent = selected?.name || '选择远端设备';
  $('devices').replaceChildren();
  for (const d of devices) {
    const b = document.createElement('button'), detail=document.createElement('small');
    b.textContent = d.name;
    detail.textContent = d.ip + (d.direct ? ' · 直连 '+d.link.latency_ms+' ms' : ' · 未直连');
    b.append(detail);
    b.title=d.device;
    b.setAttribute('aria-pressed',d===selected);
    b.onclick=()=>{selected=d;render()};
    $('devices').append(b);
  }
  controls();
}
async function access() {
  const previous=status?.last_error;
  status = await api('status');
  if (status.last_error!==previous && messages.has(status.last_error)) note(messages.get(status.last_error));
  $('shares').replaceChildren();
  if(!status.can_share) $('rule').textContent='请用普通账户运行插件后再共享本机终端。';
  for(const s of status.shares){
    const b=document.createElement('button');
    b.textContent = (s.ready?'撤销授权 · ':'正在授权 · ')+s.device.slice(0,10);
    b.onclick=run(async()=>{await api('revoke',{network:s.network,device:s.device});await access()});
    $('shares').append(b);
  }
  controls();
}
async function load() {
  const id=net.value;
  selected=null;devices=[];render();
  if(!id) return note('请先在 network 插件创建或加入网络。');
  const list=await api('devices',{network:id});
  if(net.value!==id)return;
  devices=list.filter(d=>!d.local);
  selected=devices.find(d=>d.direct)||devices[0];
  render();
  note(devices.length?'本机设备 ID：'+list.find(d=>d.local).device.slice(0,14):'该网络还没有其他设备。');
}
async function refresh() {
  const previous=net.value;
  const rows=await api('networks').catch(err=>{
    selected=null;devices=[];net.replaceChildren();render();throw err;
  });
  net.replaceChildren(...rows.map(n=>new Option(n.label,n.id)));
  if(rows.some(n=>n.id===previous)) net.value=previous;
  await load();
  await access();
}
$('refresh').onclick=run(refresh);
net.onchange=run(load);
share.onclick=()=>{
  const t=target(), dialog=$('confirm');
  $('identity').textContent=net.selectedOptions[0].text+' / '+selected.name+' / '+selected.ip+' · '+t.device;
  $('warning').textContent='对方可用你的当前账户读写文件和运行程序。仅限一次，最长 '+status.minutes+' 分钟，可随时撤销。';
  dialog.returnValue='';
  dialog.onclose=run(async()=>{
    if(dialog.returnValue!=='yes')return;
    await api('allow',t);await access();
  });
  dialog.showModal();
};

connect.onclick=()=>{
  if(socket){socket.close();return}
  term?.dispose();
  $('empty').hidden=true;
  term=new Terminal({cursorBlink:true,scrollback:3000,fontSize:15,
    fontFamily:'Consolas, monospace',theme:{background:'#101c29',foreground:'#dce7f6'}});
  fit=new FitAddon.FitAddon();term.loadAddon(fit);term.open($('terminal'));fit.fit();
  socket=new WebSocket('ws://'+location.host+'/terminal');
  socket.binaryType='arraybuffer';
  connect.textContent='断开';connect.classList.add('live');controls();
  $('state').textContent='连接中';
  let live=false;
  const resize=()=>socket.send(JSON.stringify([term.cols,term.rows]));
  socket.onopen=()=>socket.send(JSON.stringify({token,target:target()}));
  term.onData(s=>{if(live)socket.send(new TextEncoder().encode(s))});
  term.onResize(()=>{if(live)resize()});
  socket.onmessage=({data})=>{
    if(typeof data!=='string'){term.write(new Uint8Array(data));return}
    if(messages.has(data)){note(messages.get(data));return}
    if(data==='ready'){
      live=true;resize();term.focus();
      $('state').textContent='已连接';$('state').classList.add('live');note('SSH · 已验证设备身份');
    }else if(data==='unavailable'){
      note(live?'连接已中断。':'无法连接。请确认对方已为本机授权一次，并检查直连状态。');
    }else note(data==='expired'?'已达到会话时限。':'会话已结束。');
  };
  socket.onclose=()=>{
    live=false;socket=null;connect.textContent='连接';connect.classList.remove('live');
    $('state').textContent='已断开';$('state').classList.remove('live');controls();
  };
};
new ResizeObserver(()=>fit?.fit()).observe($('terminal'));
run(async()=>{
  const ticket=location.hash.slice(1);history.replaceState(null,'','/');
  token=(await api('login',{ticket})).token;
  setInterval(run(access),3000);
  await refresh();
})();