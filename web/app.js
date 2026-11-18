const $=id => document.getElementById(id);
const esc=value => String(value ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let token=sessionStorage.getItem('ictp-token') || '', state, refreshing=false;
const names=() => Object.fromEntries((state?.nodes || []).map(n => [n.id,n.name]));
const rate=value => Number.isFinite(value) ? value.toFixed(value >= 100 ? 0:1):'—';
function bytes(value) { if (!value) return '0 B';const units=['B','KiB','MiB','GiB','TiB'];let i=0;while (value >= 1024 && i<units.length-1) {value/=1024;i++;}return `${value.toFixed(i ? 1:0)} ${units[i]}`; }
async function api(path,body,method) {
  const response=await fetch(path,{method:method || (body ? 'POST':'GET'),headers:{authorization:`Bearer ${token}`,...(body ? {'content-type':'application/json'}:{})},...(body ? {body:JSON.stringify(body)}:{})});
  const data=await response.json();if (!response.ok) {if (response.status === 401) $('login').classList.remove('hidden');throw new Error(data.error || `HTTP ${response.status}`);}return data;
}
function notice(message) {$('notice').textContent=message;$('notice').classList.toggle('hidden',!message);}
async function refresh() {
  if (!token || refreshing) return;refreshing=true;
  try {
    const source=$('source').value.trim(),sink=$('sink').value;
    state=await api(`/api/state?source=${encodeURIComponent(source)}&sink=${encodeURIComponent(sink)}`);
    $('login').classList.add('hidden');$('connection').textContent='协调节点已连接';render();
  } catch(e) {$('connection').textContent='连接中断';if (state) notice(e.message);else $('login-error').textContent=e.message;}
  finally {refreshing=false;}
}
function render() {
  const ns=state.nodes, online=ns.filter(n => n.online && n.enabled !== false), map=names();
  const selected=$('sink').value || state.homeId;
  $('sink').innerHTML=ns.map(n => `<option value="${esc(n.id)}" ${n.id === selected ? 'selected':''}>${esc(n.name)}${n.id === state.homeId ? ' · 本机':''}${n.online ? '':' · 离线'}</option>`).join('');
  $('stat-nodes').textContent=online.length;
  $('stat-directions').textContent=`${online.length*(online.length-1)} 个有向连接 · ${state.links.filter(l => l.mbps>0).length} 条测量有效`;
  const preview=state.preview;
  $('stat-rate').innerHTML=`${rate(preview.rateMbps)}<em>Mbps</em>`;$('stat-routes').textContent=preview.routes.length;
  $('stat-bytes').textContent=bytes(state.jobs.reduce((sum,j) => sum+j.receivedBytes,0));
  $('node-count').textContent=ns.length;
  $('nodes').innerHTML=ns.map(n => `<article class="node-card"><div class="node-head"><div class="avatar">${n.id === selected ? '◎':esc(n.name.slice(0,1))}</div><div class="node-title"><strong>${esc(n.name)}${n.id === state.homeId ? ' · 协调节点':''}</strong><small title="${esc(n.url)}">${esc(n.url)}</small></div><span class="status ${n.online && n.enabled !== false ? '':'offline'}">${!n.online ? '离线':n.enabled === false ? '停用':'在线'}</span></div><div class="node-budget"><span>↑ <b>${rate(n.upMbps)}</b> Mbps</span><span>↓ <b>${rate(n.downMbps)}</b> Mbps</span></div><div class="node-actions"><button class="text-button" data-action="budget" data-id="${esc(n.id)}">调整带宽</button><button class="text-button" data-action="download" data-id="${esc(n.id)}">${n.allowDownload === false ? '仅中继 / 聚合':'参与源站下载'}</button><button class="text-button" data-action="enable" data-id="${esc(n.id)}">${n.enabled === false ? '启用':'停用'}</button></div></article>`).join('');
  $('routes').innerHTML=preview.routes.length ? preview.routes.map(r => `<div class="route"><span>源站 → ${r.path.map(id => esc(map[id] || id)).join(' → ')}</span><span>${rate(r.mbps)} Mbps</span></div>`).join(''):'填写下载地址并测速后，这里会显示传输路径。';
  renderGraph(ns,preview,selected);renderJobs(map);renderMatrix(ns);
  const m=state.measurement;$('measure').disabled=m.running;$('measure').textContent=m.running ? `测速 ${m.done}/${m.total}`:'↗ 全网测速';
  $('measurement').classList.toggle('hidden',!m.running && !m.errors?.length);
  $('measurement').textContent=m.running ? `正在测量 ${m.current} · ${m.done}/${m.total}`:`最近一次测速有 ${m.errors?.length || 0} 个方向或源站不可达；请检查地址、防火墙和节点带宽设置。`;
}
function renderGraph(nodes,plan,sinkId) {
  const positions=new Map(), other=nodes.filter(n => n.id !== sinkId),mobile=window.matchMedia('(max-width:600px)').matches;
  $('graph').setAttribute('viewBox',mobile ? '0 0 360 320':'0 0 820 460');
  positions.set(sinkId,{x:mobile ? (other.length ? 267:180):(other.length && other.length<=4 ? 620:410),y:mobile ? 145:224});
  other.forEach((n,i) => {
    if (mobile) positions.set(n.id,{x:82,y:other.length===1 ? 145:52+i*200/Math.max(1,other.length-1)});
    else if (other.length<=4) positions.set(n.id,{x:190,y:other.length===1 ? 224:65+i*300/Math.max(1,other.length-1)});
    else {const angle=2*Math.PI*i/other.length-Math.PI/2;positions.set(n.id,{x:410+Math.cos(angle)*290,y:224+Math.sin(angle)*156});}
  });
  const active=new Map(plan.links.map(l => [l.from+'>'+l.to,l]));
  let svg='<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#587460"/></marker><marker id="active-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#94edb9"/></marker></defs>';
  for (const link of state.links) {
    const a=positions.get(link.from),b=positions.get(link.to);if (!a || !b || !(link.mbps>0)) continue;
    const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy),nx=dx/len,ny=dy/len;
    const sx=a.x+nx*(mobile ? 27:34),sy=a.y+ny*(mobile ? 27:34),ex=b.x-nx*(mobile ? 31:39),ey=b.y-ny*(mobile ? 31:39),cx=(sx+ex)/2-ny*24,cy=(sy+ey)/2+nx*24;
    const chosen=active.get(link.from+'>'+link.to);
    svg+=`<path d="M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}" class="edge ${chosen ? 'planned':''}" marker-end="url(#${chosen ? 'active-arrow':'arrow'})"><title>${esc(names()[link.from])} → ${esc(names()[link.to])}: ${rate(link.mbps)} Mbps</title></path>`;
    if (chosen) svg+=`<text x="${(sx+2*cx+ex)/4}" y="${(sy+2*cy+ey)/4-7}" text-anchor="middle" class="edge-label">${rate(chosen.mbps)} Mbps</text>`;
  }
  for (const node of nodes) {
    const p=positions.get(node.id);if (!p) continue;const sink=node.id === sinkId;
    svg+=`<g transform="translate(${p.x} ${p.y})" opacity="${node.online && node.enabled !== false ? 1:.45}">${sink ? `<circle r="${mobile ? 33:42}" fill="none" stroke="#94edb9" stroke-opacity=".16" stroke-width="8"/>`:''}<circle r="${mobile ? 24:31}" fill="${sink ? '#94edb9':'#1d3023'}" stroke="${sink ? '#c7f7d7':'#4c7056'}" stroke-width="1.5"/><text y="7" text-anchor="middle" font-size="${mobile ? 20:24}" fill="${sink ? '#163c25':'#b2eac2'}">${sink ? '↓':'↗'}</text><text y="${mobile ? 43:57}" class="graph-node-label">${esc(node.name.slice(0,mobile ? 12:18))}</text><text y="${mobile ? 59:74}" class="graph-node-sub">${sink ? '最终聚合节点':node.allowDownload === false ? '中继节点':'下载 / 中继节点'}</text></g>`;
  }
  $('graph').innerHTML=svg;$('graph-empty').classList.toggle('hidden',nodes.length>1);
}
function renderJobs(map) {
  const labels={queued:'等待调度',measuring:'自动测速中',running:'下载与汇聚中',waiting:'等待可用路径',verifying:'校验文件中',complete:'已完成',failed:'失败',cancelled:'已取消'};
  $('job-count').textContent=`${state.jobs.length} 个任务`;
  $('jobs').innerHTML=state.jobs.length ? [...state.jobs].reverse().map(j => `<article class="job"><div class="job-header"><div class="job-title"><strong>${esc(j.filename)}</strong><small>聚合至 ${esc(map[j.sinkId] || j.sinkId)} · ${esc(j.id.slice(0,8))}</small></div><span class="job-status">${labels[j.status] || esc(j.status)}</span>${!['complete','failed','cancelled'].includes(j.status) ? `<button class="text-button" data-cancel="${esc(j.id)}">取消</button>`:''}</div><div class="progress"><i style="width:${Math.min(100,100*j.receivedBytes/j.size)}%"></i></div><div class="job-meta"><span>${bytes(j.receivedBytes)} / ${bytes(j.size)} · ${j.completedChunks}/${j.totalChunks} 块</span><span>${j.activeChunks} 块传输中 · 规划 ${rate(j.plan?.rateMbps || 0)} Mbps</span></div>${j.error ? `<p class="job-error">${esc(j.error)}</p>`:''}${j.outputPath ? `<p class="file-path">${esc(j.outputPath)}<br>SHA-256: ${esc(j.sha256)}</p>`:''}</article>`).join(''):'<p class="empty">还没有下载任务。添加一个下载地址，让节点开始协作。</p>';
}
function renderMatrix(nodes) {
  const measured=new Map(state.links.map(l => [l.from+'>'+l.to,l]));
  $('matrix-table').innerHTML=`<table><thead><tr><th>发送端 ↓ / 接收端 →</th>${nodes.map(n => `<th>${esc(n.name)}</th>`).join('')}</tr></thead><tbody>${nodes.map(a => `<tr><th>${esc(a.name)}</th>${nodes.map(b => {
    if (a.id === b.id) return '<td class="diagonal">—</td>';
    const key=a.id+'>'+b.id,l=measured.get(key),setting=state.linkSettings[key] || {},blocked=setting.enabled === false || setting.limitMbps === 0;
    return `<td><button data-from="${esc(a.id)}" data-to="${esc(b.id)}" class="${blocked ? 'blocked':''}" title="${esc(l?.error || (l ? `最近测量 ${new Date(l.measuredAt).toLocaleTimeString()}${l.observedMbps ? `；实际 ${rate(l.observedMbps)} Mbps`:''}`:'尚未测速'))}">${blocked ? '已禁用':!l ? '待测':l.error ? '不可达':rate(l.mbps)}${!blocked && setting.limitMbps !== undefined ? ` ≤${rate(setting.limitMbps)}`:''}</button></td>`;
  }).join('')}</tr>`).join('')}</tbody></table>`;
}
$('login-form').addEventListener('submit',async e => {e.preventDefault();token=$('token').value.trim();try {await api('/api/state');sessionStorage.setItem('ictp-token',token);$('login-error').textContent='';await refresh();}catch(e) {$('login-error').textContent=e.message;}});
$('logout').addEventListener('click',() => {sessionStorage.removeItem('ictp-token');token='';$('token').value='';$('login').classList.remove('hidden');});
$('source').addEventListener('change',refresh);$('sink').addEventListener('change',refresh);
$('measure').addEventListener('click',async() => {try {await api('/api/measure',{sourceUrl:$('source').value.trim() || undefined});notice('测速已启动，将按顺序测量每个方向，避免互相争抢带宽。');await refresh();}catch(e) {notice(e.message);}});
$('download-form').addEventListener('submit',async e => {e.preventDefault();$('create-job').disabled=true;try {await api('/api/jobs',{url:$('source').value.trim(),sinkId:$('sink').value,filename:$('filename').value.trim() || undefined,chunkSize:Number($('chunk-size').value),expectedSha256:$('sha256').value.trim() || undefined});notice('任务已创建。最终文件保存在所选聚合节点，控制台会持续更新已校验的进度。');await refresh();}catch(e) {notice(e.message);}finally {$('create-job').disabled=false;}});
$('add-node').addEventListener('click',async() => {const url=prompt('输入节点的可达地址，例如 http://100.64.0.2:8788。节点必须使用相同令牌。');if (!url) return;try {await api('/api/nodes',{url:url.trim()});notice('节点已添加，请测速后查看可用路径。');await refresh();}catch(e) {notice(e.message);}});
$('nodes').addEventListener('click',async e => {
  const button=e.target.closest('[data-action]');if (!button) return;const n=state.nodes.find(n => n.id === button.dataset.id);let body;
  if (button.dataset.action === 'enable') body={enabled:n.enabled === false};
  if (button.dataset.action === 'download') body={allowDownload:n.allowDownload === false};
  if (button.dataset.action === 'budget') {const up=prompt('节点总上传预算（Mbps）',n.upMbps);if (up === null) return;const down=prompt('节点总下载预算（Mbps）',n.downMbps);if (down === null) return;body={upMbps:Number(up),downMbps:Number(down)};}
  try {await api('/api/nodes/'+encodeURIComponent(n.id),body,'PATCH');await refresh();}catch(e) {notice(e.message);}
});
$('matrix-table').addEventListener('click',async e => {const button=e.target.closest('[data-from]');if (!button) return;const from=button.dataset.from,to=button.dataset.to,setting=state.linkSettings[from+'>'+to];const value=prompt('该方向的速率上限（Mbps）。输入 0 禁用；留空恢复为测速容量。',setting?.enabled === false ? '0':setting?.limitMbps ?? '');if (value === null) return;try {await api('/api/links',{from,to,enabled:Number(value)!==0 || value.trim()==='',limitMbps:value.trim()==='' ? null:Number(value)},'PATCH');await refresh();}catch(e) {notice(e.message);}});
$('jobs').addEventListener('click',async e => {const button=e.target.closest('[data-cancel]');if (!button) return;try {await api(`/api/jobs/${button.dataset.cancel}/cancel`,{});await refresh();}catch(e) {notice(e.message);}});
window.addEventListener('resize',() => {if (state) renderGraph(state.nodes,state.preview,$('sink').value || state.homeId);});
await refresh();setInterval(refresh,2000);
