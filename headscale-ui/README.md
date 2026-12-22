# ICTP2P 组网管理页

`/console/` 是 Headscale 自带的中文管理页。Go 服务用 `embed` 打包页面和终端，运行时只需要一个 Headscale 容器。原有 Headplane 可以继续通过 `/admin/` 按需访问。

## 构建

在仓库根目录运行以下命令。构建需要 Docker BuildKit 以及访问 GitHub、Go 模块代理和 npm 的网络连接。

```sh
docker build -t localhost/ictp-headscale:0.29.8-2 ./headscale-ui
```

使用原有 Headscale 0.29.8 配置和数据卷，备份配置、数据库和密钥后替换 Compose 的 `image`，保留 `command: ["serve"]`。将组网域名的 HTTPS 443 端口反向代理给 Headscale，保留 `/ts2021` 的 WebSocket 升级头。`/console/`、`/api/` 和 `/key` 使用同一域名。可选的扫码跳转规则见 `register.nginx`，使用前确保 Nginx 的 `server_name` 是组网域名。

## 使用

在 `/console/` 用 Headscale 管理员 API 密钥登录。管理页提供设备入网审批、扫码、注册链接、用户和一次性密钥管理。重命名更新 Headscale 的设备名称，启用 MagicDNS 时同步影响 DNS 名称。

在已上线设备旁点 **Web SSH**，选择浏览器入网身份并填写目标机器的系统用户名。保持管理页打开。先通过可信渠道核对主机指纹，再确认登录。

- 标准 SSH 使用虚拟 IP 的 TCP 22 端口，目标电脑需要运行 SSH 服务、允许密码登录，并允许该虚拟网络身份访问。Windows 可以使用 OpenSSH Server。可以在目标电脑执行 `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` 查看 ED25519 指纹。Linux 对应路径为 `/etc/ssh/ssh_host_ed25519_key.pub`。实际主机密钥算法以服务端协商结果为准。
- Tailscale SSH 需要目标设备支持并开启该功能，同时由 Headscale 策略授权。此模式使用组网身份认证。当前终端支持直接允许的 SSH 策略，交互式二次审批需要另外处理。

管理页在检查设备在线状态、机器公钥和地址后，签发一枚 2 分钟内可用一次的临时节点入网密钥。这个时间只限制注册。浏览器临时节点继承所选用户的网络权限。管理页持有管理员密钥，终端窗口只接收临时入网密钥。密码只交给浏览器内的 Go SSH 客户端。断开、退出或关页时发起登出，意外离线由 Headscale 的临时节点过期机制清理。

浏览器通过 WebSocket 使用 DERP 中继传输加密流量。配置的 DERP 必须支持 HTTPS 和 WebSocket。设备之间原有的下载路径独立于网页终端。

## 维护

`pending.patch` 给 Headscale 增加待审批接口和网页路由。`ssh.patch` 基于该版本依赖的 Tailscale 1.104.4 浏览器客户端，增加主机指纹确认和密码认证。`build-client.sh` 生成 WebAssembly 和 xterm.js 终端资源。`app.js`、`ssh.js` 负责界面和浏览器事件。升级上游时重新核对补丁、测试和资源校验值。

Headscale 的 BSD 许可见 `LICENSE.headscale`。构建产物在 `/console/vendor/` 下包含 Go、Tailscale、xterm.js 和 FitAddon 的许可文本。
