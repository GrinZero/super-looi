//! Unit tests for native streaming model downloader (local TCP/HTTP Range, stall, verify, swap, cancel, statvfs).

use super::{
    ModelDownloadManager,
    fs_ops::{redact_secrets, resolve_sandbox_path, statvfs_available_bytes},
    sha256::Sha256,
    types::{DownloadErrorInfo, DownloaderConfig},
};
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize_hex()
}

fn read_http_request(stream: &mut TcpStream) -> String {
    let mut buf = [0u8; 4096];
    let mut out = Vec::new();
    loop {
        let Ok(n) = stream.read(&mut buf) else {
            break;
        };
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
        if out.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn spawn_server(
    handler: impl Fn(TcpStream, usize) + Send + Sync + 'static,
) -> (String, Arc<AtomicBool>, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_c = stop.clone();
    let handler = Arc::new(handler);
    let handle = thread::spawn(move || {
        let mut idx = 0usize;
        while !stop_c.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let h = handler.clone();
                    let cur = idx;
                    idx += 1;
                    thread::spawn(move || h(stream, cur));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });
    (format!("http://{addr}"), stop, handle)
}

fn wait_for_terminal(mgr: &ModelDownloadManager, model_id: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let snap: Value = serde_json::from_str(&mgr.poll_model_download(model_id)).unwrap();
        let state = snap["state"].as_str().unwrap_or("");
        if matches!(state, "ready" | "error" | "cancelled") {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {model_id}: {snap}"
        );
        thread::sleep(Duration::from_millis(15));
    }
}

fn parse_range_header(req: &str) -> Option<usize> {
    for line in req.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("range:") {
            let trimmed = rest.trim();
            if let Some(bytes) = trimmed.strip_prefix("bytes=")
                && let Some(start) = bytes.split('-').next()
            {
                return start.trim().parse::<usize>().ok();
            }
        }
    }
    None
}

#[test]
fn range_resume_206_and_200_fallback_both_succeed() {
    let tmp = tempfile::tempdir().unwrap();
    let payload_a = b"hello-range-206-resume-payload-0123456789".to_vec();
    let payload_b = b"hello-range-200-reset-payload-abcdefghij".to_vec();

    // Case 1: 206 Partial Content resume from pre-existing .part
    let stage_a = tmp.path().join("home/models/.staging/m1");
    fs::create_dir_all(&stage_a).unwrap();
    let prefix = 12usize;
    fs::write(stage_a.join("a.bin.part"), &payload_a[..prefix]).unwrap();

    let seen_range = Arc::new(AtomicBool::new(false));
    let seen_range_c = seen_range.clone();
    let p_a = payload_a.clone();
    let (base_url, stop, srv) = spawn_server(move |mut stream, _| {
        let req = read_http_request(&mut stream);
        let start = parse_range_header(&req).unwrap_or(0);
        if start == prefix {
            seen_range_c.store(true, Ordering::Release);
            let slice = &p_a[start..];
            let hdr = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                p_a.len() - 1,
                p_a.len(),
                slice.len()
            );
            let _ = stream.write_all(hdr.as_bytes());
            let _ = stream.write_all(slice);
        } else {
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                p_a.len()
            );
            let _ = stream.write_all(hdr.as_bytes());
            let _ = stream.write_all(&p_a);
        }
    });

    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            ..DownloaderConfig::default()
        },
    );
    let inspect_before: Value = serde_json::from_str(&mgr.inspect_model_dir(&format!(
        r#"{{"modelId":"m1","baseDir":"/home/models","files":[{{"name":"a.bin","size":{}}}]}}"#,
        payload_a.len()
    )))
    .unwrap();
    assert_eq!(inspect_before["state"], "partial");
    assert_eq!(inspect_before["installedBytes"], prefix as u64);

    mgr.start_model_download(&format!(
        r#"{{"modelId":"m1","baseDir":"/home/models","files":[{{"name":"a.bin","size":{},"sha256":"{}","urls":["{base_url}/a.bin"]}}]}}"#,
        payload_a.len(),
        sha256_hex(&payload_a)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "m1");
    stop.store(true, Ordering::Release);
    let _ = srv.join();
    assert_eq!(snap["state"], "ready");
    assert!(snap["downloadMs"].is_u64() && snap["verifyMs"].is_u64());
    assert!(seen_range.load(Ordering::Acquire));
    assert_eq!(
        fs::read(tmp.path().join("home/models/m1/a.bin")).unwrap(),
        payload_a
    );

    // Case 2: Server ignores Range and replies 200 OK with full payload
    let stage_b = tmp.path().join("home/models/.staging/m2");
    fs::create_dir_all(&stage_b).unwrap();
    fs::write(stage_b.join("b.bin.part"), b"stale-prefix").unwrap();
    let p_b = payload_b.clone();
    let (base_url_b, stop_b, srv_b) = spawn_server(move |mut stream, _| {
        let _ = read_http_request(&mut stream);
        let hdr = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            p_b.len()
        );
        let _ = stream.write_all(hdr.as_bytes());
        let _ = stream.write_all(&p_b);
    });
    mgr.start_model_download(&format!(
        r#"{{"modelId":"m2","baseDir":"/home/models","files":[{{"name":"b.bin","size":{},"sha256":"{}","urls":["{base_url_b}/b.bin"]}}]}}"#,
        payload_b.len(),
        sha256_hex(&payload_b)
    ))
    .unwrap();
    let snap_b = wait_for_terminal(&mgr, "m2");
    stop_b.store(true, Ordering::Release);
    let _ = srv_b.join();
    assert_eq!(snap_b["state"], "ready");
    assert_eq!(
        fs::read(tmp.path().join("home/models/m2/b.bin")).unwrap(),
        payload_b
    );
}

