// Generate the standalone, repo-native SVG/HTML architecture diagram.
// This describes a proposed WireGuard network, not an implemented feature.
import { mkdir, writeFile } from 'node:fs/promises';

const W=3040,H=2900;
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const parts=[];
const add=s=>parts.push(s);
function text(x,y,value,{size=22,color='#243b4b',weight=400,mono=false}={}){
  const lines=Array.isArray(value)?value:[value];
  add(`<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}"${mono?' class="mono"':''}>${lines.map((line,i)=>`<tspan x="${x}" dy="${i?size*1.52:0}">${escape(line)}</tspan>`).join('')}</text>`);
}
function rect(x,y,w,h,{fill='#fff',stroke='#cedbd7',radius=16,dash=''}={}){
  add(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="${fill}" stroke="${stroke}" stroke-width="2"${dash?` stroke-dasharray="${dash}"`:''}/>`);
}
function box(id,layer,x,y,w,h,title,lines,{fill='#fff',stroke='#cedbd7',tag}={}){
  add(`<g id="${id}" class="node" data-layer="${layer}"><title>${escape(title+'；'+lines.join('；'))}</title>`);
  rect(x,y,w,h,{fill,stroke});
  text(x+22,y+35,title,{size:25,weight:650});
  text(x+22,y+73,lines,{size:20,color:'#526c78'});
  if(tag)text(x+w-22-tag.length*11,y+34,tag,{size:15,color:'#5d7a71'});
  add('</g>');
}
function line(layer,d,{color='#087d68',width=5,dash='',both=false,label,at}={}){
  const marker=color==='#c47732'?'orange':color==='#426ac0'?'blue':color==='#8d55b6'?'purple':'green';
  add(`<g data-layer="${layer}" class="connection"><path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"${dash?` stroke-dasharray="${dash}"`:''} marker-end="url(#${marker})"${both?` marker-start="url(#${marker}-start)"`:''}/>`);
  if(label&&at)text(at[0],at[1],label,{size:18,color});add('</g>');
}

add(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="map-title map-description">
<title id="map-title">从源站下载到 A，再经过 WireGuard 私网传给 B 的完整网络层级图</title>
<desc id="map-description">同时展示两个独立 TCP 连接、虚拟网卡、Go Agent、WireGuard UDP 套接字、物理网卡、NAT、公网直连与另行设计的加密包中继，以及语言框架选型。全部为待实现方案与文档示例地址。</desc>
<style>.mono{font-family:Consolas,monospace}text{font-family:Inter,'Segoe UI','Microsoft YaHei',sans-serif}.faded{opacity:.13} .connection{transition:opacity .15s}.node{transition:opacity .15s}</style>
<defs>${[['green','#087d68'],['orange','#c47732'],['blue','#426ac0'],['purple','#8d55b6']].map(([id,color])=>`<marker id="${id}" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0 L12 6 L0 12Z" fill="${color}"/></marker><marker id="${id}-start" viewBox="0 0 12 12" refX="2" refY="6" markerWidth="5" markerHeight="5" orient="auto"><path d="M12 0 L0 6 L12 12Z" fill="${color}"/></marker>`).join('')}</defs>`);
rect(0,0,W,H,{fill:'#f5f8f7',stroke:'none',radius:0});
text(65,51,'ICTP2P  /  一张图看完整条数据路径',{size:31,weight:700});
text(65,86,'系统私网目标方案：WireGuard + TUN/Wintun。所有 IP、端口均为教学示例；尚未实现或部署。',{size:21,color:'#607583'});

box('origin','download',90,120,790,155,'源站 · 198.51.100.100:443',[
  'HTTP Range over HTTPS / TCP；例如取文件的某个字节范围',
  '源站返回的 TCP/TLS 连接在 A 终止，不会直接延伸到 B',
],{fill:'#fff6ed',stroke:'#e1bb94',tag:'外部服务'});
box('public-control','control',1040,120,920,155,'公网协调服务 · control.example:443',[
  '预计：TypeScript / Node.js 24 + Fastify + WebSocket + SQLite',
  '认证成员、分配 IP、签署 WireGuard 公钥绑定、交换端点与协助试连',
],{fill:'#eef3fc',stroke:'#b6c9e8',tag:'Caddy / HTTPS / WSS'});
box('destination-file','inner',2160,120,790,155,'B 的最终文件 · 磁盘',[
  '校验块摘要 → 偏移写入 .part → fsync → 最终 SHA-256',
  '完整文件验证后原子发布；断线按已提交块续传',
],{fill:'#edf7ef',stroke:'#b4d7bf'});

rect(60,370,850,1530,{fill:'#eff4f1',stroke:'#c2d3c9',radius:25});
rect(2130,370,850,1530,{fill:'#eff4f1',stroke:'#c2d3c9',radius:25});
text(90,414,'设备 A · 异地下载节点',{size:29,weight:700});
text(90,447,'虚拟 IP 10.203.0.8  /  物理网卡 IP 192.168.1.10',{size:20,color:'#617c6a'});
text(2160,414,'设备 B · 你的聚合电脑',{size:29,weight:700});
text(2160,447,'虚拟 IP 10.203.0.9  /  物理网卡 IP 192.168.50.20',{size:20,color:'#617c6a'});

rect(90,480,790,265,{fill:'#fff',stroke:'#c8d8ce'});
text(110,515,'业务程序 · 当前 JavaScript / Node.js，预计逐步迁移 TypeScript',{size:22,weight:650});
box('a-origin-socket','download',110,540,340,170,'① 源站下载 socket',[
  'TCP 本地临时端口 53124',
  '对端：源站 TCP 443',
  'TLS 解密，读出文件字节',
],{fill:'#fff6ed',stroke:'#e1bb94'});
box('a-peer-socket','inner',500,540,350,170,'② 发给 B 的新 socket',[
  'TCP 10.203.0.8:51000',
  '→ 10.203.0.9:8788',
  '另一个连接，发送文件块',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
line('inner','M450 623 H500',{width:4});
text(443,738,'内存 / 可选缓存：取出字节，再写入新的发送连接',{size:17,color:'#526c78'});
box('b-service','inner',2160,480,790,265,'B 的接收服务 · Node.js / 预计 TypeScript',[
  'TCP 监听 10.203.0.9:8788（或绑定全部允许的本地地址）',
  '收到的是 A→B 这条连接重组后的应用字节',
  '业务处理器校验任务权限与块摘要；Go 网络 Agent 不替它写最终文件',
  '文件块落盘并持久化成功后，再向 A 返回确认',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
line('inner','M2560 480 V275');
text(2580,330,'校验后写文件',{size:19,color:'#087d68'});

text(90,793,'操作系统内核：两条 TCP 路径彼此独立',{size:21,weight:650});
text(2160,793,'操作系统内核：为虚拟地址处理 TCP/IP',{size:21,weight:650});
box('a-origin-kernel','download',110,825,340,170,'源站连接的 TCP/IP',[
  '本地：192.168.1.10:53124',
  '远端：198.51.100.100:443',
  '默认路由 → 家庭路由器',
],{fill:'#fff6ed',stroke:'#e1bb94'});
box('a-inner-kernel','inner',500,825,350,170,'A→B 的内层 TCP/IP',[
  '源：10.203.0.8:51000',
  '目标：10.203.0.9:8788',
  '路由 10.203.0.0/24 → ictp0',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
box('b-inner-kernel','inner',2160,825,790,170,'B 的内核接收原始 IP 包，完成 TCP 重组',[
  '源：10.203.0.8:51000 → 本地目标：10.203.0.9:8788',
  '内核按 TCP 目标端口，把字节交给上面的监听 socket',
  '回复包地址和端口对调，按虚拟网段路由反向返回',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
line('download','M280 825 V710',{color:'#c47732'});
line('inner','M675 710 V825');
line('inner','M2560 825 V745');

box('a-tun','inner',500,1065,350,155,'虚拟网卡 ictp0',[
  'IP：10.203.0.8/32',
  'Linux TUN / Windows Wintun',
  '没有 TCP/UDP 端口；交付 IP 包',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
box('b-tun','inner',2160,1065,790,155,'虚拟网卡 ictp0 · Linux TUN / Windows Wintun',[
  '本机配置 IP：10.203.0.9/32；同时安装专属虚拟网段路由',
  'Agent 把解密得到的原始 IP 包写入 TUN，内核接着处理',
  'Agent ↔ TUN 是本机文件/驱动接口读写，不是新开一个网络端口',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
line('inner','M675 995 V1065');
line('inner','M2560 1065 V995');

box('a-go-agent','tunnel',500,1290,350,190,'组网 Agent · Go',[
  'wireguard-go：读出内层包',
  '目标 .9 → B 的 WireGuard 公钥',
  'WireGuard 加密 / 封装',
  '优先直连；失败需中继适配',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
box('b-go-agent','tunnel',2160,1290,790,190,'组网 Agent · Go + wireguard-go',[
  '用 WireGuard 会话验证数据、校验序号并解密，取得原始 IP 包',
  '检查发送者密钥及 AllowedIPs：A 只获准使用 10.203.0.8/32',
  '协议内部完成密钥与 AEAD 校验；不为每个包重新验一次成员签名',
  '去掉外层后写入 TUN；应用层任务和块校验在上方业务服务完成',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
line('inner','M675 1220 V1290');
line('inner','M2560 1290 V1220');
box('local-rpc','control',160,1120,290,240,'本机控制接口',[
  'Node.js ↔ Go Agent',
  '预计本机 HTTP/JSON',
  '127.0.0.1 随机端口',
  '鉴权、状态、端点设置',
  '不是文件数据的必经路',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
line('control','M450 1320 H500',{color:'#426ac0',width:3,dash:'8 8',both:true});
text(175,1440,['源站返回的数据沿左侧橙线','直接回到下载 socket，','不会先经过虚拟网卡。'],{size:20,color:'#a76d36'});
text(175,1570,['业务与网络 Agent 可分进程，','文件数据经内核/TUN 连接；','不是所有字节都走控制 RPC。'],{size:18,color:'#607583'});

box('a-udp-socket','tunnel',500,1555,350,135,'③ 隧道 UDP socket',[
  '本地绑定 UDP 51820（示例）',
  '内核选择源 IP 192.168.1.10',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
box('b-udp-socket','tunnel',2160,1555,790,135,'B 的内核 UDP 分发 · 隧道端口 51820（示例）',[
  '收到目标 192.168.50.20:51820 的 UDP 数据，交给 Go Agent',
  '这个端口与业务监听 TCP 8788、源站 TCP 443 不是一个端口',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
line('tunnel','M675 1480 V1555');
line('tunnel','M2560 1555 V1480');

box('a-physical','tunnel',90,1760,790,120,'A 的物理网卡 · 以太网 / Wi-Fi',[
  'IP 192.168.1.10/24；网关 192.168.1.1；发给网关的 MAC',
  '同一网卡承载多个 socket；网卡本身没有“一个专属 TCP 端口”',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
box('b-physical','tunnel',2160,1760,790,120,'B 的物理网卡 · 以太网 / Wi-Fi',[
  'IP 192.168.50.20/24；网关 192.168.50.1',
  '网卡收帧 → 内核 IP/UDP → Agent；每一跳的 MAC 不同',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
line('tunnel','M675 1690 V1760');
line('tunnel','M2560 1760 V1690');
line('download','M130 1760 V1028 H280 V995',{color:'#c47732'});

box('a-router','tunnel',90,2040,790,190,'A 家的路由器 / NAT · 203.0.113.8',[
  '下载 TCP：192.168.1.10:53124 ↔ 公网 :62001 ↔ 源站 :443',
  '隧道 UDP：192.168.1.10:51820 ↔ 公网 :62002 ↔ B :53002',
  'NAT 改外层实际地址/端口，不读取加密的内层 10.203.0.x',
  '实际 NAT 端口由设备与网络决定；表中数字仅举例',
],{fill:'#f1f4fa',stroke:'#b8cae4'});
box('b-router','tunnel',2160,2040,790,190,'B 家的路由器 / NAT · 198.51.100.9',[
  '选中的隧道映射：公网 UDP :53002 ↔ 192.168.50.20:51820',
  '有有效 NAT/防火墙许可时，外层 UDP 才能送进 B 的网卡',
  '映射由实际试连建立/验证；“知道公网端点”不等于打洞成功',
  '直连路径不可用时，切换为另行适配的加密数据报中继',
],{fill:'#f1f4fa',stroke:'#b8cae4'});
line('tunnel','M675 1880 V2040');
line('tunnel','M2560 2040 V1880');
line('download','M280 2040 V1880',{color:'#c47732'});
line('download','M880 195 H945 V2080 H880',{color:'#c47732'});
text(958,1880,'源站 HTTPS 返回 / TCP 连接①',{size:18,color:'#a76d36'});

box('member-directory','control',1040,330,920,190,'私网与身份映射 · 不等于物理可达',[
  '网络 net-demo：10.203.0.8 → A 的身份 / WireGuard 公钥',
  '网络 net-demo：10.203.0.9 → B 的身份 / WireGuard 公钥',
  '控制身份预计用 Ed25519；签名绑定 WireGuard 的 X25519 公钥',
  '客户端安装地址和 AllowedIPs/路由；验证实际连接后才可传输',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
line('control','M1040 205 H990 V1390 H850',{color:'#426ac0',width:3,dash:'9 9',both:true});
line('control','M1960 205 H2050 V1390 H2160',{color:'#426ac0',width:3,dash:'9 9',both:true});
text(1050,566,'蓝色虚线是逻辑控制连接，也走各自物理网卡；为清晰省略其底层路径。',{size:18,color:'#426ac0'});

box('inner-packet','inner',1040,640,920,290,'内层包：A 的业务 TCP/IP 连接②',[
  'IPv4 源地址：10.203.0.8；目标地址：10.203.0.9',
  'TCP 源端口：51000（A 临时端口）；目标端口：8788（B 监听）',
  'TCP 载荷：文件字节的一部分；TCP 负责连接内的排序与重传',
  '应用文件块、TCP 段、内层 IP 包、隧道 UDP 包不是一一对应',
  '从 A 的 TUN 读出 → 被加密传输 → 在 B 的 TUN 注入',
  '源站 TCP 已在 A 结束；这里是 A 把读出的字节写入新连接',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
box('outer-packet','tunnel',1040,1020,920,345,'外层包：WireGuard 加密数据，通过 UDP socket③ 搬运',[
  'A 物理网卡发出：192.168.1.10:51820 → 198.51.100.9:53002',
  'NAT 后公网看到：203.0.113.8:62002 → 198.51.100.9:53002',
  'B 路由器还原目标：192.168.50.20:51820 → B 的 UDP socket',
  '载荷：WireGuard 数据头 + 加密后的原始 IP 包 + 认证信息',
  'WireGuard 使用自身协议：密钥握手、AEAD、序号与重放保护',
  '以太网/Wi-Fi 帧只是每段链路的外壳；不会把 A 的 MAC 送到 B',
  'Peer 公网地址与控制/中继地址走物理路由，避免隧道套回自身',
],{fill:'#eef3fc',stroke:'#b6c9e8'});
box('technology','neutral',1040,1450,920,395,'预计技术组合 · 初期不要求用户另装 Tailscale',[
  '业务下载/聚合：现有 JavaScript / Node.js → 预计 TypeScript',
  '公网控制：TypeScript + Fastify + @fastify/websocket；SQLite',
  '组网 Agent：Go + wireguard-go；Linux TUN / Windows Wintun',
  '候选探测：Go / pion-stun 同一 UDP 端口；实际 WireGuard 试连验证',
  '自建后备中继：Go + WebSocket/TLS，转发原始 WireGuard 密文',
  'TLS 入口：Caddy；部署：Docker Compose / Linux systemd',
  'Tailscale/Headscale 为复用备选；WebRTC/libp2p/coturn 为另一条路线',
  '上述新增技术均待依赖验证；现有程序仍是可达 HTTP 地址模式',
],{fill:'#fff',stroke:'#bfcfc7'});

box('stun-service','control',1040,1880,920,115,'候选探测 · STUN / UDP 3478（服务端选型待验证）',[
  '从实际数据 UDP 端口探测；观测端点不等于直连成功，仍需认证试连',
],{fill:'#eef3fc',stroke:'#b6c9e8'});

box('internet-direct','tunnel',1040,2050,920,165,'互联网 · 优先选择已验证的点对点 UDP 路径',[
  'A 公网 203.0.113.8:62002 → B 公网 198.51.100.9:53002',
  '公网不替你路由 10.203.0.9；它只处理外层实际可达端点',
  '业务 TCP 回应/ACK、WireGuard 握手与保活沿已许可路径双向交换',
],{fill:'#edf7ef',stroke:'#b4d7bf'});
line('tunnel','M880 2130 H1040',{both:true});
line('tunnel','M1960 2130 H2160',{both:true});

box('fallback-relay','relay',1040,2345,920,215,'直连失败的备选：自建 WireGuard 密文中继（待开发）',[
  'A、B 主动出站连接：Go relay.example:443 / TLS + WebSocket',
  '适配层按已授权会话封装、转发 WireGuard 加密数据报边界',
  '不是 WireGuard 原生 TCP 模式，也不是直接连接 coturn/TURN',
  '中继不解密 WireGuard 内层包；消耗服务器上下行与出网配额',
],{fill:'#f5effb',stroke:'#ceb7df'});
line('relay','M880 2180 H965 V2450 H1040',{color:'#8d55b6',width:4,dash:'10 7',both:true});
line('relay','M1960 2450 H2075 V2180 H2160',{color:'#8d55b6',width:4,dash:'10 7',both:true});
text(100,2370,['端口属于协议栈里的 socket，不属于网卡。','53124 / 51000 / 51820 是三件不同的事。','隧道加密由成熟 WireGuard 实现负责，','不自己发明一套文件加密算法。'],{size:22,color:'#526c78'});
text(2180,2370,['B 的 Agent 负责隧道包验证和解密。','B 的内核负责 IP/TCP 与端口投递。','B 的业务程序负责文件块与落盘。','三层职责不能互相替代。'],{size:22,color:'#526c78'});

rect(90,2645,2860,185,{fill:'#fff',stroke:'#d4dfd9'});
text(115,2682,'读图约定与边界',{size:23,weight:650});
text(115,2723,[
  '橙线 = 源站下载；绿线 = 原始业务 IP 包；蓝色系 = 控制 / 加密隧道；紫线 = 失败后的中继备选。主要箭头跟随文件数据方向，协议本身也有反向流量。',
  'TUN 是本机 IP 包读写接口，无 socket 端口。应用流量只有命中虚拟网段路由才进入隧道；源站下载和公网控制通常仍走物理默认路由。',
  '图中的 NAT 为一层家庭 NAT 示例；CGNAT/端点相关映射可能让直连失败。STUN 观察到端点不保证可直连；Windows/WSL/Docker 实际拓扑要另外确认。',
],{size:19,color:'#607583'});
add('</svg>');
const svg=parts.join('\n');
const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>ICTP2P · 文件、端口、网卡与隧道全景图</title><style>
*{box-sizing:border-box}body{margin:0;background:#f5f8f7;color:#203a48;font-family:Inter,'Segoe UI','Microsoft YaHei',sans-serif}button,select{font:inherit}button{cursor:pointer;border:1px solid #c7d8ce;background:white;color:#315849;border-radius:7px;padding:9px 12px;font-size:12px}button:hover{background:#eef6f1}button:focus-visible,select:focus-visible,a:focus-visible{outline:3px solid #4a85c2;outline-offset:3px}a{color:#087d68;text-underline-offset:4px}.header{padding:25px 30px 18px;background:#fff;border-bottom:1px solid #dbe5de}.kicker{font-size:10px;letter-spacing:2px;color:#087d68;margin:0 0 10px}h1{font-size:26px;margin:0 0 10px;font-weight:650;line-height:1.45}.intro{font-size:13px;color:#607583;line-height:1.9;margin:0;max-width:1150px}.toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 24px;border-bottom:1px solid #dbe5de;background:#f9fcfa}.tools{display:flex;gap:7px;align-items:center;flex-wrap:wrap}.tools label,.zoom-value{font-size:12px;color:#607583}.zoom-value{min-width:46px;text-align:center}select{font-size:12px;padding:8px 10px;border:1px solid #c7d8ce;border-radius:7px;background:#fff;color:#315849}.viewport{height:calc(100vh - 255px);min-height:460px;overflow:auto;cursor:grab;background:#e8efea;touch-action:pan-x pan-y;overscroll-behavior:contain}.viewport.dragging{cursor:grabbing;user-select:none}.canvas{width:3040px;height:2900px;line-height:0;background:#f5f8f7;transform-origin:0 0}.canvas svg{width:100%;height:100%}.hint{font-size:11px;color:#607583;line-height:1.9;margin:0;padding:11px 26px;border-top:1px solid #dbe5de;background:#fff}.reading{max-width:1450px;margin:auto;padding:25px 28px 40px;display:grid;grid-template-columns:1fr 1fr;gap:20px}.note{background:#fff;border:1px solid #dbe5de;border-radius:12px;padding:20px}.note h2{font-size:16px;margin:0 0 12px}.note p,.note li{font-size:12px;line-height:1.95;color:#607583}.note ul{margin:0;padding-left:19px}.frameworks{grid-column:1/-1;overflow:auto}.frameworks table{width:100%;border-collapse:collapse;font-size:12px;min-width:700px}.frameworks td,.frameworks th{text-align:left;padding:12px;border-bottom:1px solid #e1e9e4;line-height:1.8;vertical-align:top}.frameworks th{color:#335944}.frameworks td{color:#607583}.note .status{color:#a76631}code{font-family:Consolas,monospace;color:#365849}.viewport:fullscreen{height:100vh;width:100vw;background:#e8efea}.notice{color:#a76631}.legend{display:flex;gap:17px;flex-wrap:wrap;font-size:11px;color:#607583;margin-top:13px}.legend span:before{content:'';width:17px;display:inline-block;border-top:3px solid var(--c);margin-right:6px;vertical-align:middle}.links{font-size:12px;line-height:2;padding:0 28px 25px;display:flex;gap:22px;flex-wrap:wrap}@media(max-width:700px){.header{padding:20px 17px 15px}h1{font-size:22px}.intro{font-size:12px}.toolbar{padding:12px 14px}.viewport{height:65vh;min-height:480px}.reading{grid-template-columns:1fr;padding:20px 16px;gap:15px}.frameworks{grid-column:auto}.hint{padding:12px 17px}.tools button{font-size:11px;padding:9px 10px}.links{padding:0 17px 25px}.legend{gap:12px}}@media print{.toolbar,.hint,.links{display:none}.viewport{height:auto;overflow:visible;min-height:0}.canvas{width:100%!important;height:auto!important}.canvas svg{height:auto}.header{padding:10px}.reading{padding:10px;break-before:page}}
</style></head><body>
<header class="header"><p class="kicker">ICTP2P / COMPLETE DATA PATH</p><h1>文件、socket 端口、虚拟网卡、Agent、物理网卡：放在同一张图里。</h1><p class="intro">这是一张完整的系统私网目标图，不需要切步骤。橙线先把源站文件下载到 A；A 再开启另一条 TCP 连接把文件字节发给 B；绿色内层包由 WireGuard 加密后，经两家的真实网卡和 NAT 传过去。<strong class="notice">新增组网与中继尚未实现，数值均为示例。</strong></p><div class="legend"><span style="--c:#c47732">源站下载</span><span style="--c:#087d68">A→B 内层包</span><span style="--c:#426ac0">控制 / 加密隧道</span><span style="--c:#8d55b6">中继备选</span></div></header>
<div class="toolbar"><div class="tools"><button id="zoom-out" aria-label="缩小大图">−</button><output class="zoom-value" id="zoom-value">100%</output><button id="zoom-in" aria-label="放大大图">＋</button><button id="fit-width">适合宽度</button><button id="actual-size">原始字号</button><button id="fullscreen">全屏大图</button><button id="download-svg">下载 SVG</button></div><div class="tools"><label for="layer-focus">突出显示</label><select id="layer-focus"><option value="all">所有路径</option><option value="download">源站下载</option><option value="inner">A→B 内层 IP 包</option><option value="tunnel">物理网卡 / UDP 隧道</option><option value="control">身份与控制连接</option><option value="relay">后备中继</option></select></div></div>
<div class="viewport" id="viewport" tabindex="0" aria-label="完整网络大图，可拖动和滚动查看"><div class="canvas" id="canvas">${svg}</div></div>
<p class="hint" id="hint" role="status">鼠标拖动空白处平移；触屏直接滑动。看不清可点击“原始字号”放大。高亮只降低其他路径的亮度，不会拆成分步图。</p>
<div class="reading"><article class="note"><h2>先分清三个 socket</h2><ul><li><code>TCP 53124 → 源站 443</code>：A 取回文件，HTTPS 在 A 的业务程序解密。</li><li><code>TCP 51000 → B 8788</code>：A 用另一个 socket 发文件字节，源/目标是虚拟 IP。</li><li><code>UDP 51820 → 对方公网映射端口</code>：Go Agent 搬运加密后的 IP 包。NAT 后端口可能改变。</li></ul><p>网卡能同时承载许多 socket。端口属于 TCP/UDP 分发，不是网卡的一项“出口编号”。</p></article><article class="note"><h2>再分清三个接收者</h2><ul><li>B 的 Go/WireGuard Agent：验证对端会话，解密，取出原包并注入 TUN。</li><li>B 的操作系统内核：处理原包的 IP/TCP，重组并按端口投递给 socket。</li><li>B 的 Node.js 业务服务：验证任务、校验文件块、落盘并确认完成。</li></ul><p>内层 IP 包、TCP 段、文件块和外层 UDP 数据报大小不同，不是一包对应一个文件块。MTU、分段和具体收发批处理要在实现时验证。</p></article>
<article class="note frameworks"><h2>预计语言、库与备选框架</h2><table><thead><tr><th>层次</th><th>预计采用</th><th>作用和边界</th></tr></thead><tbody>
<tr><td>下载 / 聚合 / 控制台</td><td>现有 JavaScript / Node.js；预计迁移 TypeScript。页面继续使用 HTML / CSS / SVG。</td><td>保留分块、重试、校验、持久化和任务规划。当前代码不使用 Fastify，后续才引入。</td></tr>
<tr><td>公网协调</td><td>TypeScript + Node.js 24 + Fastify + @fastify/websocket；SQLite（驱动 M0 验证）。</td><td>网络、身份、IP、目录、端点候选；对端密钥与虚拟 IP 绑定要认证。不是所有文件的中心转发站。</td></tr>
<tr><td>真正的虚拟私网</td><td>Go + wireguard-go；Linux TUN / Windows Wintun。</td><td>WireGuard 已实现加密协议；我们构建控制与连接管理。初期用户态方案便于直连/中继适配；Linux 内核 WireGuard 属于后续性能优化。</td></tr>
<tr><td>探测、打洞和保活</td><td>Go + pion/stun 候选探测；自建受控的端点协商，实际 WireGuard 握手验证。</td><td>同一数据端口探测，STUN 服务端另行验证；不因 STUN 返回地址就宣称可达。WireGuard 不自带成员发现、IPAM 或自动打洞；PersistentKeepalive 可作为初始 25 秒参数，需按网络验证。</td></tr>
<tr><td>直连失败后备</td><td>Go + WebSocket/TLS（例如 coder/websocket）转发 WireGuard 密文数据报；本机 Bind/中继适配待开发。</td><td>WireGuard 原生是 UDP；不能直接当 TCP/WSS 使用，也不能直接接 TURN。需保留数据报边界、认证会话、背压与配额，TCP 路径有队头阻塞成本。</td></tr>
<tr><td>Tailscale / Headscale</td><td>可复用的成熟组网备选。</td><td>Tailscale 包含控制、连通性与 DERP 中继等配套；Headscale 是兼容控制服务的替代。二者不是引入 wireguard-go 后就自动获得的能力。</td></tr>
<tr><td>WebRTC / coturn / libp2p</td><td>另一条应用级 P2P 备选路线。</td><td>WebRTC 可结合 ICE/STUN/TURN；coturn 提供 STUN/TURN。libp2p 有自己的传输与中继生态。与当前图的 WireGuard 系统私网不是可直接拼接的一套协议。</td></tr>
<tr><td>部署与本机权限</td><td>Caddy / TLS；Docker Compose、systemd、Windows 服务。</td><td>公网服务与 Agent 分开；TUN/路由需专门权限和驱动，容器要评估 /dev/net/tun 与 NET_ADMIN，不再沿用“无需虚拟网卡权限”的假设。</td></tr>
</tbody></table><p class="status">这些是待验证的技术选择，不表示已安装或已经实现。相应决策见 WireGuard ADR；当前运行版本仍是原来的 HTTP 可达地址方案。</p></article></div>
<nav class="links" aria-label="相关文档"><a href="adr/0001-wireguard-private-network.md">WireGuard 技术决策</a><a href="p2p-architecture.md">总体架构</a><a href="p2p-explainer.html">此前的基础概念讲解</a><a href="../README.md">项目说明</a></nav>
<script>
'use strict';
const viewport=document.getElementById('viewport'),canvas=document.getElementById('canvas'),diagram=canvas.querySelector('svg');let scale=1;
function zoom(next,center=true){const x=(viewport.scrollLeft+viewport.clientWidth/2)/scale,y=(viewport.scrollTop+viewport.clientHeight/2)/scale;scale=Math.max(.12,Math.min(1.8,next));canvas.style.width=(${W}*scale)+'px';canvas.style.height=(${H}*scale)+'px';document.getElementById('zoom-value').textContent=Math.round(scale*100)+'%';if(center){viewport.scrollLeft=x*scale-viewport.clientWidth/2;viewport.scrollTop=y*scale-viewport.clientHeight/2;}}
document.getElementById('zoom-in').onclick=()=>zoom(scale*1.2);document.getElementById('zoom-out').onclick=()=>zoom(scale/1.2);document.getElementById('actual-size').onclick=()=>zoom(1);document.getElementById('fit-width').onclick=()=>{zoom(viewport.clientWidth/${W},false);viewport.scrollLeft=0;};
document.getElementById('fullscreen').onclick=async()=>{try{if(!document.fullscreenElement)await viewport.requestFullscreen();else await document.exitFullscreen();}catch{document.getElementById('hint').textContent='此环境不支持全屏，请使用浏览器全屏或缩放按钮查看。';}};
document.getElementById('layer-focus').onchange=e=>{const layer=e.target.value;diagram.querySelectorAll('[data-layer]').forEach(g=>g.classList.toggle('faded',layer!=='all'&&g.dataset.layer!==layer&&g.dataset.layer!=='neutral'));};
document.getElementById('download-svg').onclick=()=>{const copy=diagram.cloneNode(true);copy.querySelectorAll('.faded').forEach(g=>g.classList.remove('faded'));const url=URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)],{type:'image/svg+xml;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='ictp2p-full-packet-map.svg';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);};
let drag;viewport.addEventListener('pointerdown',e=>{if(e.pointerType!=='mouse'||e.button!==0)return;drag={x:e.clientX,y:e.clientY,left:viewport.scrollLeft,top:viewport.scrollTop};viewport.setPointerCapture(e.pointerId);viewport.classList.add('dragging');});viewport.addEventListener('pointermove',e=>{if(!drag)return;viewport.scrollLeft=drag.left+drag.x-e.clientX;viewport.scrollTop=drag.top+drag.y-e.clientY;});function endDrag(){drag=null;viewport.classList.remove('dragging');}viewport.addEventListener('pointerup',endDrag);viewport.addEventListener('pointercancel',endDrag);viewport.addEventListener('lostpointercapture',endDrag);
zoom(innerWidth<700?.6:viewport.clientWidth/${W},false);
</script></body></html>`;
await mkdir('docs',{recursive:true});
await writeFile('docs/p2p-packet-map.svg',svg+'\n');
await writeFile('docs/p2p-packet-map.html',html+'\n');
console.log('Generated docs/p2p-packet-map.svg and docs/p2p-packet-map.html');
