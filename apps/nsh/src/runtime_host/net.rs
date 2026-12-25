//! Production-grade streaming HTTP (`fetch`) and WebSocket bindings for Runtime VM #2.
//! Every network transfer runs asynchronously on the Tokio runtime; QuickJS only receives
//! HTTP chunks and bounded WebSocket events.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rquickjs::{Ctx, Function, prelude::Async};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{WebPkiSupportedAlgorithms, verify_tls12_signature, verify_tls13_signature},
};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::{Notify, mpsc, watch},
};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream,
    tungstenite::{
        Message as WsMessage,
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue, Request, Response},
    },
};

struct HttpResponseState {
    response: reqwest::Response,
}

struct HttpRequestSlot {
    cancel: watch::Sender<bool>,
    response: Arc<tokio::sync::Mutex<Option<HttpResponseState>>>,
}

const MAX_INFLIGHT_HTTP: usize = 64;
const MAX_INFLIGHT_WS: usize = 32;
const MAX_WS_OUTBOUND_QUEUE: usize = 256;
// Queue and TLS pinning adapted from tassada400, tassada/super-looi
// 2e5c5f5, 47ffbd0 and 07a92de (GPL-3.0-only).
const MAX_WS_INBOUND_QUEUE: usize = 512;
const MAX_WS_INBOUND_BYTES: usize = 16 * 1024 * 1024;

fn payload_size(frame: &Value) -> usize {
    frame["data"]
        .as_str()
        .or_else(|| frame["base64"].as_str())
        .map_or(0, str::len)
}

struct WsInboundState {
    frames: VecDeque<Value>,
    closed: bool,
    queued_bytes: usize,
    dropped_data_frames: u64,
}

struct WsInboundQueue {
    state: Mutex<WsInboundState>,
    notify: Notify,
    capacity: usize,
}

impl WsInboundQueue {
    fn new(capacity: usize) -> Self {
        Self {
            state: Mutex::new(WsInboundState {
                frames: VecDeque::with_capacity(capacity.min(64)),
                closed: false,
                queued_bytes: 0,
                dropped_data_frames: 0,
            }),
            notify: Notify::new(),
            capacity: capacity.max(1),
        }
    }

    fn push_data(&self, value: Value) -> bool {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return false;
        }
        // Keep at least the most recent frame, even if it alone exceeds the byte budget.
        let size = payload_size(&value);
        while st.frames.len() >= self.capacity || st.queued_bytes + size > MAX_WS_INBOUND_BYTES {
            let Some(evicted) = st.frames.pop_front() else {
                break;
            };
            st.queued_bytes -= payload_size(&evicted);
            st.dropped_data_frames += 1;
        }
        st.queued_bytes += size;
        st.frames.push_back(value);
        drop(st);
        self.notify.notify_one();
        true
    }

    fn push_terminal(&self, value: Value) {
        let mut st = self.state.lock().unwrap();
        if !st.closed {
            st.frames.push_back(value);
            st.closed = true;
        }
        drop(st);
        self.notify.notify_waiters();
    }

    fn close_empty(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        drop(st);
        self.notify.notify_waiters();
    }

    async fn pop(&self) -> Option<Value> {
        loop {
            // Register before inspecting the queue. notify_waiters does not store a permit.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut st = self.state.lock().unwrap();
                if let Some(mut next) = st.frames.pop_front() {
                    st.queued_bytes -= payload_size(&next);
                    if st.dropped_data_frames > 0 {
                        next["droppedDataFrames"] = json!(st.dropped_data_frames);
                    }
                    return Some(next);
                }
                if st.closed {
                    return None;
                }
            }
            notified.await;
        }
    }

    #[cfg(test)]
    fn dropped_count(&self) -> u64 {
        self.state.lock().unwrap().dropped_data_frames
    }
}

fn normalize_sha256_pin(raw: &str) -> Result<String, String> {
    let hex: String = raw
        .trim()
        .chars()
        .filter(|c| *c != ':' && *c != '-')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("ERR_TLS_PIN_FORMAT: expected 64 hex chars SHA-256 fingerprint".into());
    }
    Ok(hex)
}

fn verify_tofu_sha256_pin(
    der_cert: &[u8],
    pinned_sha256_hex: Option<&str>,
) -> Result<String, String> {
    if der_cert.is_empty() {
        return Err("ERR_TLS_EMPTY_CERT: empty peer certificate".into());
    }
    use std::fmt::Write;
    let mut actual = String::with_capacity(64);
    for byte in Sha256::digest(der_cert) {
        write!(&mut actual, "{byte:02x}").unwrap();
    }
    if let Some(expected) = pinned_sha256_hex
        && actual != expected
    {
        return Err(format!(
            "ERR_TLS_PIN_MISMATCH: expected {expected}, got {actual}"
        ));
    }
    Ok(actual)
}

#[derive(Debug)]
struct TofuPinCertVerifier {
    pinned_sha256: Option<String>,
    observed_sha256: Arc<Mutex<Option<String>>>,
    supported: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for TofuPinCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let actual = verify_tofu_sha256_pin(end_entity.as_ref(), self.pinned_sha256.as_deref())
            .map_err(TlsError::General)?;
        *self.observed_sha256.lock().unwrap() = Some(actual);
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(message, cert, dss, &self.supported)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, dss, &self.supported)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported.supported_schemes()
    }
}

