use crate::access::{AccessAuthority, LoginLimiter};
use crate::business::BusinessHub;
use crate::config::Config;

use axum::extract::ConnectInfo;
use std::{net::SocketAddr, sync::Arc};

/// 应用共享状态。
pub struct AppState {
    /// 服务配置。
    pub config: Config,
    /// 访问权威。
    pub access: Arc<AccessAuthority>,
    /// 业务会话集合。
    pub business: Arc<BusinessHub>,
    /// 登录失败限流。
    pub limiter: LoginLimiter,
}

impl AppState {
    /// 产品前缀，例如 `/example-product`。
    pub fn product_prefix(&self) -> String {
        format!("/{}", self.config.product_id)
    }

    /// 允许的浏览器 Origin（精确匹配）。
    pub fn public_origin(&self) -> &str {
        &self.config.public_origin
    }
}

/// 提取调用方地址，供限流使用。
pub fn peer_addr(info: Option<&ConnectInfo<SocketAddr>>) -> Option<SocketAddr> {
    info.map(|ConnectInfo(addr)| *addr)
}
