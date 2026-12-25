use super::*;

#[test]
fn verify_tofu_sha256_pin_accepts_first_use_matches_normalized_pin_and_rejects_mitm() {
    let cert_a = b"self-signed-der-cert-v1";
    let cert_mitm = b"attacker-rogue-lan-der-cert-v1";

    let tofu_fp = verify_tofu_sha256_pin(cert_a, None).expect("first use succeeds");
    assert_eq!(
        tofu_fp,
        "b31c3fb6e364b9866b2fc0d83fa16bfdcfe8d652a6204591f219baecfcc7c3cc"
    );

    let colon_upper = tofu_fp
        .as_bytes()
        .chunks(2)
        .map(|pair| std::str::from_utf8(pair).unwrap().to_ascii_uppercase())
        .collect::<Vec<_>>()
        .join(":");
    let normalized = normalize_sha256_pin(&colon_upper).unwrap();
    let matched = verify_tofu_sha256_pin(cert_a, Some(&normalized)).expect("pinned match");
    assert_eq!(matched, tofu_fp);

    let mitm_err = verify_tofu_sha256_pin(cert_mitm, Some(&tofu_fp)).unwrap_err();
    assert!(mitm_err.starts_with("ERR_TLS_PIN_MISMATCH:"));
    assert!(verify_tofu_sha256_pin(&[], None).is_err());
    assert!(normalize_sha256_pin("not-a-sha256").is_err());
}

#[tokio::test]
async fn ws_inbound_queue_never_blocks_producer_on_overflow_and_preserves_terminal_frame() {
    let q = WsInboundQueue::new(4);
    for i in 0..10 {
        assert!(q.push_data(json!({ "seq": i })));
    }
    assert_eq!(q.dropped_count(), 6);
    q.push_terminal(json!({ "type": "close", "code": 1000 }));
    assert!(!q.push_data(json!({ "seq": 99 })));

    let mut drained = Vec::new();
    while let Some(v) = q.pop().await {
        drained.push(v);
    }
    assert_eq!(drained.len(), 5);
    assert_eq!(drained[0]["seq"], 6);
    assert_eq!(drained[3]["seq"], 9);
    assert_eq!(drained[4]["type"], "close");
    assert_eq!(drained[4]["droppedDataFrames"], 6);
}

