use super::{remote, response};
use crate::business::remote::RemoteSession;
use axum::{
    routing::{any, get, post},
    Router,
};
pub use response::ApiResponse;
use std::sync::Arc;
#[path = "state.rs"]
mod state;
pub use state::{peer_addr, AppState};

pub(super) trait RemoteProtocol {
    fn routes(api: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
        api
    }
    fn prepare(_: Arc<RemoteSession>, _: Arc<AppState>, _: Option<String>) {}
    fn stream(
        socket: axum::extract::ws::WebSocket,
        session: Arc<RemoteSession>,
        state: Arc<AppState>,
    ) -> impl std::future::Future<Output = ()> + Send;
}

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/capabilities/", get(remote::capabilities))
        .route(
            "/connection-targets/",
            get(remote::targets).post(remote::change_target),
        )
        .route(
            "/connection-targets/{target_id}/",
            axum::routing::patch(remote::change_target).delete(remote::change_target),
        )
        .route("/credentials/", post(remote::credential))
        .route("/sessions/{id}/challenges/", get(remote::challenges))
        .route(
            "/sessions/{id}/challenges/{cid}/responses/",
            post(remote::answer),
        )
        .route("/sessions/", post(remote::create))
        .route("/sessions/{id}/", get(remote::get).delete(remote::close))
        .route("/sessions/{id}/stream-tickets/", post(remote::ticket))
        .route("/sessions/{id}/stream/", any(remote::stream))
        .route("/sessions/{id}/events/", any(remote::events));
    // Keep the capability path parameter consumed by the migrated handlers.
    Router::new()
        .nest(
            &format!("{}/webclient/{{capability}}/api/v2", state.product_prefix()),
            AppState::routes(api),
        )
        .with_state(state)
}

#[path = "websocket.rs"]
mod websocket;
pub(crate) use websocket::send_ws_message;
