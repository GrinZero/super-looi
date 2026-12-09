//! Production-grade streaming HTTP (`fetch`) and WebSocket bindings for Runtime VM #2.
//! Every network transfer runs asynchronously on the Tokio runtime; QuickJS only receives
//! backpressure-driven chunks and frames.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rquickjs::{Ctx, Function, prelude::Async};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::{
    Message as WsMessage,
    client::IntoClientRequest,
    http::{HeaderName, HeaderValue},
};

struct HttpResponseState {
    response: reqwest::Response,
    bytes: usize,
}

struct HttpRequestSlot {
    cancel: watch::Sender<bool>,
    response: Arc<tokio::sync::Mutex<Option<HttpResponseState>>>,
}

const MAX_INFLIGHT_HTTP: usize = 64;
const MAX_INFLIGHT_WS: usize = 32;
const MAX_HTTP_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_WS_OUTBOUND_QUEUE: usize = 256;

struct WsSlot {
    outbound: mpsc::Sender<WsMessage>,
    inbound: Arc<tokio::sync::Mutex<mpsc::Receiver<Value>>>,
    cancel: watch::Sender<bool>,
}

fn json_result(res: Result<Value, String>) -> String {
    match res {
        Ok(value) => json!({ "value": value }).to_string(),
        Err(error) => json!({ "error": error }).to_string(),
    }
}

pub(crate) struct WorkerNetGuard {
    requests: Arc<Mutex<HashMap<String, HttpRequestSlot>>>,
    sockets: Arc<Mutex<HashMap<String, WsSlot>>>,
}

impl WorkerNetGuard {
    pub(crate) fn close_all(&self) {
        for (_, slot) in self.requests.lock().unwrap().drain() {
            let _ = slot.cancel.send(true);
        }
        for (_, slot) in self.sockets.lock().unwrap().drain() {
            let _ = slot.cancel.send(true);
        }
    }
}

pub(crate) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<WorkerNetGuard> {
    let requests = install_http(ctx)?;
    let sockets = install_websocket(ctx)?;
    Ok(WorkerNetGuard { requests, sockets })
}

