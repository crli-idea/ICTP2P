# ADR 0001：系统级私有网络以 WireGuard 为目标路线

状态：**采纳为下一阶段目标，依赖与跨网行为待验证，尚未实现**。

日期：2026-11-18。背景：用户需要解释并实现普通程序按私网 IP 通信的网络，要求完整画出下载程序、socket 端口、内核、虚拟网卡、Agent、物理网卡及对端各层，而不只是应用内部的地址映射。

完整图：[可缩放 HTML](../p2p-packet-map.html) · [独立 SVG](../p2p-packet-map.svg)。图源生成器：[build-packet-map.js](../../scripts/build-packet-map.js)。

## 决策及范围

系统级私网的目标改为 **Go 网络 Agent + WireGuard + TUN/Wintun**。当前下载业务保持 Node.js，预计逐步迁移 TypeScript。由公网控制服务管理成员、地址、公钥授权和端点协商；不把“用了 WireGuard”误认为自动获得完整组网系统。

此前 WebRTC DataChannel + ICE/STUN/TURN 的设计保留为**应用级 P2P 备选**，不能直接用于解释 WireGuard 系统网卡的数据路径。此前路线将 TUN 作为 M6 可选项；对于本 ADR 定义的系统私网目标，TUN/驱动和路由验证前移到 M0/M2。现有运行版本继续是 HTTP 可达地址模式。

## 预计语言和框架

| 部分 | 目标选型 | 现有/新增及验证点 |
| --- | --- | --- |
| 源站下载、分块、重试、聚合 | JavaScript/Node.js，预计迁移 TypeScript | 现有业务能力；将业务 handler 从 HTTP 寻址中分离，保留校验和持久化语义 |
| 中文控制台与架构图 | HTML/CSS/JavaScript/SVG | 现有，无需为了图或控制台强制引入 React |
| 公网控制服务 | TypeScript/Node.js 24 + Fastify + @fastify/websocket | 待引入；成员、IPAM、端点与配置分发；当前代码并未使用 Fastify |
| 网络元数据 | SQLite，驱动在 M0 验证；多实例需要时再评估 PostgreSQL | 持久化唯一 IP 绑定、角色、撤销及目录版本；不以客户端自报为权威 |
| 网络 Agent | Go + wireguard-go | 初期用户态实现，验证可扩展 Bind/端点管理、关闭行为与资源限制 |
| 系统接口 | Linux TUN；Windows Wintun | 需要适当权限、驱动与路由管理；不能沿用应用内 Overlay 无系统权限的假设 |
| 公网候选发现 | Go + pion/stun；候选交换和受控试连由控制/Agent 配合 | 同实际数据 UDP socket/端口探测，用 WireGuard 认证握手验证端点；不是自动获得完整 ICE |
| 后备中继 | Go + TLS/WebSocket，例如 coder/websocket；WireGuard 密文数据报适配 | 新增自建协议与 Bind 适配，未经开发不能声称可用；需要数据报边界、认证、背压、配额和限速 |
| 入口及部署 | Caddy/TLS；Docker Compose、systemd、Windows 服务 | 公网控制与中继路由分开；TUN 容器的 /dev/net/tun 和 NET_ADMIN 需要专项验证 |

依赖版本、许可证、分发产物、Windows 驱动加载/签名及原生能力在 M0 锁定。这里不是已安装清单，也不授权修改服务器网络。

## 核心数据路径

源站下载与向 B 发送是两个不同的业务 TCP 连接：

```text
连接① A 的下载 socket → 源站 HTTPS/TCP 443
    源站数据在 A 完成 TLS 解密，文件字节进入业务程序的内存/缓存。

连接② A 的虚拟 IP:临时 TCP 端口 → B 的虚拟 IP:业务监听端口
    A 的业务程序把字节写入新的 socket，内核生成独立 TCP/IP 包。

隧道③ Go/WireGuard Agent 的 UDP socket → B 的实际可达 UDP 端点
    内核路由将连接②的 IP 包交给 TUN，Agent 用 WireGuard 加密封装。
    B 的 Agent 验证、解密并写入自己的 TUN，再由 B 内核交付业务 socket。
```

NIC 没有专属 TCP/UDP 端口；同一物理网卡承载许多 socket 的数据。TUN 是本机原始 IP 包读写接口，也不拥有业务端口。文件块、TCP 段、内层 IP 包与外层 WireGuard UDP 数据报不要求一一对应。

业务文件校验在接收服务执行。WireGuard 接收验证的是协议会话、认证数据和允许的源 IP，不代替业务任务授权、文件摘要或 fsync。

## 身份、公钥和路由

控制身份仍可用 Ed25519。**WireGuard 使用自己的 X25519/Curve25519 公钥身份与协议，不能直接把 Ed25519 密钥塞进 WireGuard。** 网络控制服务签署成员公钥、WireGuard 公钥、虚拟 IP 与地址代次的绑定，客户端验证后配置对应 peer。

