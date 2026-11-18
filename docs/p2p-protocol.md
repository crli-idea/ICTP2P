# P2P 协议与模块接口草案

状态：**待实现的 `ictp-overlay/1` 协议草案**，不是当前 `/api/*`、`/peer/*` HTTP API 的实际行为。技术决策及语义以 [总体架构](p2p-architecture.md) 为准；字段冻结与依赖验证属于实现里程碑。

适用范围更新：本文的 SDP、DTLS、ICE 和 TURN 消息对应早期 WebRTC 应用级备选。新的 WireGuard 系统私网目标见 [ADR 0001](adr/0001-wireguard-private-network.md)；需要另行冻结 WireGuard 公钥绑定、端点协商和密文数据报中继协议，不能直接使用本文信令代替。

## 1. 约定与标识

所有控制文本使用 UTF-8 JSON；长度是 UTF-8 编码后的字节数。标识使用 ASCII，不信任显示名或客户端提供的物理地址作为身份。时间使用 UTC Unix 毫秒，期限以服务端签发时间和允许误差 60 秒检查；客户端本地单调时钟用于超时与测速。

| 标识 | 语义与范围 |
| --- | --- |
| `networkId` | 服务端生成 UUID；所有目录、地址和权限查询携带它 |
| `peerId` | `ed25519:` + 公钥规范编码 SHA-256 的小写十六进制；从经过验证的公钥计算 |
| `virtualIp` | 网络地址池内 IPv4 字符串，只用于该网络的 Overlay 名称解析 |
| `addressEpoch` | 单调递增地址绑定代次，数据库持久化 |
| `directoryVersion` | 每网络目录变更序号；缺号要求完整快照 |
| `controlEpoch` | 某身份的控制连接代次，服务端在成功认证后递增 |
| `sessionId` / `sessionEpoch` | 点对点会话 UUID / 会话重建代次；两个不同会话不能共享待确认流 |
| `connectionGeneration` | 本会话中 ICE restart 或候选路径变化的代次，绑定测量样本 |
| `jobId` / `chunkIndex` | 调度者作用域下的任务 / 块位置 |
| `attemptId` | 一次块派发 UUID；恢复不能重用旧 attempt 冒充新授权 |
| `streamId` / `seq` | 会话内流标识 / 单方向递增序号 |

### 签名编码

设备公钥使用 Ed25519 SPKI DER，二进制字段用无 padding 的 base64url。`peerId` 的哈希输入为该规范公钥 DER。签名对象采用 RFC 8785 JCS 规范化 JSON；签名本体不参与自身规范化，禁止 NaN、重复 JSON key 和未声明算法。使用成熟 JCS 实现并测试跨语言向量，不使用 `JSON.stringify` 代替规范化协议。

签名输入为 `UTF8("ICTP2P/1/<message-purpose>\n") || JCS(payload)`，不同消息使用不同 purpose，避免跨协议重放。私钥本地保存，初期文件权限限制为本用户；操作系统凭据库支持作为后续增强。

## 2. 网络加入和身份认证

初期网络管理员通过本地管理命令创建网络、签发有时限/次数限制的邀请。管理接口和普通设备接口分开授权。服务端凭证只给予成员身份和其角色；向节点下发下载/转发任务还需要该网络的 `scheduler` 权限。

| 角色 | 权限边界 |
| --- | --- |
| `admin` | 创建邀请、成员撤销、地址池/配额管理；不自动获得设备文件内容 |
| `scheduler` | 创建/取消授权任务、签发任务 capability、编排测速；需目标设备策略允许 |
| `worker` | 领取明确分配的源站下载任务，不可自行向其他设备下发任务 |
| `relay` | 接受授权路径上的应用块中继，不可任意修改汇聚目标 |
| `aggregator` | 接受明确授权的任务并保存最终文件，不开放任意路径写入 |

一个设备可以持有多个角色；本地禁用下载/中继/接收或设置磁盘限额时，网络角色不能覆盖用户的更严格设置。网络根可授权成员，但已固定的对端设备身份必须仍经设备密钥验证；网络管理员若主动改变信任策略，其影响需要显式审计。

成员证书 payload：

