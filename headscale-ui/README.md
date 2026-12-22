# ICTP2P 组网管理页

`/console/` 是 Headscale 自带的中文管理页。Go 服务用 `embed` 打包页面和终端，运行时只需要一个 Headscale 容器。原有 Headplane 可以继续通过 `/admin/` 按需访问。

## 构建

在仓库根目录运行以下命令。构建需要 Docker BuildKit 以及访问 GitHub、Go 模块代理和 npm 的网络连接。

```sh
docker build -t localhost/ictp-headscale:0.29.8-6 ./headscale-ui
```

使用原有 Headscale 0.29.8 配置和数据卷，备份配置、数据库和密钥后替换 Compose 的 `image`，保留 `command: ["serve"]`。将组网域名的 HTTPS 443 端口反向代理给 Headscale，保留 `/ts2021` 的 WebSocket 升级头。`/console/`、`/api/`、`/ictp/ssh/` 和 `/key` 使用同一域名。可选的扫码跳转规则见 `register.nginx`，使用前确保 Nginx 的 `server_name` 是组网域名。

## 使用

在 `/console/` 用 Headscale 管理员 API 密钥登录。管理页提供设备入网审批、扫码、注册链接、用户和一次性密钥管理。重命名更新 Headscale 的设备名称，启用 MagicDNS 时同步影响 DNS 名称。

### 同一用户的设备互通

本项目用一个 Headscale 用户代表一个独立网络。把 [policy.hujson](policy.hujson) 放在服务器挂载到 `/etc/headscale` 的配置目录中，在 `config.yaml` 中设置以下内容。

```yaml
policy:
  mode: file
  path: /etc/headscale/policy.hujson
```

首次启用或变更文件路径时重启 Headscale。后续修改同一路径中的规则，先用 `headscale policy check -f /etc/headscale/policy.hujson` 校验，再向 Headscale 发送 `SIGHUP` 重载。此文件只允许同一用户的无标签设备相互访问。不同用户的设备、带标签设备和子网路由没有额外放行规则。组网审批时选对用户，网页临时节点也要使用与目标一致的入网身份。

加入网络无需登记 SSH 公钥。只用浏览器发起 Web SSH 的电脑无需安装本地客户端。通过命令行发起 SSH CA 登录的 Windows、Linux 或容器需登记来源公钥，作为 SSH 目标的电脑需让 OpenSSH 信任自己的 CA。上述 SSH 登录权限须分别授权。

在已上线设备旁点 **Web SSH**，保持管理页打开。核对目标设备的主机指纹后再确认登录。

- **SSH CA** 免密登录无需安装浏览器插件。先按下文第 2 步配置目标 OpenSSH 的 CA 信任，在 **SSH 授权 → 添加授权** 选择 **Web SSH · 入网用户**、目标设备及系统账号。若只有一组匹配项，网页自动选中身份并填入账号。点 **使用 SSH CA 连接** 后，浏览器生成一次性 Ed25519 密钥，管理页将公钥提交给 `POST /api/v1/ssh-ca/web`。服务核对管理员身份、入网密钥 ID、实际在线的临时节点、所属用户、目标和账号授权，只向这次会话的来源 IP 签发 5 分钟证书。临时私钥留在浏览器内存中。证书失败时不会自动改用密码。
- 未配置网页授权时，普通 OpenSSH 连接需要目标允许密码登录。可以在目标电脑执行 `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` 查看 ED25519 指纹。Linux 对应路径为 `/etc/ssh/ssh_host_ed25519_key.pub`。实际主机密钥算法以服务端协商结果为准。
- Tailscale SSH 需要目标设备支持并开启该功能，同时由 Headscale 策略授权。此模式使用组网身份认证。当前终端支持直接允许的 SSH 策略，交互式二次审批需要另外处理。

管理页在检查设备在线状态、机器公钥和地址后，签发一枚 2 分钟内可用一次的临时入网密钥。注册和申请证书都需要在有效期内完成。浏览器临时节点继承所选用户的网络权限。管理员可选择不同入网身份，网页授权适用于能使用该身份的管理页管理员。管理员 API 密钥只保存在管理页，终端窗口通过独立通信通道接收临时入网密钥和用户证书。断开、退出或关页时发起登出，意外离线由 Headscale 的临时节点过期机制清理。