#[test]
fn stall_timeout_reports_stage_and_code() {
    let tmp = tempfile::tempdir().unwrap();
    let (base_url, stop, srv) = spawn_server(|mut stream, _| {
        let _ = read_http_request(&mut stream);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nabc");
        thread::sleep(Duration::from_millis(500));
    });
    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            stall_timeout: Duration::from_millis(80),
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"stall","baseDir":"/home/models","files":[{{"name":"x.bin","size":100,"sha256":"{}","urls":["{base_url}/x.bin"]}}]}}"#,
        "0".repeat(64)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "stall");
    stop.store(true, Ordering::Release);
    let _ = srv.join();
    assert_eq!(snap["state"], "error");
    assert_eq!(snap["error"]["stage"], "model.download");
    assert_eq!(snap["error"]["code"], "ERR_DOWNLOAD_STALL");
}

#[test]
fn sha256_mismatch_deletes_part_and_reports_verify_error() {
    let tmp = tempfile::tempdir().unwrap();
    let body = b"corrupted-model-bytes".to_vec();
    let body_c = body.clone();
    let (base_url, stop, srv) = spawn_server(move |mut stream, _| {
        let _ = read_http_request(&mut stream);
        let hdr = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body_c.len()
        );
        let _ = stream.write_all(hdr.as_bytes());
        let _ = stream.write_all(&body_c);
    });
    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"badhash","baseDir":"/home/models","files":[{{"name":"m.onnx","size":{},"sha256":"{}","urls":["{base_url}/m.onnx"]}}]}}"#,
        body.len(),
        "f".repeat(64)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "badhash");
    stop.store(true, Ordering::Release);
    let _ = srv.join();
    assert_eq!(snap["state"], "error");
    assert_eq!(snap["error"]["stage"], "model.verify");
    assert_eq!(snap["error"]["code"], "ERR_SHA256_MISMATCH");
    assert!(
        !tmp.path()
            .join("home/models/.staging/badhash/m.onnx.part")
            .exists()
    );
}

#[test]
fn fallback_url_recovers_and_atomic_swap_preserves_clean_model() {
    let tmp = tempfile::tempdir().unwrap();
    let final_dir = tmp.path().join("home/models/zf");
    fs::create_dir_all(&final_dir).unwrap();
    fs::write(final_dir.join("stale.txt"), b"old-stale-file").unwrap();

    let payload = b"mirror-fallback-valid-onnx-bytes".to_vec();
    let payload_c = payload.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_c = hits.clone();
    let (base_url, stop, srv) = spawn_server(move |mut stream, _| {
        let req = read_http_request(&mut stream);
        hits_c.fetch_add(1, Ordering::AcqRel);
        if req.starts_with("GET /primary") {
            let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } else {
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload_c.len()
            );
            let _ = stream.write_all(hdr.as_bytes());
            let _ = stream.write_all(&payload_c);
        }
    });

    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"zf","baseDir":"/home/models","files":[{{"name":"enc.onnx","size":{},"sha256":"{}","urls":["{base_url}/primary?token=secret123","{base_url}/mirror"]}}]}}"#,
        payload.len(),
        sha256_hex(&payload)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "zf");
    stop.store(true, Ordering::Release);
    let _ = srv.join();
    assert_eq!(snap["state"], "ready");
    assert_eq!(hits.load(Ordering::Acquire), 2);
    assert!(!final_dir.join("stale.txt").exists());
    assert_eq!(fs::read(final_dir.join("enc.onnx")).unwrap(), payload);

    let inspected: Value = serde_json::from_str(&mgr.inspect_model_dir(&format!(
        r#"{{"modelId":"zf","baseDir":"/home/models","files":[{{"name":"enc.onnx","size":{}}}]}}"#,
        payload.len()
    )))
    .unwrap();
    assert_eq!(inspected["state"], "ready");
    assert_eq!(inspected["missingBytes"], 0);
}

#[test]
fn http_error_preserves_status_code_and_redacts_secrets() {
    let tmp = tempfile::tempdir().unwrap();
    let (base_url, stop, srv) = spawn_server(|mut stream, _| {
        let _ = read_http_request(&mut stream);
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"nf","baseDir":"/home/models","files":[{{"name":"a.onnx","size":10,"sha256":"{}","urls":["{base_url}/file?token=supersecret&sig=abc"]}}]}}"#,
        "0".repeat(64)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "nf");
    stop.store(true, Ordering::Release);
    let _ = srv.join();
    assert_eq!(snap["state"], "error");
    assert_eq!(snap["error"]["stage"], "model.download");
    assert_eq!(snap["error"]["code"], "HTTP_404");
    assert_eq!(snap["error"]["statusCode"], 404);
    let msg = snap["error"]["message"].as_str().unwrap();
    assert!(!msg.contains("supersecret"));
    assert!(msg.contains("[redacted]"));
    assert!(!redact_secrets("https://u:p@x.test/a?api_key=123").contains("123"));
}