```json
{
  "v": 1,
  "networkId": "<uuid>",
  "peerId": "ed25519:<sha256-of-spki>",
  "devicePublicKey": "<base64url-spki>",
  "roles": ["worker"],
  "virtualIp": "10.203.0.8",
  "addressEpoch": 3,
  "serial": "<certificate-uuid>",
  "issuerKeyId": "<trusted-network-key-id>",
  "issuedAt": 0,
  "expiresAt": 0
}
```

示例中的 `<...>` 与时间 `0` 是占位，不是可直接提交的配置。签名外层为 `{payload, signature}`。客户端首次加入通过用户确认的服务器 HTTPS 身份和邀请获得网络根公钥，持久化其指纹；更换根必须经旧根签署的轮换声明或本地管理员确认，不能由普通目录消息静默替换。

### WSS 注册流程

1. 客户端连接 `wss://<server>/v1/control`，协商子协议 `ictp-overlay.v1`。连接尚未认证时不提供成员列表，也不能发送信令。
2. 服务端发送 `auth.challenge`，包含随机 32 字节 nonce、连接 ID 和 30 秒截止时间。
3. 客户端发送 `auth.prove`：公钥、已有成员证书或短期邀请，以及对 `{serverOrigin, connectionId, nonce, networkId, peerId}` 的签名。
4. 服务端检查 nonce 未使用、身份、邀请/证书和撤销状态；原子消耗邀请次数、创建/恢复地址绑定、递增 `controlEpoch`。
5. 服务端返回 `auth.accept`：成员证书、虚拟 IP、目录版本、心跳参数、已授权的服务能力与服务器时间。旧代控制连接收到 `session.replaced` 并断开。
6. 下发已授权成员快照。后续每条消息从连接上下文确定发送身份，不信任 JSON 中自报的 `fromPeerId`。

邀请失效、证书过期、已撤销等均不能自动回退为共享 token 登录。现有共享 token 只继续用于显式的 HTTP legacy 模式；迁移工具提示生成设备身份。

### WSS 连接约束

认证前 10 秒未提交认证消息即断开；所有消息有速率和大小上限。浏览器 UI 请求不允许仅因能打开静态网页就拥有设备角色；如未来浏览器接入控制 WSS，需要独立授权与 Origin 检查。

## 3. 控制消息

认证后的通用信封：

```json
{
  "v": 1,
  "type": "peer.connect.request",
  "requestId": "<uuid>",
  "networkId": "<uuid>",
  "controlEpoch": 7,
  "sentAt": 0,
  "expiresAt": 0,
  "body": {}
}
```

| 消息 | 方向 | body 核心字段 / 行为 |
| --- | --- | --- |
| `auth.challenge` / `auth.prove` / `auth.accept` | 双向 | 如上；认证前仅允许此组 |
| `heartbeat.ping` / `heartbeat.pong` | 双向 | `nonce, serverTime?`；不携带数据连接健康假设 |
| `directory.snapshot` | 服务端→Agent | `version, members[]`；成员含证书、在线状态、能力，不含私钥或邀请 |
| `directory.delta` | 服务端→Agent | `baseVersion, version, upserts[], removals[]`；版本缺口要求快照 |
| `directory.sync` | Agent→服务端 | `knownVersion`；允许返回增量或快照 |
| `member.renew` / `member.renewed` | 双向 | 当前证书序列号、挑战证明；返回新成员证书和租约信息 |
| `member.revoked` | 服务端→成员 | `peerId, certificateSerial?, revokedAt, directoryVersion`；关闭会话并停止相关任务 |
| `peer.connect.request` | Agent→服务端 | `targetPeerId, supportedTransports[], reason` |
| `peer.connect.grant` | 服务端→双方 | 有效会话授权，双方身份、成员证书代次、发起者、有效期与短期 ICE 配置 |
| `signal.offer` / `signal.answer` | Agent→服务端→目标 | `sessionId, sessionEpoch, signedSdp` |
| `signal.ice` | Agent→服务端→目标 | `sessionId, sessionEpoch, iceGeneration, signedCandidates` |
| `signal.ice.end` | 同上 | 当前 ICE generation 候选收集完成 |
| `peer.connect.failed` | Agent→服务端 | 失败码、阶段、是否尝试 TURN；不包含源站访问凭证 |
| `relay.credentials.request` / `relay.credentials` | 双向 | 与会话/网络授权绑定的短期 TURN 用户名、密码和到期时间 |
| `session.replaced` | 服务端→旧控制连接 | 当前身份被已验证新连接替代；不等于 IP 已释放 |
| `error` | 双向 | `requestId, code, retryAfterMs?, detail`；detail 限长且脱敏 |