fn install_http(ctx: &Ctx<'_>) -> rquickjs::Result<Arc<Mutex<HashMap<String, HttpRequestSlot>>>> {
    let requests: Arc<Mutex<HashMap<String, HttpRequestSlot>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(12)
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| rquickjs::Error::new_from_js_message("http", "client", e.to_string()))?;
    let no_redirect_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(8)
        .build()
        .map_err(|e| rquickjs::Error::new_from_js_message("http", "client", e.to_string()))?;

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_create",
            Function::new(ctx.clone(), move || -> String {
                let mut guard = requests.lock().unwrap();
                if guard.len() >= MAX_INFLIGHT_HTTP {
                    return String::new();
                }
                let id = uuid::Uuid::new_v4().to_string();
                let (cancel, _) = watch::channel(false);
                guard.insert(
                    id.clone(),
                    HttpRequestSlot {
                        cancel,
                        response: Arc::new(tokio::sync::Mutex::new(None)),
                    },
                );
                id
            })?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_cancel",
            Function::new(ctx.clone(), move |id: String| {
                if let Some(slot) = requests.lock().unwrap().remove(&id) {
                    let _ = slot.cancel.send(true);
                }
            })?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_open",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let requests = requests.clone();
                    let client = client.clone();
                    let no_redirect_client = no_redirect_client.clone();
                    async move {
                        let setup = (|| -> Result<_, String> {
                            let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let id = v["id"].as_str().ok_or("missing http id")?.to_owned();
                            let guard = requests.lock().unwrap();
                            let slot = guard.get(&id).ok_or("ABORT_ERR")?;
                            Ok((v, id, slot.cancel.subscribe(), slot.response.clone()))
                        })();

                        let mut tracked_id: Option<String> = None;
                        let outcome = async {
                            let (v, id, mut cancel, response_slot) = setup?;
                            tracked_id = Some(id.clone());
                            let url_str = v["url"].as_str().ok_or("missing url")?;
                            let url = reqwest::Url::parse(url_str).map_err(|e| e.to_string())?;
                            if !matches!(url.scheme(), "http" | "https") {
                                return Err(format!("Unsupported URL scheme: {}", url.scheme()));
                            }
                            let method = reqwest::Method::from_bytes(
                                v["method"].as_str().unwrap_or("GET").as_bytes(),
                            )
                            .map_err(|e| e.to_string())?;
                            let active_client = if v["redirect"].as_str() == Some("manual") {
                                &no_redirect_client
                            } else {
                                &client
                            };
                            let mut builder = active_client.request(method, url);
                            if let Some(timeout_ms) = v["timeoutMs"].as_u64() {
                                if timeout_ms > 0 {
                                    builder = builder.timeout(Duration::from_millis(timeout_ms));
                                }
                            }
                            if let Some(headers) = v["headers"].as_array() {
                                for pair in headers {
                                    if let (Some(k), Some(val)) =
                                        (pair[0].as_str(), pair[1].as_str())
                                    {
                                        builder = builder.header(k, val);
                                    }
                                }
                            } else if let Some(headers) = v["headers"].as_object() {
                                for (k, val) in headers {
                                    if let Some(s) = val.as_str() {
                                        builder = builder.header(k, s);
                                    }
                                }
                            }
                            if let Some(body_b64) = v["bodyBase64"].as_str() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(body_b64)
                                    .map_err(|e| e.to_string())?;
                                builder = builder.body(bytes);
                            } else if let Some(body_str) = v["body"].as_str() {
                                builder = builder.body(body_str.to_owned());
                            }

                            let received = tokio::select! {
                                _ = cancel.changed() => {
                                    requests.lock().unwrap().remove(&id);
                                    return Err("ABORT_ERR".into());
                                }
                                res = builder.send() => res.map_err(|e| e.to_string())?,
                            };
                            let status = received.status().as_u16();
                            let status_text = received
                                .status()
                                .canonical_reason()
                                .unwrap_or("")
                                .to_owned();
                            let final_url = received.url().to_string();
                            let headers: Vec<(String, String)> = received
                                .headers()
                                .iter()
                                .filter_map(|(k, v)| {
                                    v.to_str()
                                        .ok()
                                        .map(|s| (k.as_str().to_owned(), s.to_owned()))
                                })
                                .collect();
                            *response_slot.lock().await = Some(HttpResponseState {
                                response: received,
                                bytes: 0,
                            });
                            Ok(json!({
                                "status": status,
                                "statusText": status_text,
                                "url": final_url,
                                "headers": headers,
                            }))
                        }
                        .await;
                        if outcome.is_err() {
                            if let Some(id) = tracked_id {
                                requests.lock().unwrap().remove(&id);
                            }
                        }
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_read",
            Function::new(
                ctx.clone(),
                Async(move |id: String| {
                    let requests = requests.clone();
                    async move {
                        let setup = {
                            let guard = requests.lock().unwrap();
                            guard
                                .get(&id)
                                .map(|r| (r.cancel.subscribe(), r.response.clone()))
                                .ok_or_else(|| "ABORT_ERR".to_owned())
                        };
                        let outcome = async {
                            let (mut cancel, response_slot) = setup?;
                            let mut guard = response_slot.lock().await;
                            let state = guard.as_mut().ok_or("HTTP response closed")?;
                            let chunk = tokio::select! {
                                _ = cancel.changed() => {
                                    requests.lock().unwrap().remove(&id);
                                    return Err("ABORT_ERR".into());
                                }
                                next = state.response.chunk() => next.map_err(|e| e.to_string())?,
                            };
                            if let Some(bytes) = chunk {
                                state.bytes += bytes.len();
                                if state.bytes > MAX_HTTP_BODY_BYTES {
                                    requests.lock().unwrap().remove(&id);
                                    return Err("HTTP response body limit exceeded".into());
                                }
                                let encoded =
                                    base64::engine::general_purpose::STANDARD.encode(&bytes);
                                Ok(json!({ "base64": encoded }))
                            } else {
                                requests.lock().unwrap().remove(&id);
                                Ok(Value::Null)
                            }
                        }
                        .await;
                        if outcome.is_err() {
                            requests.lock().unwrap().remove(&id);
                        }
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    Ok(requests)
}

fn install_websocket(ctx: &Ctx<'_>) -> rquickjs::Result<Arc<Mutex<HashMap<String, WsSlot>>>> {
    let sockets: Arc<Mutex<HashMap<String, WsSlot>>> = Arc::new(Mutex::new(HashMap::new()));

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_connect",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let sockets = sockets.clone();
                    async move {
                        let outcome = async {
                            let v: Value =
                                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let url = v["url"].as_str().ok_or("missing websocket url")?;
                            {
                                let guard = sockets.lock().unwrap();
                                if guard.len() >= MAX_INFLIGHT_WS {
                                    return Err("ENOBUFS: too many open websockets".into());
                                }
                            }
                            let mut req = url
                                .into_client_request()
                                .map_err(|e| format!("ws.request: {e}"))?;
                            if let Some(headers) = v["headers"].as_object() {
                                for (k, val) in headers {
                                    if let Some(s) = val.as_str() {
                                        let name = HeaderName::from_bytes(k.as_bytes())
                                            .map_err(|e| format!("ws.header.name {k}: {e}"))?;
                                        let value = HeaderValue::from_str(s)
                                            .map_err(|e| format!("ws.header.value {k}: {e}"))?;
                                        req.headers_mut().insert(name, value);
                                    }
                                }
                            }
                            if let Some(protocols) = v["protocols"].as_array() {
                                let joined: Vec<&str> =
                                    protocols.iter().filter_map(|p| p.as_str()).collect();
                                if !joined.is_empty() {
                                    let value = HeaderValue::from_str(&joined.join(", "))
                                        .map_err(|e| format!("ws.protocol: {e}"))?;
                                    req.headers_mut().insert("sec-websocket-protocol", value);
                                }
                            }

                            let (stream, resp) = tokio_tungstenite::connect_async(req)
                                .await
                                .map_err(|e| format!("ws.connect: {e}"))?;
                            let protocol = resp
                                .headers()
                                .get("sec-websocket-protocol")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_owned();

                            let (mut ws_sink, mut ws_stream) = stream.split();
                            let (out_tx, mut out_rx) =
                                mpsc::channel::<WsMessage>(MAX_WS_OUTBOUND_QUEUE);
                            let (in_tx, in_rx) = mpsc::channel::<Value>(256);
                            let (cancel_tx, mut cancel_rx) = watch::channel(false);

                            let id = uuid::Uuid::new_v4().to_string();
                            let cleanup_id = id.clone();
                            let cleanup_sockets = sockets.clone();

                            tokio::spawn(async move {
                                loop {
                                    tokio::select! {
                                        _ = cancel_rx.changed() => {
                                            let _ = ws_sink.send(WsMessage::Close(None)).await;
                                            let _ = ws_sink.close().await;
                                            break;
                                        }
                                        maybe_out = out_rx.recv() => {
                                            match maybe_out {
                                                Some(msg) => {
                                                    let is_close = matches!(msg, WsMessage::Close(_));
                                                    if let Err(err) = ws_sink.send(msg).await {
                                                        let _ = in_tx.send(json!({
                                                            "type": "error",
                                                            "message": format!("ws.send: {err}"),
                                                        })).await;
                                                        break;
                                                    }
                                                    if is_close {
                                                        let _ = ws_sink.close().await;
                                                        break;
                                                    }
                                                }
                                                None => {
                                                    let _ = ws_sink.close().await;
                                                    break;
                                                }
                                            }
                                        }
                                        maybe_in = ws_stream.next() => {
                                            match maybe_in {
                                                Some(Ok(WsMessage::Text(text))) => {
                                                    if in_tx.send(json!({ "type": "text", "data": text.as_str() })).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                Some(Ok(WsMessage::Binary(bytes))) => {
                                                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                                    if in_tx.send(json!({ "type": "binary", "base64": b64 })).await.is_err() {
                                                        break;
                                                    }
                                                }
                                                Some(Ok(WsMessage::Ping(payload))) => {
                                                    let _ = ws_sink.send(WsMessage::Pong(payload)).await;
                                                }
                                                Some(Ok(WsMessage::Pong(_))) => {}
                                                Some(Ok(WsMessage::Close(frame))) => {
                                                    let (code, reason) = frame
                                                        .map(|f| (u16::from(f.code), f.reason.to_string()))
                                                        .unwrap_or((1000, String::new()));
                                                    let _ = in_tx.send(json!({
                                                        "type": "close",
                                                        "code": code,
                                                        "reason": reason,
                                                    })).await;
                                                    break;
                                                }
                                                Some(Ok(WsMessage::Frame(_))) => {}
                                                Some(Err(err)) => {
                                                    let _ = in_tx.send(json!({
                                                        "type": "error",
                                                        "message": format!("ws.recv: {err}"),
                                                    })).await;
                                                    break;
                                                }
                                                None => {
                                                    let _ = in_tx.send(json!({
                                                        "type": "close",
                                                        "code": 1006,
                                                        "reason": "connection closed",
                                                    })).await;
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                }
                                cleanup_sockets.lock().unwrap().remove(&cleanup_id);
                            });

                            sockets.lock().unwrap().insert(
                                id.clone(),
                                WsSlot {
                                    outbound: out_tx,
                                    inbound: Arc::new(tokio::sync::Mutex::new(in_rx)),
                                    cancel: cancel_tx,
                                },
                            );

                            Ok(json!({ "id": id, "protocol": protocol }))
                        }
                        .await;
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_send",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let sockets = sockets.clone();
                    async move {
                        let outcome = async {
                            let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let id = v["id"].as_str().ok_or("missing ws id")?;
                            let tx = {
                                let guard = sockets.lock().unwrap();
                                guard
                                    .get(id)
                                    .map(|s| s.outbound.clone())
                                    .ok_or("websocket closed")?
                            };
                            let msg = if let Some(text) = v["text"].as_str() {
                                WsMessage::Text(text.to_owned().into())
                            } else if let Some(b64) = v["base64"].as_str() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(b64)
                                    .map_err(|e| e.to_string())?;
                                WsMessage::Binary(bytes.into())
                            } else {
                                return Err("ws.send requires text or base64".into());
                            };
                            tx.send(msg)
                                .await
                                .map_err(|_| "websocket closed".to_owned())?;
                            Ok(Value::Null)
                        }
                        .await;
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_recv",
            Function::new(
                ctx.clone(),
                Async(move |id: String| {
                    let sockets = sockets.clone();
                    async move {
                        let inbound = {
                            let guard = sockets.lock().unwrap();
                            guard.get(&id).map(|s| s.inbound.clone())
                        };
                        let Some(inbound) = inbound else {
                            return json_result(Ok(Value::Null));
                        };
                        let mut rx = inbound.lock().await;
                        match rx.recv().await {
                            Some(ev) => json_result(Ok(ev)),
                            None => json_result(Ok(Value::Null)),
                        }
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_close",
            Function::new(ctx.clone(), move |id: String| {
                if let Some(slot) = sockets.lock().unwrap().remove(&id) {
                    let _ = slot.cancel.send(true);
                }
            })?,
        )?;
    }

    Ok(sockets)
}
