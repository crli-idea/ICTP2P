# 组网能力与业务流

控制、授权与续约均走 PlugHelm v2。下表是能力版本，与宿主协议版本独立。消费者在 `uses` 声明所需能力，用户逐项绑定可信提供方。提供方 ID 可任意命名；SSH 不读取其他插件的文件或查找进程。以下为 SSH 所需的最小本机接口；跨设备的组网实现还需彼此兼容。

| 能力 | 版本 | 首次参数 | 结果 |
| --- | --- | --- | --- |
| network.list | 1 | `{}` | 网络数组，至少含 id、label |
| network.devices | 1 | `{"network":"…"}` | 成员数组，含 device、name、ip、local、direct；直连时含 link.latency_ms，含一条本机记录 |
| network.connect | 2 | network、device、service | 向指定成员发起一条流 |
| network.accept | 2 | network、device、service | 等待指定成员接入一次 |

网络与设备 ID 均为 43 字符的无填充 Base64URL。指定对端设备，不能用 IP 替代身份。service 为 1–48 个 ASCII 字母、数字、点、下划线或短横线，区分大小写。SSH 使用 `terminal.ssh`。只向可信插件授权流能力；目标端仍要单独允许这次业务访问。

## 一次连接

1. 目标端以 `network.accept`、发起端以 `network.connect` 请求各自本机通道。例：`{"network":"…","device":"…","service":"terminal.ssh"}`。首次省略 check、stream。
2. 返回对象含 port（1024–65535）、ticket、proof、stream、binding（各为独立的 43 字符无填充 Base64URL）。在签发后 8 秒内连接本机 `127.0.0.1:port`，写满 43 字节 ticket，不加换行。仅接收一次连接。读满 43 字节并与 proof 比对；SSH 等待 proof 最多 4 秒。失败即关闭。票据与会话材料不得记录、持久化或传给对端。
3. 等待读到单字节 `0x01` 后才开始双向字节传输；此前不得发送业务数据。待接入也要续约。当前提供方验证成员证书、网络、密钥代数、服务及 P2P 直连状态。未共享、校验失败或离线时连接关闭。只传该项业务数据，不允许代发管理请求。
4. 每 2 秒使用同一能力、相同方向和原三个参数，追加 `"check":true,"stream":"原 stream"`。仅接受 `{"ok":true,"binding":"原 binding"}`。**请求不携带 binding**，消费者须比较返回值。12 秒无成功续约，提供方关闭流并释放等待位置。任一端关闭、复核失败、超时或绑定变化时消费者立即结束会话。撤权由下一次复核发现，管理器不直接关闭套接字。
5. 重新绑定或重启后重新申请，不重放旧票据，不继承共享。没有提供方、禁用、未授权、繁忙、版本不符或超时均向用户报告，不隐式启动或切到另一提供方。

缺少参数返回 `missing_argument`，非法路由返回 `invalid_route`，非成员返回 `not_member`，网络不可用返回 `network_offline`，队列满返回 `busy`，过期或范围不符返回 `stale_stream`。协商后发生故障以 EOF 或连接错误结束，不把错误文本写入数据流。

验证：见 [SSH 的提供方替换测试](../ssh/README.md#测试)和 [双机流测试](README.md#验证)。