单条控制消息上限 64 KiB，其中 SDP 上限 48 KiB；ICE 候选每消息最多 16 个、每会话每代最多 128 个。超限按协议错误处理，不截断后继续。心跳与撤销事件优先于批量候选。需要其他限制时版本化调整。

公网服务只在授权成员之间转发信令，校验 session、双方身份、期限、消息预算，拒绝任意第三方目标。候选地址只发给授权对端，默认不写永久日志；域名候选如 mDNS 可能在异地不可解析，由 ICE 判定，不能据此伪造成功。

## 4. 会话授权和对端握手

`peer.connect.grant` 由网络服务签名，payload 至少包含：

```text
networkId, sessionId, sessionEpoch, initiatorPeerId, responderPeerId,
initiatorCertificateSerial, responderCertificateSerial,
initiatorAddressEpoch, responderAddressEpoch,
allowedServices[], issuedAt, expiresAt, nonce
```

`allowedServices` 由网络角色策略计算。过期 grant 不能建立新会话；已建立会话受成员证书、撤销和控制失联宽限期约束。

SDP 签名内容包括会话/网络/发送接收身份、ICE generation、完整 SDP、nonce、期限。DTLS 指纹必须从已验证签名 SDP 提取并与实际握手匹配，不能先交换明文数据再补认证。ICE 候选同样绑定 session/generation/双方身份，并递增序号。

DataChannel 打开后仅允许 `session.hello`，携带双方随机挑战、成员证书、grant、DTLS 双方指纹、session/generation 和完整上下文签名；双方发送确认且对端验证成功后进入 `READY`。会话是双向使用的，任务服务仍检查调用方是否具有调度权限。

同一设备对可有多候选物理路径，但每 generation 有明确选中路径；不允许同一已确认块同时向多个路径无控制发送。认证失败立即关闭会话，不自动降级到 HTTP。

### 会话状态机

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> SIGNALING: 请求/接收授权
  SIGNALING --> CONNECTING: 签名信令已验证
  CONNECTING --> AUTHENTICATING: ICE + DTLS 建立
  AUTHENTICATING --> READY_DIRECT: 直连候选且身份通过
  AUTHENTICATING --> READY_RELAY: TURN 候选且身份通过
  READY_DIRECT --> RECONNECTING: 断链/网络变化
  READY_RELAY --> RECONNECTING: 断链/重试直连
  RECONNECTING --> CONNECTING: ICE restart / 新会话
  CONNECTING --> FAILED: 无可用候选/期限到
  AUTHENTICATING --> FAILED: 指纹或身份失败
  FAILED --> IDLE: 允许重试且退避到期
  READY_DIRECT --> CLOSED: 撤销/证书过期/关闭
  READY_RELAY --> CLOSED: 撤销/证书过期/关闭
  CLOSED --> [*]
```

实现必须对每次状态变更输出原因、会话代次与时间；UI 中虚拟 IP 和 `READY` 状态分开显示。

## 5. 应用服务和模块边界

建议 TypeScript 风格接口，用于明确职责，**不是已存在的导出 API**：

```typescript
type PeerRef = { networkId: string; peerId: string; addressEpoch: number };
type VirtualAddress = { networkId: string; virtualIp: string };

interface PeerDirectory {
  resolve(address: VirtualAddress): PeerRef; // 离线可返回身份，不能返回伪造的可达状态
  get(peer: PeerRef): VerifiedMember;
  subscribe(listener: (delta: DirectoryDelta) => void): () => void;
}

interface Transport {
  request(peer: PeerRef, service: string, method: string,
          body: unknown, options: { signal?: AbortSignal; deadline: number }): Promise<unknown>;
  openStream(peer: PeerRef, service: string,
             metadata: unknown, options: { signal?: AbortSignal; deadline: number }): Promise<PeerStream>;
  connectionInfo(peer: PeerRef): ConnectionInfo; // 类型、generation、资源 ID 和候选统计
  close(peer: PeerRef, reason: string): Promise<void>;
}

