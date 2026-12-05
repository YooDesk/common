# 浏览器传输来源

续作：同步本地媒体解码恢复上限。显式提供decoder-fence的V2客户端在恢复中只有真实renderer通知才清除3000ms预算，重复fence/key和未出画通知不续期；超时沿既有可靠视频退路关闭该流，暂停在同一失败媒体Peer上自动重开，保留信令与其他活跃流。未改RTO、授权、历史wire或五秒业务期限。5项回归已并入完整前端测试；构建通过，日志desk/artifacts/desk-decoded-recovery-tests-20261130.log。新Gateway候选6b604352…真实恢复用例被Shell_SystemDialog挡在源归属检查，未有运行通过结论。候选说明见protocol/desk-media-decoded-progress.md；原严格独立媒体、文件、FPS及输入门槛继续保留。

2026-11-30续作：从同工作区Gateway候选逐处适配三角色交互续传（carrier-lane-resume、lane session、preferred/control、rtc、resume-session），保留Desk已有差异。新增能力及TURN/WSS权限守卫、初始TURN失败原错误保留、原bind leaseVersion和当前交互路径。来源为本地独立实现，未写参考工作树。完整浏览器269项：268通过、1原跳过；测试日志在../artifacts/desk-role-resume-final-browser-tests.log。契约及运行边界见../../docs/carrier-lanes-resume-contract.md。

2026-11-30：本地新增 `packages/transport/carrier-lanes.js`，独立且未声明可用的三角色载体绑定校验；没有复制上游实现或改动既有协议。共享40向量覆盖严格JSON、通道可靠性和代次匹配，三项定向测试通过。实际多连接协商、每载体计量及弱网互通尚未接通，不代表运行隔离已实现。

`packages/transport/yamux.js` 和初始 yamux 回归来自本地 YoDesk 的 `web/yamux.js` / `web/test/yamux.test.mjs`，提交 `a41589d052887a15d209b83b7808ab784c72bf2b`。原文件摘要见 `packages/transport/source.json`。参考源文件没有许可证头，参考仓库根目录未找到 LICENSE 文件；保留该事实与本地来源，不虚构第三方授权。

当前适配增加了有界发送/流数、按实际消费补 credit、未知协议终止及作用域化 SDK 接口；原始分片、背压、半关闭用例继续保留。参考工作树只读，没有改写其源码。

HTTP 使用 http-parser-js，WS 帧使用 websocket-driver，SHA-1 握手摘要使用 @noble/hashes，Node 流/Buffer 的浏览器适配及全部依赖版本由 package-lock.json 固定。各 npm 包保留自身许可证；未整体复制参考项目 UI 或引入 RustDesk 服务端。
