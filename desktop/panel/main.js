const $=id=>document.getElementById(id);
const key=location.hash.slice(1)||sessionStorage.getItem('session');
if(key)sessionStorage.setItem('session',key);
history.replaceState(null,'','/');
const dialog=document.querySelector('dialog'), fields=$('fields');
const modes={easytier:'EasyTier · P2P 直连',direct:'局域网直连',static:'WireGuard 手动配对',managed:'WireGuard 自动发现',tailscale:'已有 Tailscale 网络'};
let state,busy=false,reading=false;
function node(tag,text){const n=document.createElement(tag);n.textContent=text;return n}
async function api(name,body={}){
  const res=await fetch('/api/'+name,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const result=await res.json();
  if(!res.ok)throw new Error(result.error||'请从系统托盘重新打开控制台。');
  return result;
}
function note(text,error=false){
  $('alert').hidden=!text;$('alert').classList.toggle('error',error);$('alert').textContent=text;
}
function badge(id,ready,text){$(id).textContent=text;$(id).classList.toggle('ready',!!ready)}
function render(){
  const {net,options,out,incoming:s,download:d}=state;
  for(const id of ['cloud','webssh']){
    $(id).hidden=!options.origin;
    if(options.origin)$(id).href=options.origin+'/console/';
    else $(id).removeAttribute('href');
  }
  $('device').textContent=net.name;
  $('owner').textContent=(net.owner?net.owner+'  ·  ':'')+(net.origin||options.origin);
  $('light').classList.toggle('ready',net.online);
  $('online').textContent=net.online?'Tailscale 已连接':net.joining?'等待管理页审批':'Tailscale 未连接';
  $('ip').textContent=net.ip||'未分配';$('ip').disabled=!net.ip;
  badge('netBadge',net.online,net.online?'已连接':net.state==='missing'?'未安装':net.joining?'待审批':'未连接');
  $('netText').textContent=net.state==='missing'?'安装包已包含组网服务和虚拟网卡，首次安装需要管理员权限。':
    net.joinError||(net.joining?'请在组网管理页核对本机设备名并批准入网。':(net.managed?'使用内置组网服务。':'使用已有 Tailscale 服务。')+
      (net.online?`同组共有 ${net.peers.filter(p=>p.online).length} 台其他设备在线。`:'连接后在组网管理页批准本机入网。'));
  $('toggleNet').textContent=net.online?'断开网络':net.state==='missing'?'安装组网服务':net.state==='stopped'?'启动服务':net.joining?'取消入网':'连接网络';
  $('toggleNet').disabled=busy||net.state==='unknown';
  badge('clientBadge',out.auto,out.auto?'自动取证':!state.client?'未安装':'未启用');
  $('clientText').textContent=out.auto?'已启用 SSH 自动取证，登录时按账号同步授权。':'使用系统 SSH 登录其他设备，首次使用需登记本机公钥。';
  const trust=s.trust&&s.sshd==='running';
  badge('serverBadge',trust,trust?'已配置 CA':s.sshd==='running'?'服务运行中':s.sshd==='missing'?'未安装':'未启动');
  $('serverText').textContent=trust?`已检测到 OpenSSH 的 CA 配置${s.scope?'，账号 '+s.scope:''}。登录权限由组网管理页分配。`:'让指定账号接受网页及其他设备的 SSH 证书。';
  const pending=d?.role==='agent'&&!d.registered;
  badge('downloadBadge',d&&!pending,d?d.role==='coordinator'?'汇聚中':pending?'等待汇聚机':'协作中':'未启动');
  $('downloadText').textContent=d?`${modes[d.mode]} · ${d.url} · ${d.active} 个活动任务`:state.downloadError||'可使用 EasyTier 直连和 QUIC 加速，无需安装系统虚拟网卡。';
  $('downloadButton').textContent=d?'管理下载':'配置并启动';
  $('count').textContent=String(net.peers.length);
  $('peers').replaceChildren();
  for(const p of net.peers){
    const line=node('div','');line.className='peer';
    const path={direct:'直连',peer:'设备中继',derp:'DERP 中继 · '+p.region}[p.path];
    const status=node('b',p.online?(path||'在线 · 路径待确认'):'离线');
    status.classList.toggle('ready',p.online&&p.path==='direct');
    line.append(node('strong',p.name),node('code',p.ip||'—'),status);$('peers').append(line);
  }
  if(!net.peers.length)$('peers').textContent=net.online?'暂无其他设备。把这份 ZIP 复制到另一台电脑，加入同一用户的网络后就能在这里看到它。':'连接虚拟网络后，这里会列出同组设备。';
  $('stamp').textContent='更新于 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
}
async function refresh(){
  if(reading)return;
  reading=true;
  try{state=await api('state');render()}
  catch(e){note(e.message,true)}
  finally{reading=false}
}
async function perform(action,body={},success='已完成。'){
  if(busy)return;
  busy=true;$('problem').textContent='';note('');
  const waiting=dialog.open;
  if(waiting)$('problem').textContent=action==='download'?'正在启动下载节点…':'正在处理，请留意 Windows 的确认窗口…';
  else note('正在处理…');
  try{
    const result=await api(action,body);
    if(dialog.open)dialog.close();
    if(action==='quit'){
      document.body.replaceChildren(node('main','控制台已退出，可以关闭此标签页。'));clearInterval(timer);return;
    }
    note(result.message||success);
  }catch(e){if(dialog.open)$('problem').textContent=e.message;else note(e.message,true)}
  finally{busy=false;if(action!=='quit')await refresh()}
}
function begin(title){
  $('dialogTitle').textContent=title;$('problem').textContent='';fields.replaceChildren();
  if(!dialog.open)dialog.showModal();
}
function add(text,tag='p'){const n=node(tag,text);fields.append(n);return n}
function input(label,value='',type='text'){
  const l=add(label,'label'),ctrl=node(type==='textarea'?'textarea':'input','');
  if(type==='textarea')ctrl.rows=3;else ctrl.type=type;
  ctrl.value=value;ctrl.autocomplete='off';l.append(ctrl);return ctrl;
}
function button(label,fn,cls='primary'){
  const b=node('button',label);
  b.className=cls;b.onclick=async()=>{
    if(busy)return;
    try{await fn()}catch(e){$('problem').textContent=e.message}
  };
  return b;
}
function actions(...buttons){const row=add('','div');row.className='actions';row.append(...buttons)}
function link(label,url=state.options.origin&&state.options.origin+'/console/'){
  if(!url)return button('设置组网地址',()=>views.network(),'');
  const a=node('a',label+' ↗');a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a;
}
const views={
  network(){
    begin('虚拟网络');
    const {options,net}=state;
    const origin=input('Headscale 地址',options.origin,'url');
    origin.disabled=net.online||net.joining;
    add(net.online?'切换服务器前需先断开网络。当前设备身份由组网服务保存。':'安装并连接后，打开管理页审批设备，选择与其他电脑相同的用户。');
    if(!origin.disabled)actions(button('保存地址',()=>perform('settings',{origin:origin.value.trim()})));
    actions(link('打开组网管理'));
    if(net.managed){
      add('内置服务首次入网时启用无人值守，退出控制台或注销 Windows 后可保持连接。');
      add('移除内置服务会断开虚拟网络。保留本地身份文件和安装目录。');
      actions(button('移除内置服务',()=>{if(confirm('确认移除本工具安装的组网服务？'))return perform('remove')},'danger'));
    }
  },
  client(){
    begin('连接其他电脑');
    if(!state.client){
      add('需要安装 Windows OpenSSH 客户端。');
      actions(button('安装 OpenSSH 客户端',()=>perform('client')));return;
    }
    if(state.out.fingerprint){
      add('来源公钥指纹');add(state.out.fingerprint,'code');
      if(state.out.origin)add(state.out.origin);
    }
    if(state.out.auto)actions(button('暂停自动取证',()=>perform('auto',{enabled:false}),''));
    else if(state.out.fingerprint)actions(button('恢复自动取证',()=>perform('auto',{enabled:true})));
    add('在组网管理页打开「SSH 授权 → 安装 SSH 客户端」，选择本机并生成安装命令。粘贴到下方即可提取安装码。');
    const code=input('一次性安装命令或安装码','','textarea');
    actions(button('登记并启用',()=>perform('enroll',{code:code.value})),link('获取安装码'));
    add('提交后在管理页核对指纹并批准，再添加目标账号授权。');
  },
  async targets(){
    begin('获准登录的账号');
    add('已同步到本机的登录命令。只在登录时申请对应的 5 分钟证书。');
    if(!state.out.matches.length)add('尚无已同步的目标账号。');
    for(const item of state.out.matches)add('ssh '+item,'code');
    actions(button('同步授权',async()=>{
      await api('sync');await refresh();if(dialog.open)views.targets();
    }),link('管理授权'));
  },
  server(){
    begin('允许远程登录');
    const server=state.incoming;
    if(server.sshd!=='running'){
      add('需要管理员权限来安装或启动 Windows OpenSSH Server。安装可能使用 Windows 更新，并启用系统的 SSH 防火墙规则。');
      actions(button('安装并启动 OpenSSH',()=>perform('openssh')));return;
    }
    if(server.trust){
      add(`OpenSSH 已配置 CA 信任${server.scope?'，账号 '+server.scope:''}。在管理页选择 Web SSH 或指定来源设备授权。`);
      if(server.fingerprint)add(server.fingerprint,'code');
      if(server.managed)actions(button('移除本工具配置的信任',()=>{if(confirm('将备份配置并重启 OpenSSH，继续吗？'))return perform('untrust')},'danger'));
      else add('此信任由外部配置管理，控制台将保留原配置。');
      actions(link('管理 SSH 授权'));return;
    }
    add('在管理页为本机创建目标 CA，复制该设备的 CA 公钥。请核对目标设备，避免粘贴其他机器的公钥。');
    const account=input('允许登录的本机账号',state.account),key=input('目标 CA 公钥','','textarea');
    key.placeholder='ssh-ed25519 AAAA…';
    add('仅信任虚拟网段中对此账号签发的证书。应用时会备份配置并重启 sshd，可能影响已有连接。');
    actions(button('应用并重启',()=>perform('trust',{account:account.value.trim(),key:key.value.trim()})),link('获取 CA 公钥'));
  },
  downloads(){
    begin('分布式下载');
    const d=state.download,o=state.options;
    if(d){
      add(modes[d.mode],'strong');
      add(d.role==='coordinator'?'本机是汇聚节点。协作设备需要填写下面的地址和下载令牌。':'本机是协作节点，汇聚机地址为 '+d.peer);
      add(d.url,'code');
      if(d.mesh){
        add(`QUIC Proxy ${d.mesh.quic?'已开启':'已关闭'} · ${d.mesh.seedOnline?'引导节点已连接':'未连接独立引导节点'} · 禁止服务器中继`);
        if(!d.mesh.peers.length)add('暂未发现同组设备。');
        for(const peer of d.mesh.peers)add(`${peer.ip} · ${peer.direct?`直连 ${peer.ms} ms · 丢包 ${peer.loss}`:'已发现，等待直连'}`);
        actions(button('刷新链路',async()=>{await refresh();views.downloads()}));
      }
      if(d.role==='agent')add(d.registered?'已向汇聚机报到。':'等待连接，每 5 秒重试。持续无法连接时请核对地址、令牌和网络。');
      if(d.role==='coordinator')actions(link('打开下载面板',d.localURL),button('复制下载令牌',async()=>{
        const {token}=await api('token');await navigator.clipboard.writeText(token);add('已复制。请仅分享给可信的协作节点。');
      },''));
      actions(button('停止下载节点',()=>{if(confirm('停止后本机将暂停参与下载。继续吗？'))return perform('stop')},'danger'));return;
    }
    const mode=node('select','');
    for(const [value,label] of Object.entries(modes))mode.add(new Option(label,value));
    mode.value=o.mode;add('连接方式','label').append(mode);
    const hint=add('');hint.className='hint';
    const role=node('select','');role.add(new Option('汇聚机 · 管理任务并接收文件','coordinator'));role.add(new Option('协作节点 · 帮其他电脑下载','agent'));
    role.value=o.role;add('本机角色','label').append(role);
    const address=node('select','');
    for(const a of state.addresses)address.add(new Option(`${a.ip} · ${a.local?'仅本机':a.name}`,a.ip));
    add('本机监听地址','label').append(address);
    const udp=input('本机 UDP 端口',51820,'number');
    const ip=input('本机隧道 IP');
    const seed=input('EasyTier 引导地址');
    const meshSecret=input('组网密钥 · 所有成员相同，仅本次使用','','password');
    const generate=button('生成并复制组网密钥',async()=>{
      const value=Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
      await navigator.clipboard.writeText(value);
      meshSecret.value=value;
      $('problem').textContent='已复制，请通过私密渠道发给同组设备。';
    },'');
    fields.append(generate);
    const quic=input('启用 QUIC Proxy','','checkbox');
    const pub=add('','div');pub.className='pub';
    const keyText=node('code','');
    pub.append(node('p','本机公钥 · 发给对端'),keyText,button('复制公钥',async()=>{
      await navigator.clipboard.writeText(keyText.textContent);$('problem').textContent='已复制本机公钥。';
    },''));
    const peerIP=input('对端隧道 IP'),peerKey=input('对端公钥'),endpoint=input('对端实际 IPv4 和 UDP 端口');
    endpoint.placeholder='192.168.1.20:51820';
    const control=input('Go Control 地址','','url');control.placeholder='https://control.example.com';
    const deviceID=input('设备 ID'),credential=input('设备凭证 · 仅本次使用','','password');
    const url=input('汇聚机地址');
    const token=input('下载令牌','','password');
    const port=input('本机端口',o.port,'number');
    const up=input('上传预算（Mbps）',o.up,'number'),down=input('下载预算（Mbps）',o.down,'number');
    const allow=input('允许本机从源站下载','','checkbox');allow.checked=o.allow;
    function roleFields(){
      const agent=role.value==='agent';
      url.parentElement.hidden=token.parentElement.hidden=!agent;
      if(mode.value==='easytier'){
        const prev=o.profiles.easytier;
        ip.value=prev?.ip||(agent?'10.203.0.2':'10.203.0.1');
        url.value=prev?.coordinator||'http://10.203.0.1:8787';
      }
      if(mode.value==='static'){
        const prev=o.profiles.static;
        ip.value=prev?.ip||(agent?'10.203.0.2':'10.203.0.1');
        peerIP.value=prev?.peerIP||(agent?'10.203.0.1':'10.203.0.2');
        url.value=prev?.coordinator||`http://${peerIP.value}:8787`;
      }
    }
    function visibility(){
      const m=mode.value,p=o.profiles[m]||{};
      hint.textContent={
        easytier:'使用不同虚拟 IP 和相同组网密钥（至少 24 位随机字符）。WSS 引导复用 HTTPS 443，已有 SSH 别名可填 ssh://aliyun。业务只走直连。',
        direct:'两台设备选择彼此能访问的网卡。此模式使用明文 HTTP，仅在可信局域网使用。',
        static:'双方交换公钥和实际 UDP 地址，隧道 IP 互换。仅下载程序使用此隧道，无需独立服务器。',
        managed:'使用独立的 Go Control 分发地址。两台设备使用各自的凭证加入同一组，再直接传文件。',
        tailscale:state.net.online?'使用已连接的虚拟 IP，链路可能经过中继。':'请先在「虚拟网络」中连接 Tailscale。'
      }[m];
      address.parentElement.hidden=m!=='direct';
      if(state.addresses.some(a=>a.ip===p.address))address.value=p.address;
      udp.parentElement.hidden=!['static','managed','easytier'].includes(m);udp.value=p.udp||(m==='easytier'?11010:51820);
      for(const field of [seed,meshSecret,quic])field.parentElement.hidden=m!=='easytier';
      generate.hidden=m!=='easytier';
      seed.value=p.seed||'wss://all.1663543.xyz/ictp/seed';
      meshSecret.value='';quic.checked=p.quic!==false;
      pub.hidden=m!=='static';
      for(const field of [ip,peerIP,peerKey,endpoint])field.parentElement.hidden=pub.hidden;
      if(m==='easytier')ip.parentElement.hidden=false;
      for(const field of [control,deviceID,credential])field.parentElement.hidden=m!=='managed';
      control.value=p.control||'';deviceID.value=p.deviceID||'';credential.value='';
      peerKey.value=p.peerKey||'';endpoint.value=p.endpoint||'';
      token.value='';token.placeholder=udp.parentElement.hidden?'原汇聚机可留空复用':'从汇聚机复制';
      url.value=p.coordinator||'';
      url.placeholder=`http://${m==='direct'?'192.168.1.10':m==='tailscale'?'100.64.0.2':'10.203.0.1'}:8787`;
      if(!pub.hidden&&!keyText.textContent){
        keyText.textContent='正在读取公钥…';
        api('public').then(r=>keyText.textContent=r.key).catch(e=>{keyText.textContent='';$('problem').textContent=e.message});
      }
      roleFields();
    }
    peerIP.onchange=()=>{if(role.value==='agent')url.value=`http://${peerIP.value.trim()}:8787`};
    mode.onchange=visibility;
    role.onchange=()=>{port.value=role.value==='agent'?8788:8787;roleFields()};visibility();
    actions(button('启动下载节点',async()=>{
      await perform('download',{mode:mode.value,address:address.value,udp:+udp.value,ip:ip.value.trim(),
        seed:seed.value.trim(),meshSecret:meshSecret.value,quic:quic.checked,
        peerIP:peerIP.value.trim(),peerKey:peerKey.value.trim(),endpoint:endpoint.value.trim(),
        control:control.value.trim(),deviceID:deviceID.value.trim(),credential:credential.value.trim(),
        role:role.value,coordinator:url.value.trim(),token:token.value.trim(),port:+port.value,up:+up.value,down:+down.value,allow:allow.checked});
      if(state.download)views.downloads();
    }));
  }
};
for(const b of document.querySelectorAll('[data-view]'))b.onclick=()=>{if(state&&!busy)views[b.dataset.view]()};
$('close').onclick=()=>dialog.close();
dialog.onclose=()=>{if(!dialog.open)fields.replaceChildren()};
$('refresh').onclick=()=>{note('');refresh()};
$('toggleNet').onclick=()=>{
  const n=state.net;
  if(n.online||n.joining){
    if(confirm('这会断开本机的虚拟网络，包括正在使用的远程连接。继续吗？'))perform('disconnect');
  }else if(n.state==='missing')perform('network',{},'内置服务已启动，请连接网络并审批。');
  else if(n.state==='stopped')perform('start');
  else perform('connect',{},'请在组网管理页审批新设备，连接状态会自动更新。');
};
$('ip').onclick=async()=>{await navigator.clipboard.writeText(state.net.ip);note('虚拟 IP 已复制。')};
$('folder').onclick=()=>perform('folder',{},'已打开下载目录。');
$('quit').onclick=()=>{if(!state?.download||confirm('退出将停止下载节点，保留组网和 SSH 服务。继续吗？'))perform('quit')};
const timer=setInterval(()=>{if(!document.hidden&&!busy&&!dialog.open)refresh()},12000);
refresh();