interface PeerStream {
  id: string;
  write(bytes: Uint8Array, signal?: AbortSignal): Promise<void>; // 等待 credit/背压
  read(signal?: AbortSignal): AsyncIterable<Uint8Array>;
  end(): Promise<Receipt>;
  cancel(reason: string): Promise<void>;
}

interface ServiceHandler {
  // context 必须由认证连接创建，禁止调用者用 JSON 自报身份
  request(context: VerifiedPeerContext, method: string, body: unknown): Promise<unknown>;
  stream(context: VerifiedPeerContext, metadata: unknown, stream: PeerStream): Promise<void>;
}
```

`VerifiedMember`、`ConnectionInfo` 等是实现阶段需要定义的类型；最少字段在本文已有约束，不能用普通业务 JSON 随意替代认证上下文。HttpTransport 使用同样服务语义作为迁移适配，P2pTransport 负责会话而不是下载源 HTTP；源站 HTTP Range 继续在 origin 模块。

| 服务名 | 方法/操作 | 授权 |
| --- | --- | --- |
| `ictp.task.v1` | `assign`, `cancel`, `status`, `event` | assign/cancel 仅授权 scheduler；事件仅关联 attempt 中指定角色 |
| `ictp.transfer.v1` | `prepare`, `authorize`, `chunk`, `receipt`, `reconcile` | 验证调度者签名的任务能力、目标身份和字节范围 |
| `ictp.probe.v1` | `start`, `data`, `result` | 同网络授权成员；遵守样本和总流量上限 |
| `ictp.node.v1` | `info`, `settings`, `resource-report` | info 可读授权成员；settings 仅 owner/scheduler 策略允许角色 |

不能开放任意本机端口代理或 `fetch(url)` RPC 来替代服务注册。任务的下载 URL 是明确授权操作，后续可配置允许源站/网络范围；私网部署可按用户需要允许内网源，不把所有授权任务一律当非法。

## 6. DataChannel 帧与背压

会话包含一个可靠有序控制通道，以及按 transfer lane 分配的有限数据通道，数据不能长期阻塞控制确认。初期每会话最多 4 个 lane、16 个活跃流；Node WebRTC 实现对多通道/背压的支持必须在 M0 验证。

每个 DataChannel message 只包含一帧；线格式为：

```text
magic "ICTP" (4 bytes)
version (uint8 = 1)
frameType (uint8)
flags (uint16, network byte order)
headerLength (uint32, network byte order)
payloadLength (uint32, network byte order)
header (UTF-8 JSON, <= 4 KiB)
payload (binary, length exactly payloadLength)
```

总帧长不超过双方 SCTP max-message-size 与 16 KiB 中的较小值，包括 16 字节固定头和 JSON 头；协商上限小于 8 KiB 时拒绝该传输实现或使用经测试的更小帧，不能忽略对端限制。多字节整数遵循网络字节序。未协商类型、未知 flags、长度不一致或越界立即关闭违规流/会话。

| 帧类型 | 核心头字段 | 含义 |
| --- | --- | --- |
| `STREAM_OPEN` | `streamId, service, requestId, metadata` | 元数据上限通过小控制请求提交；超过帧长直接拒绝 |
| `STREAM_ACCEPT` | `streamId, receiveCreditBytes` | 接收方确认和初始窗口 |
| `DATA` | `streamId, seq, offset` | 连续流内偏移，拒绝越界；可靠通道不需另造丢包重传算法 |
| `WINDOW_UPDATE` | `streamId, creditSeq, consumedThrough, creditBytes` | 单调 credit 序号；重复更新不得重复增加额度 |
| `STREAM_END` | `streamId, totalBytes, sha256?` | 发送端完成，不等于接收已落盘 |
| `STREAM_RECEIPT` | `streamId, requestId, status, digest?` | 明确持久化/校验阶段结果 |
| `STREAM_CANCEL` / `STREAM_ERROR` | `streamId, code, detail?` | 取消、失效 attempt 或校验错误 |
| `PING` / `PONG` | `nonce, monoTimeEcho` | 应用 RTT；不替代 ICE consent |

初始接收窗口 256 KiB；收到并消费数据后回发窗口更新。发送同时受应用 credit、DataChannel `bufferedAmount` 阈值（初始高水位 512 KiB）和节点/路径带宽预算限制。所有排队总量有每会话/每节点上限，接收窗口不可无限扩张。取消/断链立即清理对应队列和额度，保留已落盘回执。

协议优先级：身份/撤销与取消 → 小任务状态 → 块回执 → 数据 → 主动测速。不能因为大文件填满队列使保活饥饿。

## 7. 下载任务和分块授权

调度者签名的 task capability 最少包含：

```text
networkId, schedulerPeerId, jobId, originVersion(size + etag/lastModified), taskManifestSha256,
downloaderPeerId, aggregatorPeerId, aggregatorAddressEpoch,
routePeerIds[], routeAddressEpochs[], chunkIndex, byteStart, byteEnd,
attemptId, routeGeneration, allowedServices, issuedAt, expiresAt
```

授权的具体下载 URL 与必要任务参数在加密任务通道发送，`taskManifestSha256` 绑定规范化后的完整 manifest（下载 URL、源站版本、最终目标、文件名、预期摘要及块定义），防止 capability 脱离原任务被套用；可变 URL 不写进永久日志。转发端只允许 capability 中前后相邻的认证身份；不能拿另一个任务的接收能力向任意成员写文件。最终聚合身份与代次固定，虚拟 IP 被重分配不能改变汇聚目标。

分块流程：

1. scheduler 在 aggregator 建立文件任务与预期元数据。
2. scheduler 为一个块生成新 attempt 和路径 capability，获得 aggregator 的接收授权确认后分配 downloader。
3. downloader 发起精确 HTTP Range，校验版本和大小，计算块 SHA-256。
4. 对每个应用跳转：`STREAM_OPEN(chunk metadata)` → `ACCEPT` → 数据 → `END` → 块校验。中继经下一跳返回最终回执再确认本跳。
5. aggregator 检查任务、attempt、授权路由、范围和摘要，偏移写入、fsync、持久化块记录，再回 `CHUNK_COMMITTED`。
6. 整文件摘要匹配可选的预期值后，原子发布最终文件并返回 `JOB_COMMITTED`；校验中不能显示文件已完成。

块中继可缓存当前块，但磁盘失败和缓存配额必须显式返回错误。传输中继 TURN 不参与块确认。

幂等键为 `(networkId, schedulerPeerId, jobId, chunkIndex)`；attempt 是当前写入授权，不作为最终文件块身份。重复已提交块摘要相同时返回原始回执；摘要不同时返回冲突。旧 attempt 对尚未提交块的写入必须拒绝；旧请求不能覆盖新 attempt 授权。

ACK 丢失时 scheduler 从 aggregator 对账，先查询后重派。网络切换不自动复用旧 `streamId`；新流可重发未确认块，第一阶段不承诺块内部字节级续传。摘要只证明传输完整性，恶意下载节点仍可提供错误源站内容，因此有可信预期摘要时必须验证整文件摘要。

## 8. 测速与调度协议

每个 probe 有调度者签名的短期预算：`probeId, from, to, connectionGeneration, maxBytes, maxDurationMs, expiresAt`。数据使用非全零、不可明显压缩的测试内容，不缓存同一个响应冒充传输。接收方回报实际接收字节与时间，发送方单独报告 RTT/发送耗时，调度器保存两者及异常差异。

对两个方向分别发送，双向连接不意味着容量对称。共享资源组在报告中显式标识：

```json
{
  "resourceId": "relay:<relay-id>:egress",
  "kind": "relay-egress",
  "capacityMbps": 100,
  "remainingBytes": 10737418240,
  "windowEndsAt": 0,
  "authority": "relay-service",
  "measuredAt": 0
}
```

TURN 外部配额权威与应用 scheduler 的限速分开；真正的硬配额必须由中继端执行。若 coturn 接入方式无法验证每网络/会话硬配额，M4 不能验收，仅客户端显示余额不算已实施预算控制。

容量变化、连接代次变化、节点离线、资源预算耗尽触发规划版本递增。先停止分配旧路径的新块，已在途块允许在授权期内完成；紧急撤销/断路则取消。记录 `plannedMbps` 和受限情况下的 `observedMbps`，不混成同一个指标。

## 9. 错误码与恢复动作

| 错误码 | 含义 | 客户端动作 |
| --- | --- | --- |
| `AUTH_REQUIRED` / `AUTH_INVALID` | 缺失或无效身份 | 停止业务，不以共享 token 自动重试 |
| `INVITE_EXPIRED` / `INVITE_USED` | 加入凭证失效 | 请求管理员重新签发 |
| `MEMBER_REVOKED` / `CERT_EXPIRED` | 成员权限不可用 | 关闭对应业务连接、暂停任务 |
| `ADDRESS_POOL_EXHAUSTED` | 无空闲虚拟地址 | 管理员扩池或按策略回收，不重复分配 |
| `STALE_DIRECTORY` / `STALE_ADDRESS_EPOCH` | 成员映射过旧 | 同步目录后按目标身份重试 |
| `PEER_OFFLINE` | 无近期控制心跳 | 已有连接单独核验，不假设一定断链 |
| `SIGNAL_EXPIRED` / `STALE_SESSION` | 旧信令/会话 | 丢弃，按新代重建 |
| `PEER_IDENTITY_MISMATCH` | 签名或 DTLS 指纹不匹配 | 立即关闭并报告，不尝试弱认证降级 |
| `ICE_FAILED` / `RELAY_UNAVAILABLE` | 无可用传输路径 | 退避重试或改路径，显式展示原因 |
| `RELAY_QUOTA_EXCEEDED` | 中继配额耗尽 | 禁用相关资源，尝试直连/其他授权路径 |
| `RATE_LIMITED` / `BUSY` | 控制/任务/流预算不足 | 遵循 retry-after；有界排队 |
| `TASK_FORBIDDEN` / `ATTEMPT_STALE` | 未授权或旧任务尝试 | 停止该请求并与 scheduler 对账 |
| `CHUNK_HASH_MISMATCH` / `ORIGIN_CHANGED` | 块错误或源站版本变化 | 不提交；版本变化整任务停止并提示 |
| `DISK_FULL` / `COMMIT_FAILED` | 落盘失败 | 不发提交回执，暂停接收新块 |
| `PROTOCOL_LIMIT_EXCEEDED` | 大小/序号/窗口违规 | 拒绝流，重复违规关闭会话 |

日志记录 network/peer/session/job 标识、错误阶段与字节统计；脱敏邀请、TURN 密码、URL 查询凭据、私钥和 SDP 候选详细内容。调试导出需用户主动选择。

## 10. 数据持久化与恢复

| 数据 | 存储权威 | 恢复原则 |
| --- | --- | --- |
| 网络、可信根、设备/撤销、IP 绑定与代次 | 服务端事务数据库 | 恢复地址而非恢复在线假象；唯一约束防重复地址 |
| 邀请使用次数、证书序列号 | 服务端事务数据库 | 消耗/签发与身份/IP 分配事务一致 |
| TURN 配额与计费窗口 | 中继配额权威 | 服务重启不能重置剩余额度，不相信客户端自报 |
| WSS/ICE/SDP/短期 TURN 凭证 | 有限寿命内存状态 | 服务重启重新认证/协商，不从磁盘重放连接 |
| 设备私钥和成员证书 | Agent 私有数据目录 | 身份稳定，禁止公开或多设备共用数据目录 |
| 下载任务、调度授权、已提交块摘要 | 调度端与 aggregator 各自持久化 | fsync 后确认，重启按 aggregator 已校验记录对账 |
| 测量历史 | 调度端持久化 | 绑定连接/资源版本，旧连接数据仅供历史展示 |

服务端预期表：`networks, devices, memberships, address_bindings, invitations, certificates, revocations, relay_budgets`。地址绑定唯一索引至少为 `(network_id, virtual_ip)` 和 `(network_id, peer_id)`；更新 `addressEpoch/directoryVersion` 与地址归属在同一事务完成。服务端单实例优先，后续多实例需要目录与会话协调，不依赖普通 JSON 文件争用。

数据库迁移、备份恢复及身份导出流程在实现阶段补充可执行工具与测试，不能要求用户直接修改数据库来恢复权限。
