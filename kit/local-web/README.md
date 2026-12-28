# 本机网页入口

供 network、ssh 两个插件静态链接，独立实例持有票据与浏览器会话。仅 loopback，不共享端口或身份，未经授权不可执行插件操作。Axum 负责 HTTP、请求大小限制与来源检查，rand 生成临时票据；没有后台服务。Windows / Linux。构建代价为 HTTP 栈，复用各插件的 Tokio 运行时。运行 `cargo test --manifest-path kit/local-web/Cargo.toml` 验证同一端口重启后的票据和会话隔离。通过各插件的浏览器联测验证一次性入口及拒绝重放。