#[test]
fn cancel_and_concurrent_delete_stop_active_download_cleanly() {
    let tmp = tempfile::tempdir().unwrap();
    let (base_url, stop, srv) = spawn_server(|mut stream, _| {
        let _ = read_http_request(&mut stream);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhello");
        thread::sleep(Duration::from_secs(2));
    });
    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            stall_timeout: Duration::from_secs(5),
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"c1","baseDir":"/home/models","files":[{{"name":"m.bin","size":1000,"sha256":"{}","urls":["{base_url}/slow"]}}]}}"#,
        "a".repeat(64)
    ))
    .unwrap();
    thread::sleep(Duration::from_millis(50));
    mgr.cancel_model_download("c1").unwrap();
    let snap: Value = serde_json::from_str(&mgr.poll_model_download("c1")).unwrap();
    assert_eq!(snap["state"], "cancelled");

    mgr.start_model_download(&format!(
        r#"{{"modelId":"c2","baseDir":"/home/models","files":[{{"name":"m.bin","size":1000,"sha256":"{}","urls":["{base_url}/slow2"]}}]}}"#,
        "a".repeat(64)
    ))
    .unwrap();
    thread::sleep(Duration::from_millis(50));
    mgr.delete_model_dir("/home/models/c2").unwrap();
    assert!(!tmp.path().join("home/models/c2").exists());
    assert!(!tmp.path().join("home/models/.staging/c2").exists());
    stop.store(true, Ordering::Release);
    let _ = srv.join();
}

#[test]
fn statvfs_disk_space_check_and_sandbox_traversal_rejection() {
    let tmp = tempfile::tempdir().unwrap();
    let real_avail = statvfs_available_bytes(tmp.path()).unwrap();
    assert!(real_avail > 0);
    assert!(statvfs_available_bytes(&tmp.path().join("nonexistent/child/dir")).unwrap() > 0);

    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 100 * 1024 * 1024,
            disk_space_fn: Arc::new(|_| Ok(50 * 1024 * 1024)),
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"sv","baseDir":"/home/models","files":[{{"name":"model.onnx","size":1024,"sha256":"{}","urls":["http://127.0.0.1:9/unused"]}}]}}"#,
        "b".repeat(64)
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "sv");
    assert_eq!(snap["state"], "error");
    assert_eq!(snap["error"]["stage"], "model.disk_space");
    assert_eq!(snap["error"]["code"], "ERR_INSUFFICIENT_DISK_SPACE");

    assert_eq!(
        resolve_sandbox_path(
            "/home/voice-models",
            Path::new("/data/files"),
            "model.download"
        )
        .unwrap(),
        Path::new("/data/files/home/voice-models")
    );
    let err: DownloadErrorInfo =
        resolve_sandbox_path("/home/../etc", Path::new("/data/files"), "model.download")
            .unwrap_err();
    assert_eq!(err.code, "ERR_INVALID_PATH");
    assert!(mgr.delete_model_dir("/home/../secret").is_err());
}

#[test]
fn sends_non_empty_user_agent_header() {
    let tmp = tempfile::tempdir().unwrap();
    let payload = b"ua-check-ok";
    let expected = sha256_hex(payload);
    let captured_ua = Arc::new(std::sync::Mutex::new(String::new()));
    let captured_ua_srv = captured_ua.clone();
    let (base_url, stop, srv) = spawn_server(move |mut stream, _| {
        let req = read_http_request(&mut stream);
        for line in req.lines() {
            if let Some(val) = line
                .strip_prefix("user-agent:")
                .or_else(|| line.strip_prefix("User-Agent:"))
            {
                *captured_ua_srv.lock().unwrap() = val.trim().to_string();
            }
        }
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.write_all(payload);
    });
    let mgr = ModelDownloadManager::with_config(
        tmp.path().to_path_buf(),
        DownloaderConfig {
            disk_space_margin_bytes: 0,
            ..DownloaderConfig::default()
        },
    );
    mgr.start_model_download(&format!(
        r#"{{"modelId":"ua","baseDir":"/home/models","files":[{{"name":"f.bin","size":{},"sha256":"{expected}","urls":["{base_url}/f.bin"]}}]}}"#,
        payload.len()
    ))
    .unwrap();
    let snap = wait_for_terminal(&mgr, "ua");
    assert_eq!(snap["state"], "ready");
    let ua = captured_ua.lock().unwrap().clone();
    assert!(
        !ua.is_empty(),
        "User-Agent header must be non-empty, got empty"
    );
    stop.store(true, Ordering::Release);
    let _ = srv.join();
}
