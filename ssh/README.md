# 内置 SSH 终端

Windows / Linux 的独立 v2 插件。系统 SSH 客户端、服务和 22 端口都不是依赖。仅用 peer 调用已授权的[组网能力](../network/streams.md)，不指定提供方 ID；停用网络、关闭共享后，现有终端也要断开。验收在隔离的管理器数据根下使用 Windows 浏览器和无 sshd 的非 root Linux 容器，检查拒绝、授权、PTY 双向读写和撤权。

标准库没有 SSH、伪终端或 WebSocket：russh（ring 后端，构建需要 C 工具链）负责 SSH 两端；portable-pty 负责 ConPTY / Unix PTY，每会话有读写线程；Tokio、axum 提供本机网页和 WebSocket，serde 处理 JSON；浏览器用本地 xterm.js 渲染。仅构建时需要 npm，资源编入插件，不依赖公网 CDN。额外成本是插件体积、每个会话的 PTY 和 shell 进程。

## 启动

同一台电脑的两个插件通过 PlugHelm v2 绑定；远端也需要兼容的组网服务和 SSH 端点。组网需可用的 Registry 和引导节点。两台设备使用不同的初始数据根。Windows x64 示例，在 ICTP2P 仓库根目录设置好 `$PlugHelm` 后执行（[引擎与工具链要求](../network/README.md)）：

```powershell
python network/tools/engine.py windows target/network-engine/windows
npm.cmd ci --ignore-scripts --prefix ssh
cargo build --release --locked --target-dir target --manifest-path network/Cargo.toml
cargo build --release --locked --target-dir target --manifest-path ssh/Cargo.toml
python bundle.py $PlugHelm target/network-preview --plugins network ssh --network-engine target/network-engine/windows --accept-defaults
python integration/preview.py target/network-preview
```

Linux x64 用 npm、Linux 版管理器和 linux 引擎目录。脚本只适用于独立试用目录，对尚未选择的插件首次询问是否启用，默认否。已启用的插件随管理器启动并打开页面，手动禁用的插件跳过；回车重新开页，q 停止两个插件并退出。日常也可用已授权的托盘菜单或 ph 客户端打开 `network.open`、`ssh.open`。两个页面只有本机可访问，入口有效 60 秒且只能兑换一次。刷新页面后需重新打开。

1. 通过组网页创建网络，互发邀请并批准。两侧都要看到直连。进入 SSH 页后如有变化，点“刷新设备”。
2. **被连接端**选择允许来访的设备，点“允许所选设备连接一次”，核对网络和完整设备 ID。授权意味着授予目标普通账户的交互式终端权限，可以读写文件和运行程序。管理员或 root 进程拒绝共享。
3. **发起端**选择被连接设备，点“连接”。无需在发起端开启共享。仅运行一个本地账户的交互式 PTY，不提供 SSH 端口转发、文件子系统或任意账户切换。
4. 点断开或目标侧撤销授权。授权每次只接收一个会话，重连需重新允许。默认上限 30 分钟，设置 session_minutes 可调 1–120。退出 SSH 插件清除全部临时权限。只关闭目标端浏览器标签不会停止插件。

## 权限与诊断

`--accept-defaults` 在同时选择两个包时，向管理器显式绑定 ssh → network 的 list、devices（各 v1）及 connect、accept（各 v2）能力；不自动启用远程登录。不接受推荐设置时，分别通过管理器 stdin 提交如下请求，逐条获取最新 revision，并指定对应能力版本。替换提供方后重新授权会话，旧流不可迁移：

```json
{"id":1,"op":"grant","plugin":"ssh","command":"network.connect","version":2,"provider":"network","revision":0}
```

无桌面目标端可经受信任的用户管理通道提交 `ssh.allow` 或 `ssh.revoke`，参数为 `{"network":"网络 ID","device":"来访设备 ID"}`。allow 返回 pending 后检查 `ssh.status` 的 shares，ready 后才可使用。不要将授权命令或浏览器入口权限授予不可信插件。每次会话先由 network 校验设备证书和成员，再在已认证通道里交换临时 Ed25519 公钥，SSH 校验主机密钥及用户签名。没有共用密码或集中 SSH CA。网络插件不可用时不会回退到系统客户端。

## 测试

单独构建本插件后，`python ssh/test/check.py $PlugHelm` 在空目录测试禁用默认值、来源检查、一次性登录、提供方缺失、授权撤销、同一实例切换提供方及停止。浏览器和容器联测另需：

- Docker Desktop Linux 容器、ubuntu:24.04、Chrome、Node；执行 `npm.cmd install --prefix target/test/browser playwright-core --ignore-scripts`。
- Linux 版管理器与 network 的干净打包目录（使用 Linux 上的 bundle.py，仅选 network，不带 --accept-defaults）。复制到 target/test/network-linux。将 Linux SSH 二进制复制到 target/test/ssh-linux。
- 本仓库 [Registry](../cmd/registry/Cargo.toml) 对应的 Linux 测试可执行文件（支持 ICTP_REGISTRY_LISTEN 和工作目录下 admin-password），路径用 `$Registry` 指定，不属于插件包。

```powershell
python integration/preview_check.py $PlugHelm target/network-engine/windows
python -u integration/idle.py $PlugHelm target/network-engine/windows target/test/network-linux $Registry
python -u integration/ssh.py $PlugHelm target/network-engine/windows target/test/network-linux $Registry
```

空闲测试测量 Windows 侧管理器进程树（网络、SSH、单个直连网络引擎及辅助进程），不打开浏览器，预热 5 秒后采集 15 次，间隔约 1 秒加查询耗时。合计峰值超过 100,000,000 字节即失败，明细在 `target/test/idle-memory.json`。可重复添加 `--include-manager PID`，把当前其他管理器进程树一并计入同一采样，另存 `idle-combined.json`。同步确认预期插件在场，混合版本观察不等于正式全量验收。Docker 是另一台设备，不属于本机程序。

同一管理器下测 9 个 Windows 包时，在上述 `integration/idle.py` 命令末尾加 `--desktop <桌面发行包目录>`。只复制已构建的七个桌面插件及其分组，不要求相邻源码，不复制配置和身份。需交互式桌面且未运行其他托盘插件。脚本在固定的 `target/test/desktop-windows` 新建隔离包，已有目录则拒绝启动，退出后清理本次包。打开控制窗口，运行网络、SSH、更新、托盘、壁纸、截图和网盘插件，CLI 按需运行。截图暂停、托盘不折叠、网盘关闭自动修复，不应用壁纸；无活动 SSH 会话。每个采样点都要求 8 个插件、管理器和网络引擎在场，结果写入 `target/test/idle-desktop.json`。此项只验证该组合的空闲预算。

实验只用回环映射的临时协调服务和引导节点。测试在固定 artifacts/web-test/ICTP2P 目录重建测试配置，不能放个人数据。验证创建、邀请和审批、直连、网页终端、尺寸变化、撤权、关闭网络；截图在 target/test 下。此测试不代表公网 NAT 穿透率、Windows 作为被连接端或移动系统已通过。
