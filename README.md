# ICTP2P

## PlugHelm · P2P 插件组

此分支在原有 ICTP2P 仓库中维护独立的 [P2P 组](collections/p2p/collection.yml)。Windows x64、Linux x64 使用同一份插件源码，不需要托盘插件。PlugHelm 负责发现、启停和授权，终端数据走设备之间的直连。

| 插件 | 功能 | 验证 |
| --- | --- | --- |
| [network](network/README.md) | 用户态组网、创建网络、邀请和审批 | [双机联测](network/test/pair.py) |
| [ssh](ssh/README.md) | 浏览器内置 SSH，目标设备逐次授权，无需系统 sshd | [网页终端联测](integration/ssh.py) |

从[独立构建与启动](ssh/README.md#启动)开始。只需要组网时可[单独打包 network](network/README.md)。新插件只使用 PlugHelm v2 与[公开的组网能力](network/streams.md)，不加载旧客户端的内置插件。安装默认禁用；选择推荐绑定也不会开启终端共享。

## 原版独立客户端（0.3.x）

**ICTP2P 是基于用户态虚拟局域网的 Web 应用平台。** 用户打开本机浏览器，选择网络和设备，再打开目标设备授权的应用。SSH 终端、远程桌面、HTTP 网页、Agent 状态和协作下载都通过插件提供。

[架构图](docs/index.html#program) · [开发指南](DEVELOPMENT.md) · [内置插件开发](plugins/README.md) · [项目约定](AGENTS.md) · [Windows 使用说明](client/使用说明.txt)

## 从设备打开应用

以笔记本访问工作电脑为例。双方升级到 0.3.3 或更高版本，加入同一个网络并建立直连。

1. 在工作电脑上进入「插件中心」，开启「内置 SSH」。
2. 在「访问权限」选中笔记本，勾选「内置 SSH」，核对授权账号后保存。已有的系统 OpenSSH 权限不会自动授予此权限。
3. 在笔记本上选择工作网络，打开「插件中心 → 内置 SSH」，在工作电脑旁点击「打开终端」（0.3.4 起）。也可从设备页点击「内置 SSH」。输入 `whoami` 可以确认正在使用的远端账号。只连接其他设备时，无需共享笔记本的终端。

**在本机换浏览器**　从已登录控制台的左侧点击「在其他浏览器打开」，复制一次性链接，在 60 秒内粘贴到同一电脑的另一个浏览器。新页面会打开当前网络的插件中心，可以独立建立终端会话。链接授予本机控制台的完整权限，重新生成后旧链接立即失效。另一台电脑要使用自己的客户端和设备授权。

**授权给设备后，能操作该设备客户端的人可以直接使用工作电脑上运行 ICTP2P 的账号执行命令、读写文件。** 登录时不再询问该账号的密码。要中止访问，在工作电脑上撤销该设备的授权或停用插件。

| 组成 | 职责 |
| --- | --- |
| 服务端管理页 | 管理员从网络查看成员，从设备查看所属网络、虚拟 IP、角色及最近同步时间 |
| 组网服务 | Registry 管理成员登记、邀请和地址分配，EasyTier 引导节点协助发现对端 |
| 本机客户端 | 每台设备既能发起连接，也能提供服务。Rust 宿主管理用户态网络、设备身份、插件权限和会话 |
| Web 插件 | 浏览器呈现应用，插件后端适配目标服务。业务数据在设备间传输，阿里云不承担业务中继 |

客户端使用 EasyTier 无 TUN 模式。虚拟 IP 供客户端内部通信，浏览器通过本机 API 和 WebSocket 使用应用。网络独立运行，关闭一个插件不会断开其他应用。加入网络后仍需目标设备授权。

## 当前能用到哪一步

| 功能 | 现状和缺口 |
| --- | --- |
| 服务端网络与设备 | 管理员在[设备列表](https://et.1663543.xyz/#/h/deviceList)查看每台设备所属的网络，或在[网络列表](https://et.1663543.xyz/#/h/networks)查看成员。点击名称可双向查询。支持重命名网络，设备详情同时显示同网成员 |
| 内置 SSH | 目标端核验设备授权并自动签发短期证书，直接在网页里使用目标端当前账号的终端。双方无需系统 OpenSSH 或 22 端口 |
| 系统 OpenSSH | 兼容已有的 sshd，支持密码或系统 OpenSSH CA。使用证书时需另行授权账号并配置 sshd 信任签发公钥 |
| 远程桌面 | 0.3.1 增加浏览器 RDP 登录、画面和键鼠交互，需目标端已运行可登录的 RDP 服务。仍可使用 `mstsc` |
| HTTP 网页 | 在浏览器打开目标设备授权的本机网站 |
| Agent 状态 | 可查看 Codex 和 Claude 进程数量，尚无会话管理和 A2A 操作 |
| 协作下载 | 下载面板支持有向测速、分块、选路和汇聚。当前使用独立下载令牌 |

内置 SSH 先通过双向 TLS 核对设备证书。目标端根据当前网络、设备指纹、插件和账号决定是否允许登录。通过后，目标端在内存中生成一次性 CA，为来源设备的临时公钥签发仅限此次连接的 SSH 用户证书。CA 私钥无需上传。证书的 5 分钟有效期用于登录，已连接的终端不会因此每 5 分钟断开。

选择「系统 OpenSSH」或「远程桌面」时，目标端分别连接本机已有的 SSH 或 RDP 服务（默认端口 22 和 3389）。无需在路由器或云安全组公开这两个端口。

**已登记、最近同步、P2P 直连、插件可用是四种不同的状态。** 服务器显示“同步正常”只说明客户端最近联系过协调服务。连接失败时，先在本机查看直连状态，再检查目标端是否启动相应插件、允许本设备访问，以及目标系统是否接受登录。[按现象排查 SSH](DEVELOPMENT.md#ssh-在浏览器完成登录)

## EasyTier 直连与 QUIC

从 [GitHub Releases](https://github.com/crli-idea/ICTP2P/releases/latest) 下载 `ICTP2P-版本号-Windows-x64.zip`，解压后双击 `ICTP2P.exe`。首次使用选「创建网络」，再用「邀请设备」生成二维码或链接。另一端扫码、选图或粘贴链接，邀请方核对指纹后确认。邀请限用一次，5 分钟过期。默认使用 EasyTier 用户态网络，无需安装 Tailscale 或登录管理后台。

Windows 便携版从 0.3.6 起默认在启动时自动更新。客户端从 GitHub Releases 获取最新正式版，核对清单签名、文件长度和 SHA-256，在原目录安装，随后重新打开控制台。个人身份、网络和授权保存在用户目录。安装时会中断当前会话和下载。程序目录需要可写。可在「检查更新」中关闭「启动时自动更新」，之后点击「更新并重启」即可升级。

0.3.4 及更早版本只有下载功能。首次升级到 0.3.6 时，请退出旧客户端，将正式版 ZIP 覆盖解压到原目录并运行 `ICTP2P.exe`。

左侧切换网络，其他网络继续运行。协调服务按网络分配 `10.203.1.0/24` 至 `10.203.254.0/24`，默认每台设备最多加入 12 个网络，每个网络最多 64 台设备。服务端保存设备证书、成员关系和逐设备加密的组网密钥。重启时需连接协调服务。在线客户端每 5 秒同步一次，移除成员后会轮换密钥，尚未同步的旧连接可能短暂继续。插件按网络恢复，授权按成员身份保存，重新入网需重新授权。可通过「手动配置」继续使用 0.2 版密钥和名片。

七个内置插件随客户端更新，默认关闭。目标端在「插件中心」开启服务，在「访问权限」里选择设备授权。访问端点击已配对设备，查询可用功能。

### 下载插件与手动组网示例

协作下载需要另行启动下载插件。汇聚机复制下载令牌，协作节点输入该令牌及汇聚机虚拟地址。下载令牌和组网密钥分开使用。停止下载后组网继续运行。

手动模式或命令行中可以按网络条件填写引导地址。

* 同一局域网可以直接填 `udp://汇聚机实际IPv4:11010`，汇聚机和其他节点均可填写此地址。机器之间需要能访问对应 UDP 端口。
* 独立引导节点填 `wss://all.1663543.xyz/ictp/seed`，通过 Nginx 复用 HTTPS 的 TCP 443。客户端校验服务器证书。引导服务器无需公网 UDP 入站。两台设备仍各自使用 UDP 打洞和直传，默认本机端口是 11010。旧配置需要手动改引导地址。
* 已有服务器免交互 SSH 登录的设备可填 `ssh://aliyun`，其中 `aliyun` 是本机 OpenSSH 别名。首次使用前核对服务器主机密钥。本地 SSH 仅连接引导服务的回环 TCP 11010。其他设备无需共享个人 SSH 私钥，可使用可达的 UDP 地址。引导断线后已建立的直连可继续，SSH 引导重连需重启下载节点。

Linux 解压后在 `ICTP2P` 目录设置环境变量 `ICTP_ET_SECRET` 和 `ICTP_TOKEN`。前者为至少 24 位的随机组网密钥，后者为下载令牌。以 Windows 汇聚机实际地址 `192.168.1.10` 为例。

```bash
node src/cli.js agent --mode easytier --mesh-ip 10.203.0.2 --seed udp://192.168.1.10:11010 --coordinator http://10.203.0.1:8787
```

Linux 也可作汇聚机。省略 `ICTP_TOKEN` 时首次启动会生成下载令牌。浏览器使用终端输出的 `Open` 地址。

```bash
node src/cli.js coordinator --mode easytier --mesh-ip 10.203.0.1 --seed wss://all.1663543.xyz/ictp/seed
```

从 0.3.7 起，邀请网络默认按上一跳自动选择下载传输。双方升级后，接收端优先使用 TCP，丢包或持续停顿时可切到 QUIC，从块内已收位置续传。30 秒后在下一次测速或接收新块时重新评估。切换只影响下载，不重启网络。旧对端仍走原传输。进入「分布式下载」可查看协议、切换原因和包含测速的接收量。

手动网络可在「高级网络设置 → 传输策略」选择自动、TCP 或 EasyTier 全局 QUIC 代理。自动模式的下载专用 QUIC 与全局代理互斥。命令行沿用原代理选项 `--no-quic`。源站下载使用正常网络。下载调度器可选择其他协作设备转发分块，引导节点禁用业务中继。组网密钥只写入临时网络配置，正常停止时删除；下载令牌和任务状态保存在数据目录。

### 构建和验证

Windows 本机验收时，将整个测试 ZIP 解压到 `artifacts/web-test`，程序始终从 `artifacts/web-test/ICTP2P` 运行，使用包内的核心。更新时先退出该测试程序，再原地替换。Linux 和 macOS 可选 `linux-x86_64`、`linux-aarch64`、`macos-x86_64`、`macos-aarch64`。工具核验 EasyTier 2.7.2 官方发布包的 SHA-256，安装独立核心和 CLI。

| 命令 | 验证内容 |
|---|---|
| `npm run test:easytier:native` | 本机两个进程，双向测量、32 MiB 分块回传与落盘校验。加 `-- --no-quic` 对照。`ICTP_TEST_SEED` 可指定已部署的引导节点 |
| `npm run test:easytier` | 隔离容器内验证自动发现、断开引导后的直传、OpenSSH 短期证书、允许和禁止中继 |
| `npm run test:easytier:speed` | 需要 `ictp2p-node:mesh` 镜像中的 tc。四档网络条件，原始结果写到 `artifacts/easytier-speed.json` |
| `npm run test:easytier:android` | 启动下文 Android 实验环境后，使用同一镜像和模拟器测试用户态核心、QUIC 和 HTTP Range。未包含独立 APK |

在启用用户级 systemd 和 rootless Podman 的 Linux x64 服务器上，运行 `python deploy/easytier/publish.py aliyun` 通过本机 SSH 别名部署或更新 `ictp-seed`。Podman 仅绑定回环 TCP 11011（WebSocket）和 TCP 11010（SSH 备用入口）。容器内管理端口不发布。服务器使用独立生成的网络密钥，不保存客户端组网密钥或 SSH CA。

首次接入当前站点，执行 `ssh -t aliyun "bash ~/.local/share/ictp-seed/enable-https.sh"`。脚本向 `all.1663543.xyz` 的 TLS 配置增加精确路径 `/ictp/seed`，备份并检查配置，重载后验证证书、首页和 WebSocket 升级，失败时恢复。其他站点将 [seed.nginx](deploy/easytier/seed.nginx) 放在已有 HTTPS `server` 中，按域名修改客户端地址。普通浏览器直接访问此路径返回 426。用 `systemctl --user status ictp-seed` 查看服务，`systemctl --user disable --now ictp-seed` 停用。

### ICTP2P 管理后台

[网络控制台](https://et.1663543.xyz/#/h)由 [Rust 服务端](cmd/registry/src/main.rs) 提供。总览、设备详情和网络列表读取相同的成员记录。点击设备可查看同网成员，点击网络旁的「重命名」可修改客户端显示的网络名。设备同步不代表它已与其他设备直连。服务重启后，最近同步时间会在设备再次联系服务器时更新。

运行 `python deploy/registry/publish.py aliyun`，用 Linux Docker 构建并安装用户级 `ictp-registry.service`。也可以用 `--binary` 指定已验收的 Linux x64 服务端。Nginx 在 HTTPS 443 接收请求，转发到 `127.0.0.1:11211`，保留 Host 并覆盖 X-Forwarded-For。无需 EasyTier Web。`ictp-seed` 仅提供组网引导。

在服务器上以部署用户读取 `~/.local/share/ictp-registry/admin-password` 获取 `admin` 的登录密码。首次部署会复用本机已有的管理密码或生成随机密码。密码文件仅限部署用户读取。成员数据保存在同目录 `registry.json`，管理员清单不包含设备证书、加密密钥或邀请凭证。普通客户端无需登录后台。

### 客户端邀请与版本发布

从项目根目录构建并验证便携版。`scripts/invite-lab.mjs` 默认使用线上服务和临时设备，结束时解散测试网络。可以设置 `ICTP_REGISTRY=http://127.0.0.1:19191/ictp` 使用本地 Registry。`ICTP_EXPECT_DIRECT=1` 要求两端实际建立直连。

```powershell
python desktop/build.py
python -m zipfile -e artifacts/ICTP2P-Windows-x64.zip artifacts/web-test
node scripts/invite-lab.mjs artifacts/web-test/ICTP2P/app
node scripts/plugin-lab.mjs artifacts/web-test/ICTP2P/app --ssh
```

Windows 正式版由 [GitHub Actions](.github/workflows/windows-release.yml) 构建和发布。发布人只在本机签名，私钥默认路径为 `%LOCALAPPDATA%\ICTP2P-release\signing.pem`，可通过 `ICTP_RELEASE_KEY` 指定位置。

1. 更新 `client/Cargo.toml`、`client/Cargo.lock` 和 `client/使用说明.txt`，提交后推送 `candidate-vX.Y.Z` 标签。Windows 构建完成后会生成 GitHub 预发布版。
2. 从该预发布版下载 `ICTP2P-X.Y.Z-Windows-x64.zip` 到 `artifacts`，保留原文件名。将整包解压到 `artifacts/web-test`，检查客户端版本，按[开发指南](DEVELOPMENT.md)验收。
3. 运行 `node deploy/registry/release.mjs "本版更新内容"`，提交签名清单 `deploy/registry/latest.json`，推送正式标签 `vX.Y.Z`。工作流从预发布版取回同一份 ZIP，匹配清单中的 SHA-256 后将安装包和签名清单一起发布。

## 旧版 WireGuard 组网与下载实验

协作下载可以直接使用已有网络。`home` 同时调度和收文件，`peer-a` 下载并回传。普通模式要求双方能互访业务端口。需要固定虚拟 IP 时，可手动交换 WireGuard 公钥和 UDP 地址。两端都在 NAT 后面时，可以用 Go Control 帮助发现地址。

容器实验已实现独立设备凭证认证、固定虚拟 IP、公钥绑定和 Linux 容器内的 WireGuard 接口。双 NAT 实验中，节点先与 control 的 WireGuard 端口握手；control 读取每个节点实际的公网 UDP 端点并交换给其他节点。两端主动发包后建立直连，业务测速和传块不经过 control。已在端口保持型 NAT 仿真中验证无入站端口映射的直连；端点相关映射、对称 NAT、UDP 封锁、Windows 宿主机组网和阿里云部署尚未验证或实现。

旧版 Windows WireGuard 客户端（构建参数 `--legacy`）解压整个 ZIP 后双击 `ICTP2P.exe`，进入「分布式下载」。新用户默认局域网直连。手动配对和自动发现共用应用内 WireGuard，下载时无需安装系统虚拟网卡。已有 Tailscale 用户可继续使用原有网络，可能通过 DERP 中继传输。SSH CA 仍使用原有组网服务。[使用说明](desktop/使用说明.txt) · [系统拓扑及客户端架构](docs/index.html#program)

## Linux x64 下载节点

解压 `ICTP2P-Linux-x64.tar.gz`，进入 `ICTP2P`，使用 Node.js 22 或更高版本。协作节点把汇聚机提供的下载令牌放入环境变量 `ICTP_TOKEN`。以下命令以 Windows 汇聚机和 Linux 协作节点为例。也可把 Linux 用作汇聚机，将角色改为 `coordinator` 并省略 `--coordinator`，在本机打开输出的 `Open` 地址。

**局域网直连**。替换两台机器的实际地址。两端均需允许对方访问自己的业务端口。明文 HTTP 仅用于可信局域网。

```bash
node src/cli.js agent --mode direct --data data/direct --host 192.168.1.20 --advertise http://192.168.1.20:8788 --coordinator http://192.168.1.10:8787
```

**WireGuard 手动配对**。先运行 `node src/cli.js public --data data/static` 生成本机身份，将输出的公钥和本机 UDP 地址交给 Windows 汇聚机。把汇聚机公钥和实际地址写进 Linux 本机的 `peers.json`。只交换公钥，保持 `--data` 目录不变。

```json
{
  "id": "worker", "ip": "10.203.0.2",
  "peers": [
    {"id": "home", "ip": "10.203.0.1", "publicKey": "替换为汇聚机公钥", "endpoint": "192.168.1.10:51820"}
  ]
}
```

```bash
node src/cli.js agent --mode static --data data/static --peers peers.json --coordinator http://10.203.0.1:8787
```

**WireGuard 自动发现**。双方在 Go Control 中预先配置为同组设备。设置 `ICTP_CONTROL_URL`（HTTPS）、`ICTP_DEVICE_ID`、`ICTP_DEVICE_TOKEN`（设备独立凭证）和 `ICTP_TOKEN`（共同下载令牌）。设备凭证与下载令牌用途不同。使用 `--udp-port` 可修改本地 UDP 端口，默认 51820。

```bash
node src/cli.js agent --mode managed --data data/managed --coordinator http://10.203.0.1:8787
```

只有自动发现需要 `bin/control`。将它放在拥有独立网络命名空间、内核 WireGuard、`NET_ADMIN`、`ip` 和 `wg` 的 Linux 容器中。`ICTP_CONTROL_MEMBERS` 格式见 `compose.mesh-lab.yaml`，每台设备使用不同的高强度凭证。`ICTP_CONTROL_WG_ENDPOINT` 填双方可达的实际 IPv4 和 UDP 端口。持久化私有目录 `/data`，对外提供 TCP 8791 和 UDP 51820，使用 `bin/control -cert /certs/fullchain.pem -key /certs/privkey.pem` 启动。客户端填写证书对应的 HTTPS 地址及端口。线上 Headscale 地址无法直接替代这个服务。

Windows 插件版在项目根目录运行 `python desktop/build.py`。需要 Rust MSVC、Visual Studio C++ Build Tools、Node.js 22.12+、npm、Python 3 和 `artifacts/desktop-deps` 中的固定 Node 运行时与许可文件。`python desktop/build.py --legacy` 构建原来的 Headscale 面板。Linux 下载 CLI 使用 `python desktop/build-linux.py`。旧版 Windows 和 Linux CLI 构建使用 Docker 的 Go 镜像。

## 旧版组网与 SSH CA 实验

准备好下文的 `ictp2p-node:wan-lab` 镜像后，在项目根目录运行。日常检查挂载当前源码，使用本机 Node.js、Linux 容器和 Go 容器并行运行。首次运行 Go 测试需要下载依赖，之后复用 Docker 缓存卷。无需连接线上 Headscale。

| 命令 | 覆盖范围 |
|---|---|
| `npm.cmd run test:quick` | 入网、分组、选路、落盘和 SSH CA，结果保存到 `artifacts/quick-lab.json` |
| `npm.cmd run test:matrix` | 增加真实 HTTP 下载、故障改路和断点恢复，结果保存到 `artifacts/matrix-lab.json` |
| `npm.cmd run test:wan` | 重建双 NAT 实验容器，验证 WireGuard 直连、传输字节和落盘摘要。修改容器源码后先运行 `docker compose -f compose.wan-lab.yaml build home` |
| `npm.cmd run test:mesh` | 自动构建 Go 实验镜像，分别验证普通直连、静态 WireGuard 和双 NAT 打洞后关停 Control。每组双向测速并校验 32 MiB 落盘文件 |
| `npm.cmd run test:iroh-ssh` | 在两个隔离的 Linux 容器间通过 Iroh 直连 OpenSSH，核对无证书、来源不符和有效证书三种登录结果 |

可用 `npm.cmd run test:mesh -- direct`、`-- static`、`-- managed` 或 `-- app` 单独运行。前两组只有两个容器，由 `peer-a` 兼任测试文件源站。后两组另有两个 NAT 网关、一个文件源站和一个 Control。`managed` 使用内核 WireGuard，`app` 使用旧版应用内 WireGuard 隧道。脚本使用独立的临时 Compose 项目，结束后清理本次容器和卷。实验不发布宿主机端口，HTTP 明文及固定测试令牌仅用于隔离测试。

Go 原型使用 [Control](cmd/control/main.go) 和 [Node](cmd/node/main.go)。`-public` 只输出设备公钥，`-peers /data/peers.json` 读取本地对端，不能同时配置 Control。自动模式使用预设的设备 ID、组、虚拟 IP 和独立凭证，首次登记将公钥写入 `/data/pins.json`。默认要求 HTTPS，Compose 在实验网络内显式开启 `-lab-http`。Control 失联时现有进程保留对端，新入网、地址重新发现和撤权同步需要 Control 恢复。SSH CA 尚未接入 Go Control。详见[同一张图切换连接方式](docs/index.html#program)。

报告中的 `SKIP` 表示该次运行没有执行对应场景。日常验收使用 Windows 本机和按需启动的 Linux Docker 容器，安卓测试延期。详见[平台验收范围](docs/index.html#testing)。

Iroh SSH 实验可单独运行，需要 Docker Linux x64、Node.js 和 curl。首次运行下载并校验 dumbpipe 0.40.4、构建 Go 测试签发工具并准备 OpenSSH 镜像。两个端点只加入 Docker 内部网络，无宿主机端口映射。B 的 sshd 只监听 `127.0.0.1:2222`，A 通过 `127.0.0.1:2200` 进入 Iroh 通道。测试用项目的 `sshca` 模块在临时目录签发 5 分钟证书，并检查撤权后拒绝再次签发。目标看到的 TCP 来源是 B 本机的回环地址。实验中的回环限制无法识别远端设备，正式接入时还需验证 Iroh 端点身份并绑定 SSH 授权。此实验不会更改已有 SSH 服务或证书。

## 测试环境

在 Windows 本机运行两个使用临时身份的客户端和 Chrome，Linux 容器依次提供 OpenSSH 和 xrdp。先安装 `client/web` 的开发依赖。首次测试远程桌面时构建镜像，将下方路径替换为解压后的客户端目录。测试结束自动停止临时服务。

```powershell
docker build -t ictp-xrdp:lab scripts/xrdp-lab
node scripts/plugin-lab.mjs artifacts/web-test/ICTP2P/app --browser --desktop
```

Windows 虚拟机和安卓模拟器已停用，两个 Compose 文件均关闭自动重启。保留 `windows-data` 和 `android-data` 数据卷。

在解压的 Windows 客户端 `app` 目录中，用 `bin\node.exe` 执行 [guest-plugins.mjs](scripts/guest-plugins.mjs) 可自检。测试使用临时身份和单独端口，检查插件清单、Agent 查询、组网启动及下载停止后组网保持。跨设备测试见[插件目录](plugins/README.md)。

## Android 测试机

安卓验收已延期。下列命令仅在恢复安卓测试时使用。

在项目根目录运行。首次准备使用 Python 3.11+ 和 curl 下载 Google 的 Linux 模拟器、平台工具及 Android 11 x86_64 系统镜像，校验后保存在 `artifacts/vm/android`。Docker Desktop 使用 Linux 容器。

```powershell
python scripts/android-lab/prepare.py
docker compose -f compose.android-lab.yaml up -d --build
docker compose -f compose.android-lab.yaml ps
```

浏览器打开 <http://127.0.0.1:18007/>。容器状态为 `healthy` 且安卓网络就绪后运行 `npm.cmd run test:android`。测试会让安卓向所在 Linux 容器发起 HTTP 请求，并保存 `artifacts/vm/android-screen.png`。

当前已准备的模拟器数据卷使用 `/data/local/tmp/ictp-app` 中的 x86_64 musl 客户端、EasyTier 及实验用 Node 运行时，通过 WebView 访问本机页面。运行 `adb -s 127.0.0.1:15555 shell sh /data/local/tmp/ictp-app/panel.sh --test` 可独立复测。新建空数据卷只包含模拟器。实验构建在 `client/web` 下使用 `npm exec -- vite build --mode android-lab`。此测试没有安装 APK，也未验证安卓真机、系统 VPN 或跨设备下载。

```powershell
adb connect 127.0.0.1:15555
adb -s 127.0.0.1:15555 shell getprop sys.boot_completed
docker compose -f compose.android-lab.yaml stop
docker compose -f compose.android-lab.yaml start
```

安装数据保存在独立 Docker 卷中。网页和 ADB 只发布到本机。无 KVM 时，固定版本的模拟器使用实验性 TCG 模式，按执行指令推进虚拟时钟以减少系统超时。首次开机较慢，界面操作可能延迟。虚拟时钟会与现实时间偏离，不能据此评估吞吐、时延或证书过期行为。

## 下载引擎的本机体验

```powershell
node scripts/demo.js
```

打开 <http://127.0.0.1:8787>，输入终端打印的访问令牌。脚本启动一个真实的 HTTP Range 源站、一个协调/聚合节点、两个下载节点，并打印测试地址和预期 SHA-256。将地址填入控制台即可下载，不使用虚构的测速或进度数据。演示源站每连接限速 12 Mbps，数据保存在 `demo-data/`。停止后再次运行会更换演示源文件，因此旧演示链接对应的未完成任务可能因 ETag/摘要变化而失败；请创建新任务。

也可执行 `npm.cmd run demo`。PowerShell 禁止运行 npm.ps1 时使用 `npm.cmd` 或直接执行本文中的 `node` 命令。

## 下载插件的多地部署

业务使用**节点之间直接建立的 HTTP 数据连接**。协调器负责注册、测速和任务调度，中继可由 Agent 执行。普通直连使用现有网络，`static` 和 `managed` 通过 `bin/ictp-tunnel` 传输节点请求，源站下载仍走普通网络。直接从源码运行时可用 `ICTP_TUNNEL_BIN` 指定隧道程序路径。

### 1. 最终电脑启动协调节点

以下示例假设电脑的 VPN 地址为 `100.64.0.1`。请替换地址及令牌；所有节点必须使用相同令牌，长度至少 16 个字符。

```powershell
$env:ICTP_TOKEN = 'replace-with-a-long-random-shared-secret'
node src/cli.js coordinator --host 0.0.0.0 --advertise http://100.64.0.1:8787 --data data/home --name Home --up-mbps 50 --down-mbps 300 --no-download
```

本机打开 <http://127.0.0.1:8787>。`--no-download` 表示本机只汇聚/转发，不从源站下载；不加此参数时本机也可以承担源站下载。

### 2. 在异地设备启动 Agent

```powershell
$env:ICTP_TOKEN = 'replace-with-a-long-random-shared-secret'
node src/cli.js agent --host 0.0.0.0 --advertise http://100.64.0.2:8788 --coordinator http://100.64.0.1:8787 --data data/peer-a --name Peer-A --up-mbps 100 --down-mbps 300
```

Linux 使用 `export ICTP_TOKEN='...'`，其余命令相同。每个进程使用独立的 `--data` 目录；节点身份持久化于该目录。`--advertise` 必须是**其他节点能访问的地址**，不能填写 `0.0.0.0`；不同电脑之间也不能填写 `127.0.0.1`。放行所选端口的 VPN 入站连接。

Agent 每 5 秒注册/心跳一次，20 秒没有心跳会被视为离线。也可以在控制台手动添加一个已启动、使用相同令牌的 Agent 地址。

### 3. 测速、选择聚合节点并下载

1. 填入支持 HTTP Range 的直接下载地址，点击“全网测速”。也可以直接创建任务，系统会自动补测缺失的方向和源站速度。
2. 选择最终聚合节点、分块大小，以及可选的预期 SHA-256。
3. 查看规划路径和已校验块的进度。最终文件位于**聚合节点**的 `<data>/downloads/`，完成后显示绝对路径与 SHA-256。
4. 在节点卡片调整总上传/下载预算、关闭源站下载或停用节点；点击测速矩阵的单元格可以限制或禁止一个方向。调度器会重新计算后续块的路径，已在传输的块继续使用原路径。

令牌写入数据目录的 `identity.json`，浏览器只将其存放在当前会话的 sessionStorage。整个 `data/` 和 `demo-data/` 已加入 Git 忽略规则。共享令牌代表可信网络成员身份，不具备多租户权限隔离；HTTP 本身不加密，请通过可信 VPN 或 TLS 代理连接，不要直接将明文 HTTP 接口暴露到公网。

## 调度和传输原理

- **有向测速**：对在线启用的 n 个节点逐个测量 `n × (n−1)` 个方向，并测量各下载节点访问指定源站的速度。默认每个样本传输 2 MiB，记录有效吞吐和时间，未测方向不会被假设为可用。
- **容量规划**：将每个节点拆成接收与发送容量，采用带残量边的最小费用最大流。源站下载和中继接收共享节点下行，所有发送共享节点上行，最终节点也受自身下行限制。在最大化吞吐的同时，用正链路成本减少额外中继。
- **流量约束**：发送端有节点总上传限速器与路径限速器，接收/源站下载共享节点总下行限速器。测速得到的单链路容量不能简单相加。
- **分块派发**：按规划速率分配块，默认 4 MiB，可选 1–16 MiB；每个下载节点最多并行处理 2 个调度任务，全网最多 8 个。当前逐个处理文件，避免多个任务分别占用完整节点预算。
- **中继传输**：每跳先接收一个完整块、校验 SHA-256，再转发下一跳。文件级别边下载边汇聚，不需要等待所有节点完成。第一版采用块级存储转发，不是字节级流水线。
- **完整性**：源站请求验证精确 Content-Range、文件大小和可用的 ETag/Last-Modified；块传输逐跳校验 SHA-256。聚合节点偏移写入 `.part`，fsync 后记录块完成；最后计算整文件 SHA-256，成功后重命名为最终文件。已知文件摘要时应填写“预期 SHA-256”；只有自计算摘要不能证明源站内容真实性。
- **恢复与重试**。首节点暂时无法接单时优先用其他首节点，汇聚节点暂时无法授权时等待原节点恢复。两种派单故障都单独处理，默认冷却 5 秒，保留源站测速结果和分块重试次数。传输失败时避开已识别的失败方向，默认 30 秒后用 HTTP 复测。业务节点重启或注册心跳恢复时，重新验证相关方向。单块实际下载和传输失败最多尝试 5 次。汇聚节点重启时复核已落盘块的摘要，协调器与汇聚节点对账，只重新下载未完成或校验失败的块。
- **更新规划**：调度器持续根据节点在线状态、用户预算、方向限制与最近测量重新规划，并显示实际传输吞吐。空闲时自动刷新超过 3 分钟的链路样本；活跃任务期间不做全量饱和测速，可手动测速。当前没有对变化中的公网可用带宽作连续最优估计。

限制：最多 64 个节点、单条传输路径最多 16 个节点、单文件最多 512 GiB / 65,536 块；需要为数据目录准备足够的磁盘空间。节点上行/下行预算是配置值，应设为实际愿意提供的可用带宽。模型尚未表达“多个节点共享同一条宽带”的分组容量约束，不能以为同一个路由器下的多个容器增加了公网带宽。最终有效速度也不会超过聚合节点的实际接入能力。

下载源必须能被承担下载的节点访问，并支持非空文件的 HTTP Range。第一版不传递浏览器 Cookie、用户自定义认证头，也不支持需要多段登录流程的网页链接。HTTP 异常、不可达方向和摘要失败会显示在控制台，不会当作成功。

## Docker

同一台机器运行三节点示例：

```powershell
$env:ICTP_TOKEN = 'replace-with-a-long-random-shared-secret'
docker compose up --build
```

打开 <http://127.0.0.1:8787>。Compose 内的节点通过服务名互联，适用于本机验证。源站 URL 也必须能从容器访问；容器内的 `127.0.0.1` 指容器本身。

多地设备可分别运行单个容器，将端口映射到宿主机的 VPN 地址，`--advertise` 填宿主机其他节点可达的地址，并为 `/data` 提供持久卷。镜像以非 root 用户运行；绑定宿主目录时需确保该用户有写入权限。

### 四节点限速测试

`compose.lab.yaml` 使用一份测试镜像启动 `home`、四个下载节点和临时 HTTP Range 源站。测试脚本用容器内的 `tc` 限制指定方向的出站速率，执行两轮测速与下载，并检查实际路径和最终 SHA-256。Docker Desktop 需要 Linux 容器和可用的 Ubuntu 软件仓库。先准备 Node.js 24.11.1 的 Linux 可执行文件，PowerShell 示例：

```powershell
New-Item -ItemType Directory -Force artifacts/node-dist | Out-Null
curl.exe -L --fail https://mirrors.huaweicloud.com/nodejs/v24.11.1/node-v24.11.1-linux-x64.tar.xz -o artifacts/node-v24.11.1-linux-x64.tar.xz
if ((Get-FileHash artifacts/node-v24.11.1-linux-x64.tar.xz -Algorithm SHA256).Hash -ne '60E3B0A8500819514ACA603487C254298CD776DE0698D3CD08F11DBA5B8289A8') { throw 'Node.js archive checksum mismatch' }
docker run --rm -v "${PWD}/artifacts:/lab" ubuntu:24.04 sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xz-utils >/dev/null && mkdir -p /lab/node-dist && tar -xf /lab/node-v24.11.1-linux-x64.tar.xz -C /lab/node-dist --strip-components=2 node-v24.11.1-linux-x64/bin/node'
docker compose -f compose.lab.yaml build home
docker compose -f compose.lab.yaml up -d --no-build
node scripts/container-lab-run.js
```

测试页面在 <http://127.0.0.1:18787>，本地业务令牌为 `ictp2p-local-lab-token`。`control` 位于 <http://127.0.0.1:18791>；每个节点另有独立入网凭证，见 `compose.lab.yaml`。测试校验错误凭证被拒绝、公钥替换被拒绝、真实 `wg0` 握手与双向字节计数，并验证两轮下载的路径和 SHA-256。结束后运行 `docker compose -f compose.lab.yaml down`。测试有 `control`、五个同类 `node` 实例和临时源站 `origin`；正式部署只需 `control` 和 `node` 两类程序，每台参与设备各运行一个 `node`。

`control` 使用 `ICTP_CONTROL_MEMBERS` JSON 配置设备 ID、独立令牌和固定 `10.203.0.x` 地址，并将首次注册的 WireGuard 公钥持久化到 `/data/registry.json`。节点的私钥持久化在各自 `/data/wg-private.key`。静态模式可用 `ICTP_WG_ENDPOINT` 指定对端可达的 UDP 地址。自动直连模式给 control 设置 `ICTP_CONTROL_WG_ENDPOINT`，给节点设置 `ICTP_AUTO_PUNCH=1`；control 的 UDP 51820 必须可达，节点向它握手后才会交换外侧端点。公网部署还需为 `ICTP_CONTROL_URL` 配置 HTTPS。测试中的固定令牌仅供本机实验，不能用于公网；此模式没有中继回退，NAT 不兼容时会保持断连。

### 双 NAT 公网仿真

`compose.wan-lab.yaml` 使用两个独立私网、两个端口保持型 Linux NAT 网关以及公共网段中的 control 和源站。网关使用通用的 `nftables` 做 SNAT 和入站过滤，`tc netem` 模拟延迟和丢包；`198.18.0.0/24` 只是 Docker 内的仿真公网。自动脚本不开放节点入站端口：先验证两端与 control 握手，再等待两端互相握手，检查网关没有 DNAT 映射，最后验证业务 HTTP、双向测速、32 MiB 下载和落盘 SHA-256。

```powershell
docker compose -f compose.wan-lab.yaml build home
node scripts/wan-lab-run.js
```

默认每个网关出站增加 25 ms 延迟。运行前可设置 `$env:ICTP_WAN_LATENCY_MS='80'` 或 `$env:ICTP_WAN_LOSS_PCT='1'` 调整仿真条件。脚本结束后保留无入站端口映射的实验环境，可用 `docker compose -f compose.wan-lab.yaml exec peer-a wg show wg0` 检查握手；网页在 <http://127.0.0.1:18887>，令牌为 `ictp2p-wan-lab-token`。停止实验运行 `docker compose -f compose.wan-lab.yaml down`，不会删除持久化卷。仿真成功只证明端口保持型 NAT 条件下能直连，不代表所有公网 NAT 都可打通。

## 验证

```powershell
node --test --test-concurrency=1 test/*.test.js
```

测试覆盖非对称链路、中继选择、共享上下行容量、残量重路由、随机图容量约束，以及真实 HTTP 节点之间的全对测速、强制中继、失败方向自动避让、选择远端聚合节点、摘要失败、取消和重启续传，还覆盖落盘块损坏与重命名后崩溃恢复。测试使用本机临时目录与随机端口，不下载公网文件。GitHub Actions 配置了 Windows / Linux 与 Node.js 22 / 24 的测试矩阵。

可选界面检查：先启动本机演示，再执行 `node scripts/ui-smoke.js`。需要安装 Chrome，或设置 `BROWSER_PATH` 指向 Chrome / Edge；脚本以无界面模式验证登录、测速、真实下载、摘要，以及桌面/手机布局，截图保存在被 Git 忽略的 `artifacts/`。

```text
src/planner.js       有向图与容量规划
src/coordinator.js   注册、测速、分块任务调度和对账
src/peer.js          Agent、源站下载、限速与逐跳传输
src/sink.js          聚合、校验、文件落盘和恢复
src/origin.js        HTTP Range 及源站版本验证
src/runtime.js      HTTP 服务、访问令牌和持久身份
src/control.js      独立设备认证、固定虚拟 IP 和公钥绑定
scripts/container-lab-node.js  配置 Linux wg0 并同步对端
web/                中文控制台、有向拓扑图与测速矩阵
scripts/demo.js      本地真实网络演示
```

常用接口均要求 `Authorization: Bearer <token>`：

| 接口 | 用途 |
| --- | --- |
| `GET /api/state` | 节点、测量、规划与任务状态 |
| `POST /api/nodes` | 按可达 URL 添加节点 |
| `PATCH /api/nodes/:id` | 节点预算、下载参与和启停 |
| `PATCH /api/links` | `{from,to,enabled,limitMbps}`，限制指定方向 |
| `POST /api/measure` | `{sourceUrl?,bytes?}`，异步全对测速 |
| `POST /api/jobs` | `{url,sinkId?,chunkSize?,filename?,expectedSha256?}` |
| `POST /api/jobs/:id/cancel` | 取消任务 |

`/health` 和控制台静态资源无需令牌；节点数据接口 `/peer/*` 同样要求共享令牌。
