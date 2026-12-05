# 公共代码与资源

本仓库维护唯一的 `product.json`、品牌图标、浏览器实现、协议契约和通用构建适配。消费仓库以 Git 子模块固定同一提交，不复制这些实现或维护单独的品牌配置。

自己的 UI，成熟组件使用 xterm.js/noVNC/IronRDP；RustDesk 官方 WebClient 只参考。LAN 用原生 HTTP/WS，远程 SDK 用 WebRTC/yamux/WSS。不能把 Gateway 当作局域网网页运行的前提。

不要全局无条件改写 fetch/WebSocket；兼容 shim 必须同源、同设备、可卸载，并保持 Cookie、Request、Abort 和关闭语义。路径统一来自产品元数据，私钥/口令不进入 URL/localStorage/日志。UI 功能必须与服务端 features 和权限一致。
