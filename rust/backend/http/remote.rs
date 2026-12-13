//! 原生图形/终端桥：只转发已配置目标，独立于 Gateway，认证沿用本地访问权威。
use super::router::RemoteProtocol;
use super::{
    auth::authenticate,
    response::{failure, require_request_id, success},
    AppState,
};
use crate::{
    access::{extract_ticket_candidate, AccessContext, TicketChannel},
    business::remote::{stream_profile, RemoteSession},
    json::ApiError,
};
use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocketUpgrade},
        Path, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;

fn protocol(value: &str) -> Result<(), ApiError> {
    if value.as_bytes() == crate::PLUGIN_ID.to_bytes() {
        Ok(())
    } else {
        Err(ApiError::not_found("capability not found"))
    }
}
pub(super) fn authorize(
    state: &AppState,
    headers: &HeaderMap,
    write: bool,
) -> Result<AccessContext, ApiError> {
    let context = authenticate(state, headers)?;
    context.require_scope("session.connect")?;
    if write {
        crate::access::require_exact_origin(
            headers.get("origin").and_then(|v| v.to_str().ok()),
            state.public_origin(),
        )?;
        require_request_id(headers.get("x-request-id"))?;
        let csrf = headers
            .get("x-csrf-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        state.access.require_csrf(&context, csrf)?;
    }
    Ok(context)
}
fn authorize_protocol(state: &AppState, headers: &HeaderMap, cap: &str, write: bool) -> Result<AccessContext, ApiError> {
    protocol(cap)?;
    authorize(state, headers, write)
}

pub(super) fn reply(result: Result<Value, ApiError>, headers: &HeaderMap) -> Response {
    let id = headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("remote");
    match result {
        Ok(v) => success(v, id).into_response(),
        Err(e) => failure(&e, id).into_response(),
    }
}
pub(super) fn created(result: Result<Value, ApiError>, headers: &HeaderMap) -> Response {
    let mut response = reply(result, headers);
    if response.status() == StatusCode::OK {
        *response.status_mut() = StatusCode::CREATED;
    }
    response
}
pub(super) fn find(
    state: &AppState,
    headers: &HeaderMap,
    cap: &str,
    id: &str,
    write: bool,
    scope: Option<&str>,
) -> Result<(Arc<RemoteSession>, AccessContext), ApiError> {
    let context = authorize_protocol(state, headers, cap, write)?;
    if let Some(scope) = scope {
        context.require_scope(scope)?;
    }
    let id = uuid::Uuid::parse_str(id)
        .map_err(|_| ApiError::invalid_request("invalid session id"))?;
    Ok((state.business.remote.find(&context, id, cap)?, context))
}

fn profiles(state: &AppState) -> std::sync::MutexGuard<'_, crate::connections::Catalog> {
    state.business.remote.profiles(&state.config).lock().unwrap()
}

pub async fn targets(
    State(state): State<Arc<AppState>>,
    Path(cap): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = authorize_protocol(&state, &headers, &cap, false).map(|owner| {
        let items = profiles(&state).snapshot();
        let visible = items.iter().filter(|target| {
            target.protocol == cap && state.access.permits_target(&owner, &cap, &target.id)
        });
        json!({"items":visible.map(|target| target.summary()).collect::<Vec<_>>(),
            "can_manage":owner.has_scope("targets.manage")})
    });
    reply(result, &headers)
}