浏览器通过 WebSocket 使用 DERP 中继传输加密流量。配置的 DERP 必须支持 HTTPS 和 WebSocket。设备之间原有的下载路径独立于网页终端。

## 命令行 SSH 免密登录

两台设备继续用官方 Tailscale 客户端加入 Headscale。来源设备按需调用 `ictp-ssh`，目标设备运行普通 OpenSSH Server，无需开启 Tailscale SSH。Headscale 负责审批和签发，终端连接走虚拟 IP，能直连时走点对点。Windows 或容器的来源授权与 Web SSH 分别管理，共用目标机器的 CA 信任配置。

### 1. 在来源设备登记公钥

1. 在 **SSH 授权 → 安装 SSH 客户端** 选择发起 SSH 的长期设备和系统架构。Windows、Linux、macOS 各提供 x64 和 ARM64。点 **生成安装命令**，将命令粘贴到该设备的普通用户 PowerShell 或终端。Windows 用户目录建议使用无空格英文路径。Linux 需要 `curl`、`sha256sum`，macOS 使用 `curl`、`shasum`。
2. 命令会校验下载文件、检查本机虚拟 IP、创建或复用本机密钥，并提交签名的公钥登记请求。安装码只针对选定设备，10 分钟内有效，生成新码会替换旧码。安装码和待审批申请只保存在服务端内存中，重启后需要重新生成。
3. 返回管理页点 **刷新**，对照设备终端显示的公钥指纹，10 分钟内点 **核对并批准**。已登记同一把公钥时可以重复安装。安装不会覆盖其他公钥，也不会自动授予登录权限。

安装程序将可执行文件、密钥和配置保存在 `~/.ssh/ictp/`。首次修改已有的 `~/.ssh/config` 时会在该目录下保存 `config.backup-*`，然后在原配置开头加入 `Include ictp/auto.conf`。要停用自动取证，只需移除这一行。客户端无需常驻。升级客户端可以重新生成并执行安装命令。

#### 可选的手动安装

在安装窗口选择 **单独下载**，或按下面的方法自行编译。下载文件的 SHA-256 清单位于 `/console/downloads/SHA256SUMS`。

在 `headscale-ui/ictp-ssh` 目录下使用 Go 1.26 或更高版本运行 `go build -mod=readonly -trimpath .`。也可在该目录用 Docker 构建，例如在 PowerShell 下生成 Windows 版本。

```powershell
docker run --rm -v "${PWD}:/src" -w /src -e GOOS=windows -e GOARCH=amd64 -e CGO_ENABLED=0 golang:1.27.3-alpine go build -trimpath -mod=readonly -o ictp-ssh.exe .
```

将程序放到用户的 PATH 目录，或用完整路径执行。把下面的域名替换为自己的 Headscale 地址。

```sh
ictp-ssh init https://hs.example.com
```

工具在 `~/.ssh/ictp/` 生成独立的 Ed25519 私钥 `identity`，并记录签发服务器。确保只有本人和系统管理员能读取私钥。在管理页进入 **SSH 授权**，找到来源设备，点 **登记来源公钥**，粘贴以 `ssh-ed25519` 开头的一整行，核对指纹。再次执行 `ictp-ssh public` 可以查看公钥。客户端无需管理员 API 密钥。

### 2. 让目标机器信任自己的 CA

在目标设备旁点 **创建目标 CA → 查看 CA 公钥**。仅在对应机器上保存该公钥，限制文件写权限为管理员。在 `sshd_config` 第一个 `Match` 之前添加下表对应的配置。如果已设置 `TrustedUserCAKeys`，先核对原文件，再把新公钥另起一行加到该文件，保留原有信任。

