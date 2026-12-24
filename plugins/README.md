# ICTP2P 内置插件目录

六个插件都随 Windows 客户端安装和更新，首次运行时默认关闭。客户端在本地读取内置清单，离线也能查看版本和授权方式。

Rust 宿主在 [plugins/mod.rs](../client/src/plugins/mod.rs) 注册实现，构建时将每个插件的 `plugin.json` 嵌入程序。[SDK](../client/src/sdk.rs) 定义设备服务的 `start` 和 `open`。服务停止或授权被撤销时，宿主取消相应连接。下载插件使用独立令牌，不接受设备服务授权。

| 目录 | 目标端允许的操作 | 依赖 |
| --- | --- | --- |
| `ssh` | 连接指定 OpenSSH 服务 | 本机 sshd |
| `ca` | 为一个系统账号签发短期 SSH 证书 | SSH 授权与本机 ssh-keygen |
| `http` | 访问指定的本机网站 | 已运行的 HTTP 服务 |
| `rdp` | 连接本机 RDP 服务 | 已启用的 3389 端口和系统登录权限 |
| `agent` | 查看 Codex 和 Claude 同名进程计数 | 本机进程列表 |
| `download` | 管理下载、参与分块传输 | 独立下载令牌，走本机 Node.js 进程 |

验证发布包时，从项目根目录运行 `node scripts/plugin-lab.mjs <解压后的ICTP2P/app目录> --ssh`。测试运行两份客户端，使用独立数据目录和临时 Linux OpenSSH 容器，验证配对、授权撤销、插件关闭、短期签证和下载注册。省略 `--ssh` 可以跳过 Docker 依赖。