pub async fn capabilities(
    State(state): State<Arc<AppState>>,
    Path(cap): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = authorize_protocol(&state, &headers, &cap, false).map(|_| {
        let (profile, features) = stream_profile(&cap, true);
        json!({"protocol_version":2, "stream_profile":profile, "supported_features":features,
            "limits":{"max_sessions":state.config.max_sessions,"frame_bytes":1048576},
            "media_status":"not_applicable"})
    });
    reply(result, &headers)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    protocol_version: u8,
    target_id: String,
    #[serde(default)]
    credential_ref: Option<String>,
    options: Value,
    client_features: Vec<String>,
}
pub async fn create(
    State(state): State<Arc<AppState>>,
    Path(cap): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let result = authorize_protocol(&state, &headers, &cap, true).and_then(|owner| {
        // Opaque RFB 不由桥解析输入；权限不完整时拒绝建立，不能将前端只看当安全边界。
        owner.require_scope("input.pointer")?;
        owner.require_scope("input.keyboard")?;
        if cap != "ssh" {
            owner.require_scope("screen.view")?;
        }
        let value = crate::json::parse_json_strict(&body)?;
        let fingerprint = format!("{:x}", Sha256::digest(serde_json::to_vec(&value).unwrap()));
        let body: Create = serde_json::from_value(value)
            .map_err(|_| ApiError::invalid_request("invalid session body"))?;
        if !state.access.permits_target(&owner, &cap, &body.target_id) {
            return Err(ApiError::forbidden("target outside Connector authorization"));
        }
        if body.protocol_version != 2
            || (cap != "ssh" && body.credential_ref.is_some())
            || !body.client_features.is_empty()
            || (!body.options.is_null() && body.options != json!({}))
        {
            return Err(ApiError::new(
                400,
                "unsupported_feature",
                "unsupported session options",
            ));
        }
        let configured = profiles(&state).snapshot();
        let target = configured.iter().find(|target| target.id == body.target_id && target.protocol == cap)
            .ok_or_else(|| ApiError::not_found("target not configured"))?;
        let id = require_request_id(headers.get("x-request-id"))?;
        if let Some(reference) = &body.credential_ref {
            state.business.remote.resolve_credential(owner.session_id, reference)?;
        }
        let jumps = target.jump_chain.iter().map(|id| {
            configured.iter().find(|target| target.id == *id).cloned()
                .ok_or_else(|| ApiError::invalid_request("jump host not configured"))
        }).collect::<Result<Vec<_>, _>>()?;
        let session = state.business.remote.create(
            owner,
            target.clone(),
            jumps,
            id,
            fingerprint,
            state.config.max_sessions,
        )?;
        if !session.preparing.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let monitored = session.clone();
            let access = state.access.clone();
            tokio::spawn(async move {
                let created = tokio::time::Instant::now();
                let mut tick = tokio::time::interval(Duration::from_secs(1));
                loop {
                    tick.tick().await;
                    if *monitored.cancel.borrow() { break; }
                    let owner = &monitored.owner;
                    if access.resolve(owner.session_id, owner.mode).is_err()
                        || (monitored.target.protocol != "ssh"
                            && !monitored.attached.load(std::sync::atomic::Ordering::SeqCst)
                            && created.elapsed() > Duration::from_secs(30))
                    {
                        monitored.close();
                        break;
                    }
                }
            });
            AppState::prepare(session.clone(), state.clone(), body.credential_ref);
        }
        Ok(session.info(&state.config.product_id))
    });
    created(result, &headers)
}

fn parse_profile(
    mut value: Value,
    id: Option<String>,
    cap: String,
) -> Result<(crate::connections::ConnectionTarget, Option<String>), ApiError> {
    let invalid = || ApiError::invalid_request("invalid connection profile");
    let fields = value.as_object_mut().ok_or_else(invalid)?;
    if fields.contains_key("id") || fields.contains_key("protocol") {
        return Err(invalid());
    }
    let revision = match fields.remove("expected_revision") {
        None | Some(Value::Null) => None,
        Some(Value::String(revision)) => Some(revision),
        _ => return Err(invalid()),
    };
    let id = id.unwrap_or_else(|| format!("user-{}", uuid::Uuid::new_v4()));
    fields.insert("id".into(), Value::String(id));
    fields.insert("protocol".into(), Value::String(cap));
    let mut target: crate::connections::ConnectionTarget =
        serde_json::from_value(value).map_err(|_| invalid())?;
    target.host = target.host.trim().trim_start_matches('[').trim_end_matches(']').into();
    target.certificate_sha256 = target.certificate_sha256.trim().replace(':', "").to_lowercase();
    for field in [&mut target.domain, &mut target.label, &mut target.username, &mut target.host_key] {
        *field = field.trim().into();
    }
    Ok((target, revision))
}