async fn connect_ws_stream(
    req: Request<()>,
    tls_pinned_sha256: Option<&str>,
    tls_tofu: bool,
) -> Result<
    (
        WebSocketStream<MaybeTlsStream<TcpStream>>,
        Response<Option<Vec<u8>>>,
        Option<String>,
    ),
    String,
> {
    let normalized_pin = tls_pinned_sha256.map(normalize_sha256_pin).transpose()?;
    let is_wss = req
        .uri()
        .scheme_str()
        .map(|s| s.eq_ignore_ascii_case("wss"))
        .unwrap_or(false);
    if !is_wss && (normalized_pin.is_some() || tls_tofu) {
        return Err("ERR_TLS_PIN_REQUIRES_WSS: TLS pinning and TOFU require wss:// URL".into());
    }
    if is_wss && (normalized_pin.is_some() || tls_tofu) {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let observed = Arc::new(Mutex::new(None));
        let verifier = TofuPinCertVerifier {
            pinned_sha256: normalized_pin,
            observed_sha256: observed.clone(),
            supported: provider.signature_verification_algorithms,
        };
        let tls_cfg = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("ws.tls.config: {e}"))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        let (stream, resp) = tokio_tungstenite::connect_async_tls_with_config(
            req,
            None,
            true,
            Some(Connector::Rustls(Arc::new(tls_cfg))),
        )
        .await
        .map_err(|e| format!("ws.connect: {e}"))?;
        let peer_sha256 = observed.lock().unwrap().clone();
        if peer_sha256.is_none() {
            return Err("ERR_TLS_EMPTY_CERT: missing verified peer certificate".into());
        }
        return Ok((stream, resp, peer_sha256));
    }
    // Ordinary callers always use the default CA and hostname verifier.
    let (stream, resp) = tokio_tungstenite::connect_async_with_config(req, None, true)
        .await
        .map_err(|e| format!("ws.connect: {e}"))?;
    Ok((stream, resp, None))
}

struct WsSlot {
    outbound: mpsc::Sender<WsMessage>,
    inbound: Arc<WsInboundQueue>,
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
            slot.inbound.close_empty();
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
                            *response_slot.lock().await =
                                Some(HttpResponseState { response: received });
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

fn start_socket(stream: WebSocketStream<MaybeTlsStream<TcpStream>>) -> WsSlot {
    let (mut ws_sink, mut ws_stream) = stream.split();
    let (outbound, mut out_rx) = mpsc::channel(MAX_WS_OUTBOUND_QUEUE);
    let inbound = Arc::new(WsInboundQueue::new(MAX_WS_INBOUND_QUEUE));
    let task_inbound = inbound.clone();
    let (cancel, mut cancel_rx) = watch::channel(false);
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
                                task_inbound.push_terminal(json!({
                                    "type": "error",
                                    "message": format!("ws.send: {err}"),
                                }));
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
                            if !task_inbound.push_data(json!({ "type": "text", "data": text.as_str() })) {
                                break;
                            }
                        }
                        Some(Ok(WsMessage::Binary(bytes))) => {
                            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                            if !task_inbound.push_data(json!({ "type": "binary", "base64": b64 })) {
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
                            task_inbound.push_terminal(json!({
                                "type": "close",
                                "code": code,
                                "reason": reason,
                            }));
                            break;
                        }
                        Some(Ok(WsMessage::Frame(_))) => {}
                        Some(Err(err)) => {
                            task_inbound.push_terminal(json!({
                                "type": "error",
                                "message": format!("ws.recv: {err}"),
                            }));
                            break;
                        }
                        None => {
                            task_inbound.push_terminal(json!({
                                "type": "close",
                                "code": 1006,
                                "reason": "connection closed",
                            }));
                            break;
                        }
                    }
                }
            }
        }

        task_inbound.close_empty();
    });
    WsSlot {
        outbound,
        inbound,
        cancel,
    }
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
                            let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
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

                            let pin_opt = v
                                .get("tlsPinnedSha256")
                                .map(|pin| {
                                    pin.as_str().ok_or("ERR_TLS_PIN_FORMAT: expected string")
                                })
                                .transpose()?;
                            let tls_tofu = v["tlsTofu"].as_bool().unwrap_or(false);
                            let (stream, resp, tls_peer_sha256) =
                                connect_ws_stream(req, pin_opt, tls_tofu).await?;
                            let protocol = resp
                                .headers()
                                .get("sec-websocket-protocol")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_owned();

                            let id = uuid::Uuid::new_v4().to_string();
                            let mut guard = sockets.lock().unwrap();
                            if guard.len() >= MAX_INFLIGHT_WS {
                                return Err("ENOBUFS: too many open websockets".into());
                            }
                            guard.insert(id.clone(), start_socket(stream));

                            Ok(json!({
                                "id": id,
                                "protocol": protocol,
                                "tlsPeerSha256": tls_peer_sha256,
                            }))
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
                        // Keep a closed socket readable until JS has drained the terminal event.
                        let event = inbound.pop().await;
                        if matches!(
                            event.as_ref().and_then(|v| v["type"].as_str()),
                            Some("close" | "error") | None
                        ) {
                            sockets.lock().unwrap().remove(&id);
                        }
                        json_result(Ok(event.unwrap_or(Value::Null)))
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
                    slot.inbound.close_empty();
                    let _ = slot.cancel.send(true);
                }
            })?,
        )?;
    }

    Ok(sockets)
}

#[cfg(test)]
mod tests;
