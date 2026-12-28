# 用户态虚拟网络 · network

独立常驻插件；管理器只通过协议 v2 调用它，不需要修改、编译或链接网络代码。Windows x64 / Linux x64 以同一源码构建。通过条件：两个真实管理器完成加入、审批、UDP 直连，分别验证拒绝申请、暂停、恢复、关闭和异常退出清理。集成数据仅放在隔离的 target 或 artifacts 目录。

依赖：peer 固定到 v2 提交，serde 处理消息。Tokio 调度后台同步、子进程和超时，reqwest 与 tokio-native-tls 校验协调服务和 WSS 引导。OpenSSL + josekit 实现现有服务要求的设备签名、逐成员 JWE；Linux vendored 需要 Perl、make 和 C 编译器，增加构建耗时和二进制大小。Windows 使用 Job Object，Linux 使用父进程退出信号收回 EasyTier。tempfile 负责私有状态的原子替换。无 TUN、不要求 Node、不会修改系统路由；外部 EasyTier 2.7.2 只在安装此插件的包中使用。
服务流使用 tokio-openssl 适配既有设备证书，标准库不支持异步双向 TLS。每条连接占用两个本机 socket 和 TLS 上下文，只对指定成员开放，需验证字节双向传输及断网关闭。

## 独立构建和运行

在 ICTP2P 仓库根目录执行。需已构建的协议 v2 管理器（`$PlugHelm` 为程序路径）。Windows 示例使用与 Rust 目标匹配的 OpenSSL 开发库及链接器。Linux 将 windows 换成 linux，管理器和插件使用同一目标平台。组网页在插件内由 Axum 和 [local-web](../kit/local-web/README.md) 提供，未装 SSH 也能使用。

```powershell
python network/tools/engine.py windows target/network-engine/windows
cargo build --release --locked --target-dir target --manifest-path network/Cargo.toml
python bundle.py $PlugHelm target/network-only --plugins network --network-engine target/network-engine/windows
.\target\network-only\plughelm.exe serve
```

管理器标准输入每行提交一条 JSON（新目录），打开页面后再发停止指令：

```json
{"id":1,"op":"enable","plugin":"network","revision":0}
{"id":2,"op":"start","plugin":"network"}
{"id":3,"op":"call","plugin":"network","command":"network.open","params":{}}
{"id":4,"op":"call","plugin":"network","command":"network.status","params":{}}
{"id":5,"op":"stop","plugin":"network"}
{"id":6,"op":"exit"}
```

初始为空是正常的。没有图形环境时使用管理器命令；`network.url` 只供同机浏览器使用。客户端需要兼容 ICTP Registry 的协调服务（默认 https://et.1663543.xyz/ictp，下接 /v1）和 EasyTier 公共引导（默认 wss://all.1663543.xyz/ictp/seed）。地址可在插件设置更改。测试 HTTP 只接受明确端口的 127.0.0.1。插件不包含服务端。每台设备单独初始化，不复制已运行的 data 目录。设备证书和私钥保存在 data/network 下，切换协调地址会切换本机身份。

1. A 点“创建网络”，再点“邀请设备”，把一次性邀请链接交给 B。
2. B 粘贴链接并申请，A 核对 B 的设备 ID 后允许加入。只有双方的真实链路出现“直连”才可传输；暂不提供数据中继。
3. 需要停止单网时点“暂停网络”，恢复时重新建链。每个网络独立运行 EasyTier；应用以网络 ID 和设备 ID 寻址。UDP 为用户态 P2P 传输，端口由运行时分配，系统没有新增 TUN 路由。

## 能力与隔离

[流契约与提供方替换](streams.md)适用于任意兼容消费者。宿主协议固定 v2；查询能力 `network.list`、`network.devices` 版本为 1，流能力 `network.accept`、`network.connect` 版本为 2。

- `network.list` / `network.status` / `network.requests` 查询快照；`network.devices` 参数为 `{"network":"网络 ID"}`。
- `network.create` 传 label，`network.invite` 传 network，`network.join` 传 link，`network.approve/reject` 传 network、request、target。`network.disconnect/resume` 传 network。它们和 `network.sync` 返回 task。用 `network.status` 传 task 轮询，done=true 后结果仅取一次。
- `network.accept/connect` 只接受已知网络、成员设备及服务名。仅授予可信插件；此权限可代表本机设备开放或发起业务流。服务协商经 v2；回环端口只接受一次本机票据，双方验证 proof。远端 TLS 1.3 双向固定成员证书，绑定网络 ID、密钥代数及服务名。管理器不传终端数据。每个已批准远端在此网有一个到固定网关的回环转发，不能指定任意目标。
- 约 5 秒同步成员，连续同步失败超过 30 秒后在下一次检查关闭网络；网络暂停、成员修订变化或插件停止都会丢弃对应连接，空闲连接用心跳检测意外断线。

## 验证

`cargo test --release --locked --manifest-path network/Cargo.toml` 验证密钥绑定与地址校验。独立运行 `python network/test/check.py $PlugHelm target/network-engine/windows`。双机实验见 [SSH 联测](../ssh/README.md)，同样四个参数也可传给 `network/test/pair.py` 单测邀请重用、拒绝、未领取票据失效、12 秒不续约回收与服务复用、64 KiB 双向校验、暂停持久化、重连和异常退出清理。
