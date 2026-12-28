'use strict';
const $=id=>document.getElementById(id);
const msg=text=>$('message').textContent=text;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let token,busy=false,version=0;
function node(tag,text='',style=''){
  const n=document.createElement(tag);n.textContent=text;n.className=style;return n;
}
function button(text,op,data){
  const b=node('button',text);
  b.onclick=()=>change(op,data);
  return b;
}
async function api(op,data={}){
  const r=await fetch('/api/'+op,{method:'POST',body:JSON.stringify(data),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+(token||'')}});
  if(!r.ok)throw Error('页面授权失效，请从组网插件重新打开。');
  const v=await r.json();
  if(v.error)throw Error(v.error);
  return v;
}
async function change(op,data){
  if(busy)return;
  busy=true;
  msg('正在处理…');
  try{
    const {task}=await api(op,data);
    for(;;){
      await wait(250);
      const reply=await api('status',{task});
      if(!reply.done)continue;
      if(op==='invite')ticket(reply.result);
      if(op==='create'||op==='join')$(op).reset();
      msg(op==='join'?'已提交，请在邀请设备上确认。':'');
      break;
    }
    await refresh();
  }catch(e){
    msg(({invalid_invitation:'邀请链接无效、已使用或已过期。',registry_unavailable:'无法连接协调服务，请检查服务地址。',request_expired:'申请已失效。'})[e.message]||e.message);
  }finally{busy=false}
}
function ticket({link,expires}){
  $('ticket').hidden=false;
  $('ticket').querySelector('input').value=link;
  $('expiry').textContent='发给要加入的设备。有效至 '+new Date(expires*1000).toLocaleTimeString()+'，收到申请后请核对设备 ID。';
}
$('close').onclick=()=>{
  $('ticket').hidden=true;
  $('ticket').querySelector('input').value='';
};
$('copy').onclick=async()=>{
  const field=$('ticket').querySelector('input');
  field.select();
  try{await navigator.clipboard.writeText(field.value);msg('已复制邀请链接。')}catch{msg('请手动复制选中内容。')}
};
function requests(data){
  const items=[];
  for(const r of data.incoming){
    const item=node('section');
    item.append(node('strong',r.name+' 申请加入 '+r.label),node('small',r.target));
    const row=node('div','','line');
    const key={network:r.network,request:r.request,target:r.target};
    row.append(button('拒绝','reject',key),button('允许加入','approve',key));
    item.append(row);items.push(item);
  }
  for(const r of data.applying)items.push(node('p',r.label+' · 等待邀请者确认'));
  $('pending').replaceChildren(...items);
}
async function card(n){
  const data={network:n.id};
  const el=node('article'),bar=node('nav'),paused=n.engine==='paused';
  const title=node('strong',n.label);
  title.append(node('small',n.id.slice(0,12)+' · '+n.members+' 台设备'));
  bar.append(title);
  if(n.invite)bar.append(button('邀请设备','invite',data));
  bar.append(button(paused?'恢复网络':'暂停网络',paused?'resume':'disconnect',data));
  el.append(bar);
  for(const d of await api('devices',data)){
    const row=node('div','','line');
    const label=node('span',d.name+(d.local?' · 本机':''));
    label.append(node('small',d.ip+'　'+d.device.slice(0,14)));
    label.title=d.device;
    row.append(label,node('span',paused?'已暂停':d.local?(n.engine==='ready'?'已就绪':n.engine):
      d.direct?'UDP 直连 · '+d.link.latency_ms+' ms':'未直连',d.direct?'live':'muted'));
    el.append(row);
  }
  return el;
}
async function refresh(){
  const run=++version;
  const [s,r]=await Promise.all([api('status'),api('requests')]);
  const nodes=await Promise.all(s.networks.map(card));
  if(version!==run)return;
  $('mine').textContent='本机 ID：'+s.device+(s.sync_error?'　同步失败：'+s.sync_error:'');
  $('groups').replaceChildren(...nodes);
  requests(r);
}
$('refresh').onclick=()=>change('sync',{});
for(const [op,key] of [['create','label'],['join','link']]){
  $(op).onsubmit=e=>{e.preventDefault();change(op,{[key]:e.target.elements[0].value.trim()})};
}
(async()=>{
  const ticket=location.hash.slice(1);history.replaceState(null,'','/');
  token=(await api('login',{ticket})).token;
  await refresh();
  setInterval(()=>{if(!busy)refresh().catch(e=>msg(e.message))},3000);
})().catch(e=>msg(e.message));