#[derive(serde::Deserialize)]
pub(super) struct TargetPath {
    capability: String,
    target_id: Option<String>,
}
pub async fn change_target(
    State(state): State<Arc<AppState>>,
    Path(TargetPath { capability: cap, target_id: id }): Path<TargetPath>,
    headers: HeaderMap,
    method: axum::http::Method,
    body: Bytes,
) -> Response {
    let is_new = id.is_none();
    let result = async {
        authorize_protocol(&state, &headers, &cap, true)?.require_scope("targets.manage")?;
        let value = crate::json::parse_json_strict(&body)?;
        tokio::task::spawn_blocking(move || {
            let mut catalog = profiles(&state);
            if let Some(ref id) = id {
                if !catalog
                    .snapshot()
                    .iter()
                    .any(|t| t.id == *id && t.protocol == cap)
                {
                    return Err(ApiError::not_found("connection not found"));
                }
            }
            if method == axum::http::Method::DELETE {
                let id = id.as_deref().ok_or_else(|| ApiError::not_found("connection not found"))?;
                let revision = value["expected_revision"].as_str().ok_or_else(|| {
                    ApiError::invalid_request("expected_revision required")
                })?;
                catalog.remove(id, revision)?;
                return Ok(None);
            }
            let (target, revision) = parse_profile(value, id, cap)?;
            catalog.put(target, revision.as_deref()).map(Some)
        })
        .await
        .map_err(|_| ApiError::new(500, "internal", "connection update failed"))?
    }
    .await;
    match result {
        Ok(Some(target)) => {
            let summary = Ok(json!(target.summary()));
            if is_new { created(summary, &headers) } else { reply(summary, &headers) }
        }
        Ok(None) => super::response::no_content(),
        Err(error) => reply(Err(error), &headers),
    }
}
pub async fn get(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    reply(
        find(&state, &headers, &cap, &id, false, None).map(|(session, _)| session.info(&state.config.product_id)),
        &headers,
    )
}
pub async fn close(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    match find(&state, &headers, &cap, &id, true, None) {
        Ok((session, _)) => {
            session.close();
            super::response::no_content()
        }
        Err(e) => reply(Err(e), &headers),
    }
}
pub async fn ticket(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let result = find(&state, &headers, &cap, &id, true, None).and_then(|(session, context)| {
        let channel = crate::json::parse_json_strict(&body)?
            .get("channel")
            .and_then(Value::as_str)
            .and_then(TicketChannel::parse)
            .ok_or_else(|| ApiError::invalid_request("invalid ticket channel"))?;
        let (ticket, expires) = state.access.issue_ticket(&context, channel)?;
        Ok(
            json!({"business_session_id":session.id,"channel":channel,"ticket":ticket,"expires_at":crate::timefmt::format_rfc3339(expires)}),
        )
    });
    reply(result, &headers)
}
fn ws_auth(
    state: &AppState,
    headers: &HeaderMap,
    cap: &str,
    id: &str,
    channel: TicketChannel,
) -> Result<Arc<RemoteSession>, ApiError> {
    protocol(cap)?;
    crate::access::require_exact_origin(
        headers.get("origin").and_then(|v| v.to_str().ok()),
        state.public_origin(),
    )?;
    let protocols = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let (ticket, bad) = extract_ticket_candidate(protocols.split(',').map(str::trim));
    if bad {
        return Err(ApiError::unauthenticated("invalid ticket"));
    }
    let context = match ticket {
        Some(t) => state.access.consume_ticket(t, channel)?,
        None => authenticate(state, headers)?,
    };
    if ticket.is_some()
        && headers.contains_key(axum::http::header::AUTHORIZATION)
        && authenticate(state, headers)?.session_id != context.session_id
    {
        return Err(ApiError::forbidden("stream ticket belongs to another access session"));
    }
    let id = uuid::Uuid::parse_str(id)
        .map_err(|_| ApiError::invalid_request("invalid id"))?;
    state.business.remote.find(&context, id, cap)
}
pub async fn stream(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let session = match ws_auth(&state, &headers, &cap, &id, TicketChannel::Stream).and_then(|s| {
        s.attach()?;
        Ok(s)
    }) {
        Ok(s) => s,
        Err(e) => return reply(Err(e), &headers),
    };
    let failed_upgrade = session.clone();
    ws.on_failed_upgrade(move |_| failed_upgrade.close())
        .protocols([match cap.as_str() {
            "vnc" => "binary",
            "rdp" => "rdcleanpath.v1",
            _ => "terminal.v1",
        }])
        .max_message_size(1 << 20)
        .max_frame_size(1 << 20)
        .on_upgrade(move |socket| async move {
            AppState::stream(socket, session.clone(), state).await;
            session.close();
        })
}

