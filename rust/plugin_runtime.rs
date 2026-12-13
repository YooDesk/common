#![allow(unsafe_code)]
//! Each DLL owns its Tokio runtime, protocol sessions and bounded loopback transport.
use crate::{
    access::{AccessAuthority, AccessPolicy, LoginLimiter},
    business::BusinessHub,
    config::Config,
    http::AppState,
    json::ApiError,
    plugin_abi::{self, Buffer, HostApi, PluginApi, ABI_VERSION, MAX_CONTROL_BYTES},
};
use axum::{http::StatusCode, middleware, response::IntoResponse};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{ffi::c_void, future::IntoFuture, sync::Arc, time::Duration};
use tokio::sync::watch;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    config: Config,
    service: bool,
    token: String,
}
struct Instance {
    business: Arc<BusinessHub>,
    stop: watch::Sender<bool>,
    #[cfg(backend_role = "desk")]
    sessions: watch::Sender<u32>,
    thread: Option<std::thread::JoinHandle<()>>,
}

pub(crate) fn error(message: impl Into<String>) -> ApiError {
    ApiError::new(503, "service_unavailable", message)
}
unsafe fn decode<T: serde::de::DeserializeOwned>(
    input: *const u8,
    len: usize,
) -> Result<T, ApiError> {
    if input.is_null() || len > MAX_CONTROL_BYTES {
        return Err(error("invalid plugin input"));
    }
    serde_json::from_slice(std::slice::from_raw_parts(input, len))
        .map_err(|_| error("invalid plugin request"))
}
unsafe fn response(output: *mut Buffer, result: Result<Value, ApiError>) -> i32 {
    if output.is_null() {
        return -1;
    }
    let envelope = match result {
        Ok(value) => json!({"data":value}),
        Err(error) => json!({"error":error}),
    };
    match serde_json::to_vec(&envelope) {
        Ok(bytes) => {
            *output = Buffer::owned(bytes);
            0
        }
        Err(_) => -1,
    }
}

unsafe extern "C" fn start(
    host: *const HostApi,
    input: *const u8,
    len: usize,
    handle: *mut *mut c_void,
    output: *mut Buffer,
) -> i32 {
    if host.is_null() || handle.is_null() || output.is_null() {
        return -1;
    }
    *handle = std::ptr::null_mut();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<Value, ApiError> {
            let host = *host;
            if host.abi_version != ABI_VERSION || host.struct_size != std::mem::size_of::<HostApi>()
            {
                return Err(error("host/plugin ABI mismatch"));
            }
            let start: Start = decode(input, len)?;
            #[cfg(backend_role = "remote")]
            let mut start = start;
            #[cfg(backend_role = "remote")]
            // The legacy shared catalog seeds each plugin once; subsequent writes must be isolated.
            if !start.config.connection_profiles_file.is_empty() {
                let legacy = std::path::Path::new(&start.config.connection_profiles_file);
                let own = legacy.with_extension(format!(
                    "{}.json",
                    env!("CARGO_PKG_NAME")
                        .strip_suffix("-plugin")
                        .ok_or_else(|| error("invalid plugin identity"))?
                ));
                if own.is_file() {
                    let raw = std::fs::read(&own)
                        .map_err(|_| error("plugin target catalog unavailable"))?;
                    let value = crate::json::parse_json_strict(&raw)?;
                    start.config.targets = serde_json::from_value(value)
                        .map_err(|_| error("invalid plugin target catalog"))?;
                    start
                        .config
                        .validate()
                        .map_err(|_| error("invalid plugin target configuration"))?;
                }
                start.config.connection_profiles_file = own.to_string_lossy().into_owned();
            }
            #[cfg(backend_role = "desk")]
            if !crate::desktop_runtime::accepts_policy(&start.config) {
                return Err(error(
                    "video reference policy requires the native Desk engine",
                ));
            }
            if start.token.len() != 64 {
                return Err(error("invalid plugin transport token"));
            }
            let policy = AccessPolicy::new(start.config.product_id.clone(), Vec::new());
            let access = Arc::new(AccessAuthority::from_host(policy, host)?);
            let (stop, shutdown) = watch::channel(false);
            #[cfg(backend_role = "desk")]
            let (sessions, events) = watch::channel(0u32);
            let (ready, started) = std::sync::mpsc::sync_channel(1);
            let thread = std::thread::Builder::new()
                .name(concat!(env!("PRODUCT_ID"), "-", env!("CARGO_PKG_NAME")).into())
                .spawn(move || {
                    if let Err(error) = serve(
                        start,
                        access,
                        shutdown,
                        ready,
                        #[cfg(backend_role = "desk")]
                        events,
                    ) {
                        tracing::error!(%error.message, "plugin runtime stopped");
                    }
                })
                .map_err(|_| error("plugin thread unavailable"))?;
            let (address, business) = match started.recv_timeout(Duration::from_secs(30)) {
                Ok(value) => value,
                _ => {
                    stop.send_replace(true);
                    let _ = thread.join();
                    return Err(error("plugin startup failed"));
                }
            };
            *handle = Box::into_raw(Box::new(Instance {
                business,
                stop,
                #[cfg(backend_role = "desk")]
                sessions,
                thread: Some(thread),
            })) as *mut c_void;
            Ok(json!({"address":address.to_string()}))
        },
    ));
    response(
        output,
        result.unwrap_or_else(|_| Err(error("plugin startup panicked"))),
    )
}

