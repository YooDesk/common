use axum::extract::ws::{Message, WebSocket};
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WsWriteError {
    Deadline,
    Transport,
}

// A peer that stops reading must not pin a stream subscription and its capture session.
pub(crate) async fn send_ws_message(socket: &mut WebSocket, message: Message) -> Result<(), WsWriteError> {
    tokio::time::timeout(Duration::from_secs(10), socket.send(message))
        .await
        .map_err(|_| WsWriteError::Deadline)?
        .map_err(|_| WsWriteError::Transport)
}

#[cfg(test)]
#[tokio::test]
async fn websocket_write_deadline_releases_stalled_connection() {
    use axum::extract::ws::{Message, WebSocketUpgrade};
    use axum::{routing::get, Router};
    use std::sync::Arc;

    // Bound both kernel buffers so filling them does not depend on macOS
    // autotuning or runner load; keep the production 10s deadline unchanged.
    let listening = tokio::net::TcpSocket::new_v4().unwrap();
    listening.set_send_buffer_size(4096).unwrap();
    listening.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let listener = listening.listen(128).unwrap();
    let address = listener.local_addr().unwrap();
    let url = format!("ws://{address}/");
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let done_tx = Arc::new(std::sync::Mutex::new(Some(done_tx)));
    let app = Router::new().route(
        "/",
        get(move |upgrade: WebSocketUpgrade| {
            let done_tx = done_tx.lock().unwrap().take().unwrap();
            async move {
                upgrade.on_upgrade(move |mut socket| async move {
                    // Fill the TCP receive window without relying on one frame's size.
                    let payload = axum::body::Bytes::from(vec![0; 1 << 20]);
                    let mut result = Ok(());
                    for _ in 0..256 {
                        result =
                            send_ws_message(&mut socket, Message::Binary(payload.clone())).await;
                        if result.is_err() {
                            break;
                        }
                    }
                    drop(socket);
                    let _ = done_tx.send(result);
                })
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let receiving = tokio::net::TcpSocket::new_v4().unwrap();
    receiving.set_recv_buffer_size(4096).unwrap();
    let stream = receiving.connect(address).await.unwrap();
    let (client, _) = tokio_tungstenite::client_async(url, stream).await.unwrap();
    let started = std::time::Instant::now();
    let result = tokio::time::timeout(Duration::from_secs(15), done_rx)
        .await
        .expect("stalled socket was not released")
        .unwrap();
    assert_eq!(result, Err(WsWriteError::Deadline));
    assert!(started.elapsed() >= Duration::from_secs(9));
    drop(client);
    server.abort();
}
