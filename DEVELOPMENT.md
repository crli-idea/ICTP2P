# ICTP2P 开发指南

## PlugHelm P2P 组

在仓库根开发 [network](network/README.md) 与 [ssh](ssh/README.md)。每个目录独立维护 Cargo 锁文件、两种平台的清单、界面及单插件测试。[分组](collections/p2p/collection.yml)只决定默认展示；调用权取决于用户绑定与能力版本。无需修改原版客户端注册表或 PlugHelm 管理器。

- [打包脚本](bundle.py)仅接受独立管理器可执行文件、已构建的插件与按需下载的网络引擎。检查清单，显式选用推荐设置时只建立四项绑定。
- [本机网页库](kit/local-web/README.md)是仓库内独立构建的源码，分别静态链接。网页凭据只属于签发实例，不能跨插件复用。
- [公开流契约](network/streams.md)规定一次性票据、双向校验与撤销。目标端对设备单次授权，通过已认证的连接交换临时 SSH 公钥；不依赖原版 SSH CA。
- 按[组合验证](ssh/README.md#测试)准备干净的 Linux 包与 Registry。可在 Linux 环境执行 `cargo build --release --locked --manifest-path cmd/registry/Cargo.toml` 取得 `cmd/registry/target/release/ictp-registry`。可选桌面组合测试只读已打包的插件及分组，不使用个人配置。

## 原版客户端开发

一个插件的开发起点是用户在浏览器里要完成的操作。例如用户选中工作电脑，点击「SSH 终端」，在网页里登录、执行 `whoami`、看到工作电脑上的账号，最后关闭会话。客户端负责连接哪台设备、使用哪个虚拟地址以及如何传输数据。

## 区分两种 Web 页面

| 页面 | 用户要完成的操作 | 数据来源 |
| --- | --- | --- |
| 服务器管理页 | 查找网络、查看成员、反查一台设备加入了哪些网络 | Rust Registry 的网络与成员记录、客户端最近同步时间 |
| 本机客户端 | 扫码入网、切换网络、管理授权、使用对端应用 | 本机插件宿主、EasyTier 链路状态和目标端返回的服务能力 |

协调服务能看到成员登记和同步时间。两台设备能否直连，由发起端的网络实例判断。某个账号能否登录，由目标端的插件权限和系统服务共同决定。界面要给出相应状态，避免用一个绿色圆点表示全部条件。

## 一次 Web SSH 会话如何工作

```text
发起端浏览器                 发起端宿主           目标端宿主              目标系统
选择网络、设备和 SSH  ──→   查询获准服务  ─P2P→  核验设备、插件和账号
点击「内置 SSH」      ──→   生成临时密钥  ─P2P→  核验设备后签发单次连接证书
终端输入和回显        ←WS→  russh 客户端  ←P2P→  russh 服务端         ←→ PTY 与 Shell
关闭会话              ──→   释放会话资源  ────→  关闭对应连接
```

浏览器连接本机 Axum 服务。宿主使用当前网络的 EasyTier 实例和双向 TLS 访问对端。虚拟地址属于客户端内部的网络，不能假设操作系统或浏览器可以直接路由到它。插件可以使用本机进程和回环端口实现协议适配，用户的主要操作留在 Web 界面。

内置 SSH 只在目标端启用插件并授权来源设备后可用。目标端将设备证书指纹、当前系统账号和临时登录公钥写入 SSH 用户证书。每条连接使用独立的 CA 和 SSH 主机密钥。发起端核对由双向 TLS 通道传回的主机公钥，目标端核对本次签发的证书、有效期、账号、CA 以及私钥持有证明。登录凭证有效期 5 分钟，已建立的终端可继续使用。直接撤权会切断当前连接。

「在其他浏览器打开」用于同机控制台登录。已通过认证的页面申请一次性链接，浏览器读取并清除 URL 片段，在同源请求中兑换凭据。客户端只接受最近一次生成且未满 60 秒的凭据。换浏览器后可以打开新终端，已连接的终端仍归原页面使用。设备邀请和远程 SSH 授权各自独立。

### 代码入口

| 要改的行为 | 首先查看 |
| --- | --- |
| 邀请、审批、虚拟 IP、成员关系 | [服务端 Registry](cmd/registry/src/protocol.rs)、[客户端登记协议](client/registry.mjs) |
| 多网络恢复、成员变化、权限隔离 | [Groups](client/src/groups.rs)、[本机身份与配置](client/src/identity.rs) |
| 网络连接与转发 | [网络管理](client/src/network.rs)、[进程桥接](client/bridge.mjs)、[EasyTier 适配](src/easytier.js) |
| 下载协议选择与断点续传 | [接收端策略](src/adaptive.js)、[分块传输](src/peer.js)、[回环适配器](client/transport/src/main.rs) |
| 插件接口、注册、授权和会话 | [SDK](client/src/sdk.rs)、[内置插件](client/src/plugins/mod.rs)、[宿主](client/src/main.rs)、[网关](client/src/gateway.rs) |
| SSH 认证与浏览器终端 | [内置 SSH 与 PTY](client/src/plugins/native_ssh.rs)、[系统 OpenSSH CA](client/src/plugins/ssh.rs)、[终端 WebSocket](client/src/terminal.rs)、[Web 客户端](client/web/Workspace.vue) |

## 当前优先事项和验收方法

Windows 打包时自动编译下载适配器。单独构建可运行 `cargo build --release --locked --manifest-path client/transport/Cargo.toml`，将生成的 `ictp-quic` 或 `ictp-quic.exe` 放到客户端的 `app/bin`。将 `ICTP_TEST_QUIC` 指向该文件的绝对路径后运行 `npm test`，可同时验证真实证书和并发传输。自动模式使用与下载 TCP 相同端口号的虚拟 UDP 入口，无需新开公网端口。辅助进程不可用时回退 TCP。

日常测试在 Windows 本机运行客户端和浏览器，Linux Docker 提供临时目标服务。按顺序运行构建和浏览器测试，结束后清理本轮启动的进程和容器。不要启动 Windows 虚拟机，安卓测试延期。记录虚拟网络两端各自的运行平台，区分宿主机进程和容器内的服务。

Windows 的整套测试程序统一解压到 `artifacts/web-test/ICTP2P`，每次使用随包提供的 EasyTier。更新前先退出这个目录中的测试进程，复用同一目录。版本号只放在 ZIP 文件名中。插件和邀请测试默认从该目录的 `app` 启动。

### 服务端能从两个方向查找设备

管理员侧栏、首页、设备和网络列表使用同一份 ICTP2P Registry 清单。设备详情按网络列出同网成员，标出所选设备。管理员可以修改网络名。EasyTier 只承担组网和引导。

目标是让管理员从两个列表都能找到同一份登记数据。以设备 A 同时加入家庭和工作网络、设备 B 只加入家庭网络为例。

| 操作 | 应看到的结果 |
| --- | --- |
| 打开家庭网络 | A、B 两个成员，各自的虚拟 IP、角色和最近同步时间 |
| 打开工作网络 | 只有 A，显示它在工作网络中的地址 |
| 按设备查看 A | 一台设备，两条网络成员记录。按设备身份去重，保留每个网络的角色和地址 |
| 暂停一个网络 | 保留成员记录。客户端仍可能同步，服务端没有收到暂停状态时不能推断其链路状态 |
| 从家庭网络移除 A | 家庭网络只剩 B。A 在工作网络的记录和功能不受影响 |
| 匿名或非管理员访问 | 拒绝读取网络和设备清单。管理员响应也不应包含私钥、组网密钥或邀请凭证 |

### SSH 在浏览器完成登录

内置 SSH 使用运行目标客户端的账号和权限，Windows 启动 PowerShell，Linux 使用默认 Shell。双方无需安装系统 OpenSSH。系统 OpenSSH 兼容模式通过 `client/terminal.mjs` 运行本机 SSH 客户端，支持密码和证书登录。

| 观察到的现象 | 检查位置及期望行为 |
| --- | --- |
| 成员已登记，无法打开服务列表 | 发起端检查选中的网络、对端直连状态和设备身份验证，显示具体失败项 |
| 未显示内置 SSH | 确认双方至少为 0.3.3，目标端在当前网络开启内置 SSH 并单独授权来源设备。旧权限不能继承 |
| 已开启系统 OpenSSH CA，设备页没有系统 OpenSSH 入口 | 目标端检查系统 OpenSSH 插件、监听端口和来源设备的授权。CA 只承担签发职责 |
| 签发成功，登录被拒绝 | 目标端检查 `sshd` 实际应用的 CA 信任、账号和来源地址。转发到回环地址时，旧 VPN 网段的 `Match Address` 规则可能不匹配 |
| 普通 SSH 没有 CA | 在浏览器提供支持的登录方式及可理解的认证反馈。仅给出命令时仍属兼容路径 |
| 已登录后撤销访问 | 终止相关会话、关闭连接、清理临时凭据并拒绝重连。已签出的证书本身在到期前仍有效 |

浏览器验收要实际输入命令、检查远端账号和回显、调整终端尺寸并断开。另测未授权账号、错误凭据和目标 SSH 服务停止。不要为排障关闭主机身份验证或扩大系统信任范围。

### 远程桌面在浏览器完成操作

0.3.1 的 [桌面组件](client/web/Desktop.vue) 使用 IronRDP，在浏览器内处理登录、画面和键鼠操作。[本机 RDP 适配](client/rdp.mjs) 只连接经宿主授权的会话端口，每次签发一次性 WebSocket 凭证，核对目标证书指纹。验收时在目标机打开测试窗口，在发起端通过浏览器输入文本，确认目标显示变化，再从目标端撤权检查会话结束。分别报告 RDP 端口可达、系统认证成功和浏览器交互成功。

## 开发和验证

从 [插件开发说明](plugins/README.md) 开始。Windows 构建依赖与发布步骤见 [项目说明](README.md#客户端邀请与版本发布)。在仓库根目录按改动范围选用以下命令。

| 命令 | 能验证的范围 |
| --- | --- |
| `cargo test --locked --manifest-path cmd/registry/Cargo.toml` | 邀请到期、重复使用与审批权限等服务端逻辑 |
| `npm.cmd --prefix client/web ci` 后运行 `npm.cmd --prefix client/web run build` | 前端类型检查与打包 |
| `python desktop/build.py` | Windows 便携包构建 |
| `python scripts/windows-update-lab.py` | 使用临时启动器验证 Windows 更新程序。损坏包、越界路径应在退出前被拒绝，正常包原地安装，启动失败时回滚并启动原版本 |
| `python -m zipfile -e artifacts/ICTP2P-Windows-x64.zip artifacts/web-test` | 准备独立测试目录 |
| `node scripts/invite-lab.mjs artifacts/web-test/ICTP2P/app` | 双客户端入网、授权隔离、重启和移除。默认连接线上服务，设置 `ICTP_REGISTRY` 可切换到本地测试服务 |
| `node scripts/plugin-lab.mjs --native-ssh` | 在 Windows Edge 生成一次性链接，用 Chrome 验证登录和拒绝重复使用，从插件中心连接设备，核实账号、终端尺寸、撤权和拒绝重连 |
| `node scripts/plugin-lab.mjs /app --native-ssh-headless` | 在无 OpenSSH 的 Linux 容器以普通用户运行。需要 Node、应用目录 `/app` 和其中的 Linux 版 `bin/ictp-client`、`bin/easytier-core`、`bin/easytier-cli`。检查 22 端口、交互终端和撤权 |
| `node scripts/plugin-lab.mjs artifacts/web-test/ICTP2P/app --ssh` | 双客户端、Docker OpenSSH 测试账号、WebSocket 登录、撤权和下载注册 |
| `docker build -t ictp-xrdp:lab scripts/xrdp-lab` | 首次准备 Ubuntu 的 xrdp 和 xterm 测试镜像 |
| `node scripts/plugin-lab.mjs artifacts/web-test/ICTP2P/app --browser --desktop` | 在本机 Chrome 依次验证 SSH CA、密码登录、终端缩放以及远程桌面。通过画布点击登录、输入命令，在容器中检查测试账号创建的随机文件，再撤权 |
| `npm.cmd test` | Node.js 下载、调度和组网相关回归 |

浏览器测试要求本机安装 Chrome，先在 `client/web` 安装开发依赖。两个客户端都在 Windows 本机运行，Linux 容器仅提供服务。验收记录请写明发起端与目标端系统、浏览器、网络环境、实际完成的操作和仍需外部工具的步骤。不要把本机管理令牌、邀请链接或登录凭据写进记录。

### Windows 更新

`groups.rs` 在根客户端启动时通知 `registry.mjs` 检查版本。自动更新开关保存在用户数据目录的 `auto-update`，仅在启动时检查一次。手动更新和自动更新共用下载逻辑。浏览器不能指定安装路径、下载地址或校验值。

`Updater.cs` 使用程序目录内独立的临时目录，重新校验 ZIP 后解压。准备就绪才通知 `Launcher.cs` 通过本机接口正常退出。更新程序备份并替换包内文件，等待新启动器确认本机页面能响应。替换或启动失败时恢复已备份的文件，并尝试重新打开旧版。更新后的首次启动跳过检查，防止回滚后立刻重试。正式发布前还要用实际便携包验证重启、目录不变及配置恢复。