fn serve(
    start: Start,
    access: Arc<AccessAuthority>,
    shutdown: watch::Receiver<bool>,
    ready: std::sync::mpsc::SyncSender<(std::net::SocketAddr, Arc<BusinessHub>)>,
    #[cfg(backend_role = "desk")] events: watch::Receiver<u32>,
) -> Result<(), ApiError> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|_| error("plugin runtime unavailable"))?;
    runtime.block_on(async move {
        #[cfg(backend_role = "remote")]
        let business = {
            let _ = start.service;
            Arc::new(BusinessHub::new())
        };
        #[cfg(backend_role = "desk")]
        let business = Arc::new(crate::desktop_runtime::business(
            &start.config,
            start.service,
        ));
        let state = Arc::new(AppState {
            config: start.config,
            access,
            business: business.clone(),
            limiter: LoginLimiter::new(10.0, 10.0 / 60.0),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| error("plugin listener unavailable"))?;
        let address = listener
            .local_addr()
            .map_err(|_| error("plugin listener address unavailable"))?;
        let token = start.token;
        let app = crate::http::router(state).layer(middleware::from_fn(
            move |mut request: axum::extract::Request, next: middleware::Next| {
                let token = token.clone();
                async move {
                    use subtle::ConstantTimeEq;
                    let allowed = request
                        .headers_mut()
                        .remove(concat!("x-", env!("PRODUCT_ID"), "-plugin-token"))
                        .is_some_and(|provided| {
                            bool::from(provided.as_bytes().ct_eq(token.as_bytes()))
                        });
                    if !allowed {
                        return StatusCode::FORBIDDEN.into_response();
                    }
                    // All identity-bearing headers were checked by the public/Connector host boundary.
                    next.run(request).await
                }
            },
        ));
        let _ = ready.send((address, business.clone()));
        #[cfg(backend_role = "desk")]
        let worker = crate::desktop_runtime::supervise(
            start.service,
            business.clone(),
            shutdown.clone(),
            events,
        );
        let server = axum::serve(listener, app)
            .with_graceful_shutdown(wait_stop(shutdown.clone()))
            .into_future();
        tokio::pin!(server);
        let result = tokio::select! {
            result=&mut server => result.map_err(|_|error("plugin HTTP server failed")),
            _=wait_stop(shutdown.clone()) => {
                #[cfg(backend_role="remote")]
                business.remote.close_all();
                #[cfg(backend_role="desk")]
                crate::desktop_runtime::close_all(&business);
                let _ = tokio::time::timeout(Duration::from_secs(15), &mut server).await;
                Ok(())
            }
        };
        #[cfg(backend_role = "desk")]
        if let Some(worker) = worker {
            let _ = tokio::time::timeout(Duration::from_secs(5), worker).await;
        }
        result
    })
}

async fn wait_stop(mut stop: watch::Receiver<bool>) {
    while !*stop.borrow() {
        if stop.changed().await.is_err() {
            break;
        }
    }
}

unsafe extern "C" fn command(
    handle: *mut c_void,
    input: *const u8,
    len: usize,
    output: *mut Buffer,
) -> i32 {
    if handle.is_null() {
        return -1;
    }
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<Value, ApiError> {
            let instance = &*(handle as *const Instance);
            let request: Value = decode(input, len)?;
            #[cfg(backend_role = "desk")]
            return crate::desktop_runtime::command(
                &instance.business,
                &instance.sessions,
                request,
            );
            #[cfg(backend_role = "remote")]
            {
                let id = request["id"].as_u64().unwrap_or(0);
                match request["op"].as_str() {
                    Some("close.owner") => instance.business.remote.close_owner(id),
                    Some("close.all") => instance.business.remote.close_all(),
                    Some("access.renew") => {}
                    Some("session.event") => {
                        u32::try_from(id).map_err(|_| error("invalid session event"))?;
                    }
                    Some("ready") => return Ok(json!(true)),
                    _ => return Err(error("unsupported plugin operation")),
                }
                Ok(Value::Null)
            }
        },
    ));
    response(
        output,
        result.unwrap_or_else(|_| Err(error("plugin command panicked"))),
    )
}

unsafe extern "C" fn stop(handle: *mut c_void) {
    if handle.is_null() {
        return;
    }
    let mut instance = Box::from_raw(handle as *mut Instance);
    instance.stop.send_replace(true);
    if let Some(thread) = instance.thread.take() {
        if thread.join().is_err() {
            tracing::error!("plugin runtime panicked during shutdown");
        }
    }
}