每个 peer 的 `AllowedIPs` 初期只允许其已授权的单个虚拟 IPv4 `/32`。它同时影响 WireGuard 的出站 peer 选择与入站源地址检查，但不等于开放所有服务的 ACL。系统也要安装本网络到 TUN 的路由，不接管默认上网路由。地址池需避开 LAN、WSL、Docker 和其他 VPN，冲突时明确拒绝或更换地址池。

外层公网 peer、控制和中继地址必须走物理网卡路由，避免把隧道流量再次导回自身。DNS、MTU、IPv6 支持、隧道内 TCP 的 MSS 与 PMTU 行为在实现时验证。

## 直连、NAT 和保活

WireGuard 本身不提供网络成员目录、IPAM、公网候选发现或完整的自动打洞服务。这些属于我们额外开发的控制与连接管理。

候选探测与 WireGuard 试连必须围绕实际 UDP socket/端口设计；STUN 返回的外网端点只是一条候选，端点相关 NAT、CGNAT 和防火墙仍可能阻止直连。连接两端主动尝试并以 WireGuard 加密握手证明对端身份，不能收到普通 UDP 探测包就把它当已认证的 peer。

`PersistentKeepalive=25` 可作为初始实验参数，不是对所有 NAT 的保活保证。控制 WSS 心跳、设备证书/IP 归属和 WireGuard 数据连接状态仍是独立生命周期。NAT rebinding、roaming、失联后的候选更新要记录并验证。

## 后备中继与协议兼容性

WireGuard 原生走 UDP，**不原生支持 TURN、WebSocket、TCP 或 Tailscale DERP**。

本目标方案采用自建适配：转发完整的 WireGuard 密文数据报，在客户端用可验证的 Bind/连接适配选择直连 UDP 或经 TLS/WebSocket 的后备路径。控制服务提供已授权的中继会话与目标身份映射，中继不解密 WireGuard 内层包。

必须验证接收端点表示、endpoint roaming、数据报大小、背压、重连、乱序/重复、MTU 和发包配额，不能只写一个 TCP 字节转发就宣布实现。可靠 TCP/WSS 中继会引入队头阻塞，内层 TCP 的吞吐可能受影响；测速与调度需要真实计量这条路径。

初期用户态 wireguard-go 便于适配。Linux 内核 WireGuard 是后续性能优化路线；内核路径不能直接复用 Go 的自定义 Bind，中继集成需另行评审，不能假设换内核实现后无缝保留全部能力。

## 其他工具放在哪里

| 工具 | 与本方案的关系 |
| --- | --- |
| WireGuard / wireguard-go | 提供成熟加密隧道协议/用户态实现，不提供整个控制与穿透系统 |
| Wintun | Windows 三层虚拟网卡接口，不是公网上的中继或打洞工具 |
| Tailscale | 基于 WireGuard 并补充身份、端点管理、连接与 DERP 等能力；可评估复用其整体生态，而非要求用户必须安装它 |
| Headscale | Tailscale 生态的自建控制服务备选，需兼容客户端与相应协议；不是通用 WireGuard 插件 |
| WebRTC + coturn | 适用于另一条应用 DataChannel/ICE/TURN 路线；不能直接当当前 WireGuard 后备中继 |
| libp2p | 有自己的传输、发现和中继体系，可另案评估，不与 WireGuard/DERP/TURN 随意混用 |

## 对原框架文档的影响

- 总体架构与 HTML 增加本 ADR 和完整大图入口，明确系统私网当前目标与原应用内路线的边界。
- 原协议中的签名 SDP、DTLS 指纹和 TURN allocation 只适用于原 WebRTC 备选，不能照搬到本方案。
- 网络/设备身份、稳定地址、目录版本、任务授权、幂等块回执和容量约束等业务原则继续保留。
- WireGuard 路线必须新冻结控制端点消息、WireGuard 公钥绑定、中继数据报与配额协议，再开始实现；本文不冒充已完成的线协议。

## 新目标的验证顺序

1. M0：验证 Go/wireguard-go、Linux TUN、Windows Wintun、Bind 适配及跨平台打包，锁定依赖；保留现有业务测试。
2. M1：实现公网成员认证、IPAM、WireGuard 公钥绑定、配置与目录同步。
3. M2：配置系统地址/路由，验证真实跨 NAT UDP 直连、自建密文中继和保活恢复。
4. M3：让现有下载与聚合业务经虚拟 IP 通信，验证权限、校验、取消和断线续传。
5. M4/M5：共享资源规划、云出网配额、跨网性能和可重复部署验收。

验收前不能宣称普通程序已可通过项目的私网 IP 通信。当前只交付此技术决策与完整可视化图，没有安装驱动、配置 TUN、修改路由或变更阿里云服务器。