#[tokio::test]
async fn ws_connect_with_nodelay_delivers_outbound_control_under_inbound_flood() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (control_tx, control_rx) = tokio::sync::oneshot::channel::<String>();

    tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let (mut sink, mut stream) = ws.split();
        for i in 0..600 {
            let _ = sink.send(WsMessage::Text(format!("bulk-{i}").into())).await;
        }
        while let Some(Ok(msg)) = stream.next().await {
            if let WsMessage::Text(t) = msg
                && t.contains("stop")
            {
                let _ = control_tx.send(t.to_string());
                break;
            }
        }
    });

    let url = format!("ws://{addr}/");
    let req = url.into_client_request().unwrap();
    let (client_ws, _, peer_pin) = connect_ws_stream(req, None, false).await.unwrap();
    assert!(peer_pin.is_none());
    let slot = start_socket(client_ws);
    tokio::time::timeout(Duration::from_secs(2), async {
        while slot.inbound.dropped_count() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    slot.outbound
        .send(WsMessage::Text(r#"{"op":"stop"}"#.into()))
        .await
        .unwrap();
    let got = tokio::time::timeout(Duration::from_millis(200), control_rx)
        .await
        .expect("control delivered without deadlock")
        .unwrap();
    assert!(got.contains("stop"));
    assert!(slot.inbound.dropped_count() > 0);
}

#[tokio::test]
async fn inbound_queue_wakes_on_close() {
    let q2 = Arc::new(WsInboundQueue::new(4));
    for _ in 0..100 {
        let qa = Arc::new(WsInboundQueue::new(4));
        let qb = qa.clone();
        let waiter = tokio::spawn(async move { qa.pop().await });
        tokio::task::yield_now().await;
        qb.push_terminal(json!({ "type": "close", "code": 1000 }));
        let res = tokio::time::timeout(Duration::from_millis(200), waiter)
            .await
            .expect("pop must not lose terminal wakeup")
            .unwrap();
        assert_eq!(res.unwrap()["type"], "close");
    }
    q2.close_empty();
    assert!(q2.pop().await.is_none());
}

#[tokio::test]
async fn ws_connect_tofu_pin_verifies_match_mismatch_and_first_use() {
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let expected_sha256 = verify_tofu_sha256_pin(cert.der().as_ref(), None).unwrap();
    let wrong_sha256 = "0".repeat(64);

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let server_cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.der().clone()],
            rustls_pki_types::PrivateKeyDer::Pkcs8(rustls_pki_types::PrivatePkcs8KeyDer::from(
                signing_key.serialize_der(),
            )),
        )
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_cfg));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        for _ in 0..4 {
            if let Ok((tcp, _)) = listener.accept().await {
                let acc = acceptor.clone();
                tokio::spawn(async move {
                    if let Ok(tls) = acc.accept(tcp).await {
                        let _ = tokio_tungstenite::accept_async(tls).await;
                    }
                });
            }
        }
    });

    let wss_url = format!("wss://{addr}/");
    // A self-signed certificate is rejected unless TOFU or a pin is explicit.
    assert!(
        connect_ws_stream(wss_url.clone().into_client_request().unwrap(), None, false)
            .await
            .is_err()
    );
    assert!(
        connect_ws_stream(
            wss_url.clone().into_client_request().unwrap(),
            Some(""),
            true
        )
        .await
        .unwrap_err()
        .contains("ERR_TLS_PIN_FORMAT")
    );
    assert!(
        connect_ws_stream(
            format!("ws://{addr}/").into_client_request().unwrap(),
            None,
            true
        )
        .await
        .unwrap_err()
        .contains("ERR_TLS_PIN_REQUIRES_WSS")
    );
    let (_, _, tofu_pin) =
        connect_ws_stream(wss_url.clone().into_client_request().unwrap(), None, true)
            .await
            .expect("TOFU first connect should succeed on self-signed cert");
    assert_eq!(tofu_pin.as_deref(), Some(expected_sha256.as_str()));

    let (_, _, match_pin) = connect_ws_stream(
        wss_url.clone().into_client_request().unwrap(),
        Some(&expected_sha256),
        false,
    )
    .await
    .expect("matching SHA-256 pin should succeed");
    assert_eq!(match_pin.as_deref(), Some(expected_sha256.as_str()));

    let mismatch_err = connect_ws_stream(
        wss_url.into_client_request().unwrap(),
        Some(&wrong_sha256),
        true,
    )
    .await
    .unwrap_err();
    assert!(
        mismatch_err.contains("ERR_TLS_PIN_MISMATCH"),
        "unexpected mismatch error: {mismatch_err}"
    );

    let ws_pin_err = connect_ws_stream(
        format!("ws://{addr}/").into_client_request().unwrap(),
        Some(&expected_sha256),
        false,
    )
    .await
    .unwrap_err();
    assert!(ws_pin_err.contains("ERR_TLS_PIN_REQUIRES_WSS"));
}

#[tokio::test]
async fn late_data_after_local_queue_close_still_sends_close_frame() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        tokio_tungstenite::accept_async(tcp).await.unwrap()
    });
    let req = format!("ws://{addr}/").into_client_request().unwrap();
    let (client, _, _) = connect_ws_stream(req, None, false).await.unwrap();
    let slot = start_socket(client);
    let mut peer = server.await.unwrap();

    // Force the inbound branch to win before the cancellation signal arrives.
    slot.inbound.close_empty();
    peer.send(WsMessage::Text("late".into())).await.unwrap();
    let received = tokio::time::timeout(Duration::from_secs(2), peer.next())
        .await
        .unwrap();
    assert!(matches!(received, Some(Ok(WsMessage::Close(_)))));
}