unsafe extern "C" fn worker(input: *const u8, len: usize, output: *mut Buffer) -> i32 {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<Value, ApiError> {
            let args = decode::<Vec<String>>(input, len)?;
            #[cfg(backend_role = "desk")]
            return crate::desktop_runtime::worker(args);
            #[cfg(backend_role = "remote")]
            {
                let _ = args;
                Err(error("this plugin has no desktop worker"))
            }
        },
    ));
    response(
        output,
        result.unwrap_or_else(|_| Err(error("desk worker panicked"))),
    )
}

static API: PluginApi = PluginApi {
    abi_version: ABI_VERSION,
    struct_size: std::mem::size_of::<PluginApi>(),
    id: crate::PLUGIN_ID.as_ptr(),
    start,
    command,
    stop,
    free: plugin_abi::free,
    worker,
};

#[no_mangle]
pub extern "C" fn yd_plugin_v1() -> *const PluginApi {
    std::hint::black_box(concat!(
        "\0product:",
        env!("PRODUCT_ID"),
        "\0",
        env!("PRODUCT_DISPLAY_NAME"),
        "\0"
    ));
    &API
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use std::io::{Read, Write};

    unsafe extern "C" fn deny_access(
        _: *mut c_void,
        _: *const u8,
        _: usize,
        output: *mut Buffer,
    ) -> i32 {
        response(
            output,
            Err(ApiError::new(
                401,
                "unauthorized",
                "test host denies access",
            )),
        )
    }

    #[test]
    fn plugin_start_binds_authenticated_loopback_and_stop_releases_it() {
        let host = HostApi {
            abi_version: ABI_VERSION,
            struct_size: std::mem::size_of::<HostApi>(),
            context: std::ptr::null_mut(),
            access: deny_access,
            free: plugin_abi::free,
        };
        let mut input = json!({
            "config": {
                "product_id":env!("PRODUCT_ID"), "public_origin":"https://localhost:30443",
                "bind":"127.0.0.1:30443", "loopback_bind":"127.0.0.1:0",
                "certificate":"test-unused.pem", "private_key":"test-unused.key",
                "access_key_file":"test-unused-access.key", "enable_drm":false,
                "connection_profiles_file":std::env::temp_dir().join(format!("plugin-start-{}.json", uuid::Uuid::new_v4()))
            },
            "service":false, "token":"a".repeat(64)
        });
        if cfg!(backend_role = "desk") {
            input["config"]
                .as_object_mut()
                .unwrap()
                .remove("connection_profiles_file");
        }
        let input = serde_json::to_vec(&input).unwrap();
        let api = unsafe { &*yd_plugin_v1() };
        let id = unsafe { std::ffi::CStr::from_ptr(api.id) };
        assert_eq!(
            id.to_str().unwrap(),
            env!("CARGO_PKG_NAME").strip_suffix("-plugin").unwrap()
        );
        let mut handle = std::ptr::null_mut();
        let mut output = Buffer::empty();
        let status =
            unsafe { (api.start)(&host, input.as_ptr(), input.len(), &mut handle, &mut output) };
        let value: Value = unsafe { serde_json::from_slice(output.bytes().unwrap()).unwrap() };
        unsafe { (api.free)(output) };
        assert_eq!(status, 0);
        assert!(!handle.is_null(), "plugin startup failed: {value}");
        struct Stop(*mut c_void);
        impl Drop for Stop {
            fn drop(&mut self) {
                unsafe { (API.stop)(self.0) }
            }
        }
        let stop = Stop(handle);
        let command = |request: Value| {
            let input = serde_json::to_vec(&request).unwrap();
            let mut output = Buffer::empty();
            let status = unsafe { (api.command)(handle, input.as_ptr(), input.len(), &mut output) };
            assert_eq!(status, 0);
            let reply: Value = unsafe { serde_json::from_slice(output.bytes().unwrap()).unwrap() };
            unsafe { (api.free)(output) };
            reply
        };
        assert!(command(json!({"op":"ready"}))["data"].is_boolean());
        for request in [
            json!({"op":"session.event","id":u32::MAX}),
            json!({"op":"close.owner","id":42}),
            json!({"op":"close.all"}),
        ] {
            assert_eq!(command(request), json!({"data":null}));
        }
        for request in [
            json!({"op":"session.event","id":u64::from(u32::MAX)+1}),
            json!({"op":"unknown"}),
        ] {
            assert_eq!(command(request)["error"]["code"], "service_unavailable");
        }
        let address: std::net::SocketAddr =
            value["data"]["address"].as_str().unwrap().parse().unwrap();
        assert!(address.ip().is_loopback());
        let mut socket =
            std::net::TcpStream::connect_timeout(&address, Duration::from_secs(10)).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        socket
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut reply = String::new();
        socket.read_to_string(&mut reply).unwrap();
        assert!(
            reply.starts_with("HTTP/1.1 403"),
            "plugin token boundary rejected incorrectly: {reply}"
        );
        drop(socket);
        #[cfg(backend_role = "desk")]
        crate::desktop_runtime::check_routes(address);
        drop(stop);
        assert!(std::net::TcpStream::connect_timeout(&address, Duration::from_secs(1)).is_err());
    }
}