pub async fn credential(
    State(state): State<Arc<AppState>>,
    Path(cap): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if cap != "ssh" {
        return reply(Err(ApiError::not_found("not found")), &headers);
    }
    let result = authorize(&state, &headers, true).and_then(|owner| {
        let value = crate::json::parse_json_strict(&body)?;
        let credential: crate::business::remote::Credential = serde_json::from_value(value)
            .map_err(|_| ApiError::invalid_request("invalid credential body"))?;
        let kind = credential.kind.clone();
        let id = state.business.remote.credential(owner.session_id, credential, state.config.max_sessions)?;
        let expires = std::time::SystemTime::now() + Duration::from_secs(300);
        Ok(json!({"credential_ref":id, "kind":kind, "persist":false,
            "expires_at":crate::timefmt::format_rfc3339(expires)}))
    });
    reply(result, &headers)
}
/// 只读挑战摘要用于页面恢复；敏感回答永远不进入快照。
pub async fn challenges(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = find(&state, &headers, &cap, &id, false, None).map(|(session, _)| {
        let challenge = session.challenge.lock().unwrap().as_ref()
            .filter(|challenge| challenge.current(&session))
            .map(|challenge| challenge.info.clone());
        json!({
            "challenge": challenge,
            "error": session.error.lock().unwrap().clone(),
            "sftp_available": session.protocol.sftp_available(),
        })
    });
    reply(result, &headers)
}
pub async fn answer(
    State(state): State<Arc<AppState>>,
    Path((cap, id, cid)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let result = find(&state, &headers, &cap, &id, true, None).and_then(|(session, _)| {
        let value = crate::json::parse_json_strict(&body)?;
        let mut pending = session.challenge.lock().unwrap();
        let challenge = pending.as_mut()
            .filter(|challenge| challenge.info["id"] == cid && challenge.current(&session))
            .ok_or_else(|| ApiError::state_conflict("challenge is no longer current"))?;
        if value["kind"] != challenge.info["kind"] || !value["answer"].is_object() {
            return Err(ApiError::invalid_request("challenge answer mismatch"));
        }
        if matches!(value["kind"].as_str(), Some("host_key" | "certificate"))
            && value["answer"]["decision"] == "save"
        {
            return Err(ApiError::new(
                400,
                "unsupported_feature",
                "save the verified host fingerprint in server target configuration",
            ));
        }
        let tx = challenge.response.take().ok_or_else(|| {
            ApiError::state_conflict("challenge already answered")
        })?;
        tx.send(value["answer"].clone())
            .map_err(|_| ApiError::state_conflict("challenge expired"))?;
        Ok(json!({"accepted":true}))
    });
    reply(result, &headers)
}
pub async fn events(
    State(state): State<Arc<AppState>>,
    Path((cap, id)): Path<(String, String)>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let session = match ws_auth(&state, &headers, &cap, &id, TicketChannel::Events) {
        Ok(s) => s,
        Err(e) => return reply(Err(e), &headers),
    };
    let mut receiver = session.events.subscribe();
    ws.on_upgrade(move |mut socket|async move {
        let info=session.info(&state.config.product_id);
        let snapshot=json!({"v":2,"type":"session.snapshot","event_id":info["state_revision"],"business_session_id":session.id,"payload":info});
        if crate::http::send_ws_message(&mut socket, Message::Text(snapshot.to_string().into())).await.is_err(){return;}
        let mut revision = info["state_revision"].as_str().and_then(|value| value.parse::<u64>().ok()).unwrap_or(0);
        let terminal = |payload: &Value| matches!(payload["state"].as_str(), Some("closed" | "failed"));
        if !terminal(&info) {
            loop { tokio::select! {
                message = socket.recv() => match message {
                    Some(Ok(Message::Ping(p))) => {
                        if crate::http::send_ws_message(&mut socket, Message::Pong(p)).await.is_err() { break; }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                },
                event = receiver.recv() => {
                    let Ok(payload) = event else { break; };
                    let Some(next) = payload["state_revision"].as_str().and_then(|value| value.parse::<u64>().ok()) else { break; };
                    if next <= revision { continue; }
                    revision = next;
                    let done = terminal(&payload);
                    let event = json!({"v":2,"type":"session.state","event_id":payload["state_revision"],"business_session_id":session.id,"payload":payload});
                    if crate::http::send_ws_message(&mut socket, Message::Text(event.to_string().into())).await.is_err() || done { break; }
                }
            }}
        }
        let _=crate::http::send_ws_message(&mut socket, Message::Close(None)).await;
    })
}

#[cfg(test)]
#[test]
fn accepts_only_the_compiled_protocol() {
    let expected = env!("CARGO_PKG_NAME").strip_suffix("-plugin").unwrap();
    for candidate in ["rdp", "ssh", "vnc", "desk", "", "SSH"] {
        assert_eq!(protocol(candidate).is_ok(), candidate == expected);
    }
}

#[test]
fn profile_fields_and_identity_are_strict() {
    let profile = json!({"label":" Test ","host":" [::1] ","port":22,"certificate_sha256":" AA:BB "});
    let parse = |value| parse_profile(value, Some("existing".into()), "ssh".into());
    let (target, revision) = parse(profile.clone()).unwrap();
    assert_eq!(target.id, "existing");
    assert_eq!(target.protocol, "ssh");
    assert_eq!(target.host, "::1");
    assert_eq!(target.label, "Test");
    assert_eq!(target.certificate_sha256, "aabb");
    assert_eq!(target.root, "/");
    assert_eq!(revision, None);
    for field in ["id", "protocol", "unknown", "expected_revision"] {
        let mut invalid = profile.clone();
        invalid[field] = if field == "expected_revision" { json!(1) } else { json!("injected") };
        assert!(parse(invalid).is_err());
    }
}