| 目标系统 | 配置文件 | 指定公钥文件 | 验证配置后应用 |
|---|---|---|---|
| Linux | `/etc/ssh/sshd_config` | `TrustedUserCAKeys /etc/ssh/ictp-ca.pub` | `sudo sshd -t` 成功后执行 `sudo systemctl reload ssh` 或 `sudo systemctl reload sshd` |
| Windows | `C:\ProgramData\ssh\sshd_config` | `TrustedUserCAKeys C:/ProgramData/ssh/ictp-ca.pub` | 管理员 PowerShell 执行 `sshd.exe -t`，成功后执行 `Restart-Service sshd` |

如只允许指定账号使用该 CA，可将上表的 `TrustedUserCAKeys` 放在专门的 `Match` 中。例如下面的配置只对 Windows 上的 `crli` 和来自虚拟网段的连接生效，追加到配置文件末尾即可。

```text
Match User crli Address 100.64.0.0/10,fd7a:115c:a1e0::/48
    TrustedUserCAKeys C:/ProgramData/ssh/ictp-ca.pub
```

目标账号必须已存在。组网策略和防火墙需允许来源访问目标 TCP 22，目标 sshd 必须能看到来源的真实虚拟 IP。保留可用的管理会话，验证新的登录方式后再决定是否调整密码登录。已在 Linux 实测服务端，Windows 验证了客户端及服务端配置解析。

### 3. 授权和连接

点 **添加授权**，选择来源、目标，填写目标系统账号。以 `tester` 和 `100.64.0.2` 为例，首次连接先核对主机指纹。

```sh
ssh tester@100.64.0.2
```

使用安装命令后，访问 `100.64.0.0/10` 或 `fd7a:115c:a1e0::/48` 内的虚拟 IP 时，客户端签名请求 `/ictp/ssh/targets` 获取本机获准访问的目标。每次只为匹配的账号和地址取证。首次批准或修改授权后，下次连接时生效。服务暂时不可达时，客户端可以复用上次的目标列表和未过期证书。

手动安装的用户可运行 `ictp-ssh tester@100.64.0.2`，也可以把 `ictp-ssh config tester@100.64.0.2` 的输出放在 `~/.ssh/config` 开头，单独配置一个账号。如果取证失败，原生 SSH 仍可能按现有配置尝试其他凭据。单独取证可用 `ictp-ssh cert tester@100.64.0.2`。

### 有效期和撤销

- 仅允许已登记的长期在线设备申请。客户端对目标地址、账号、时间和随机数签名，通过 HTTPS `POST /ictp/ssh/sign` 提交。两台设备均须在线，设备时钟与服务器偏差不超过 60 秒。证书限制来源虚拟 IP 和目标账号，每台目标各用一把 CA，默认只允许分配终端。
- 证书签发后 5 分钟到期，登录时剩余不足 20 秒会重新申请。**撤销** 立即停止新签发。已签发证书可用至到期，已建立的会话继续运行。移除来源公钥同时撤销该来源的授权。设备所有者、标签或机器身份不匹配会暂停签发，可用 **清理旧身份** 删除旧密钥和关联授权，再重新登记。
- `GET/POST /api/v1/ssh-ca` 使用 Headscale 管理员 API 认证。持有管理员密钥的人可以授权目标上的系统账号，请保护该密钥。签发私钥和授权保存在 Headscale 的 Noise 私钥同目录下的 `ictp-ssh/authority.json`，文件权限为 `0600`，需持久化并保护备份。若要完全撤去目标机器的信任，请从该机器删除对应 CA 公钥并重载 sshd。

## 维护

`pending.patch` 给 Headscale 增加待审批接口和网页路由。`ssh.patch` 基于该版本依赖的 Tailscale 1.104.4 浏览器客户端，增加主机指纹确认和密码认证。`build-client.sh` 生成 WebAssembly 和 xterm.js 终端资源。`app.js`、`ssh.js` 负责界面和浏览器事件。升级上游时重新核对补丁、测试和资源校验值。

Headscale 的 BSD 许可见 `LICENSE.headscale`。构建产物在 `/console/vendor/` 下包含 Go、Tailscale、xterm.js 和 FitAddon 的许可文本。
