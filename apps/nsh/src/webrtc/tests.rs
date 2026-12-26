use std::{
    f64::consts::PI,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use str0m::{
    Candidate, Event, Input, Output, RtcConfig,
    change::SdpAnswer,
    channel::{ChannelConfig, ChannelId, Reliability},
    format::Codec,
    media::{Direction, Frequency, MediaKind, MediaTime},
    net::{Protocol, Receive},
};
use tokio::net::UdpSocket;

use crate::{
    audio::WebRtcAudioTap,
    device_camera::{DeviceCameraHost, H264EncodedFrame},
};

use super::{
    codec::{OPUS_FRAME_SAMPLES_48K, OpusVoiceDecoder, OpusVoiceEncoder, is_annex_b_keyframe},
    lan_ip::{discover_local_ipv4s, select_destination_for_source},
    session::{
        EmbodiedWebRtcHost, MobileWebRtcIceParams, MobileWebRtcOfferParams,
        MobileWebRtcReconfigureParams, WebRtcEvent,
    },
};

fn sine_pcm(sample_rate: usize, freq_hz: f64, samples: usize, amp: f64) -> Vec<i16> {
    (0..samples)
        .map(|i| {
            let t = i as f64 / sample_rate as f64;
            (amp * (2.0 * PI * freq_hz * t).sin()).round() as i16
        })
        .collect()
}

fn pcm_rms(samples: &[i16]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    (sum_sq / samples.len() as f64).sqrt()
}

#[test]
fn lan_ip_discovery_and_destination_selection_work() {
    let ips = discover_local_ipv4s(true);
    assert!(ips.contains(&Ipv4Addr::LOCALHOST));

    let local_addrs = vec![
        SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)), 50000),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 50000),
    ];
    let loop_src = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 61000);
    assert_eq!(
        select_destination_for_source(loop_src, &local_addrs),
        local_addrs[1]
    );
    let lan_src = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5)), 61001);
    assert_eq!(
        select_destination_for_source(lan_src, &local_addrs),
        local_addrs[0]
    );
}

#[test]
fn pure_rust_opus_roundtrip_16k_48k_24k_preserves_signal() {
    let mut enc = OpusVoiceEncoder::new().expect("encoder");
    let mut dec = OpusVoiceDecoder::new().expect("decoder");

    // 100 ms of 440 Hz tone at 16 kHz (5 frames of 320 samples -> 5 Opus 20 ms packets).
    let pcm_16k = sine_pcm(16_000, 440.0, 1600, 14_000.0);
    let packets = enc.push_pcm_16k(&pcm_16k);
    assert_eq!(packets.len(), 5);

    let mut decoded_24k = Vec::new();
    for pkt in &packets {
        assert!(!pkt.is_empty());
        let chunk_24k = dec.decode_to_24k(pkt).expect("decode 24k");
        assert_eq!(chunk_24k.len(), 480); // 20 ms @ 24 kHz
        decoded_24k.extend_from_slice(&chunk_24k);
    }

    // Skip encoder priming delay (first 20 ms) and confirm strong non-silent waveform.
    let rms = pcm_rms(&decoded_24k[480..]);
    assert!(
        rms > 1500.0,
        "Decoded 24 kHz Opus RMS should be strongly non-silent, got {rms}"
    );
}

#[test]
fn h264_annex_b_keyframe_detector_works() {
    let idr = [
        0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0, 0x1F, // SPS
        0x00, 0x00, 0x00, 0x01, 0x68, 0xCE, 0x3C, 0x80, // PPS
        0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, // IDR (type 5)
    ];
    let p_frame = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x24, 0x6C]; // non-IDR (type 1)
    assert!(is_annex_b_keyframe(&idr));
    assert!(!is_annex_b_keyframe(&p_frame));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn end_to_end_two_peer_str0m_video_audio_datachannel_reconfigure_close() {
    let device_camera = Arc::new(DeviceCameraHost::from_data_dir(None));
    device_camera.set_foreground(true);
    let audio_tap = Arc::new(WebRtcAudioTap::standalone_for_test());
    let answerer = EmbodiedWebRtcHost::new_with_options(device_camera, audio_tap.clone(), true);

    // 1. Build Offerer str0m peer on 127.0.0.1:0 with H.264 + Opus + unordered "teleop" DataChannel.
    let offer_socket = UdpSocket::bind("127.0.0.1:0").await.expect("bind offerer");
    let offer_addr = offer_socket.local_addr().expect("offerer local_addr");

    let mut offer_cfg = RtcConfig::new().clear_codecs().enable_opus(true, false);
    offer_cfg
        .codec_config()
        .add_h264(108.into(), Some(109.into()), true, 0x42e01f);
    let mut offer_rtc = offer_cfg.build(Instant::now());
    let offer_cand = Candidate::host(offer_addr, "udp").expect("offerer host candidate");
    let offer_cand_sdp = offer_cand.to_sdp_string();
    offer_rtc.add_local_candidate(offer_cand);

    let (sdp_offer, pending, offer_video_mid, offer_audio_mid, offer_teleop_cid) = {
        let mut sdp = offer_rtc.sdp_api();
        let v_mid = sdp.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        let a_mid = sdp.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
        let dc_id = sdp.add_channel_with_config(ChannelConfig {
            label: "teleop".to_owned(),
            ordered: false,
            reliability: Reliability::MaxRetransmits { retransmits: 0 },
            ..Default::default()
        });
        let (offer, pending) = sdp.apply().expect("create SDP offer");
        (offer, pending, v_mid, a_mid, dc_id)
    };

    // 2. Answerer accepts offer & returns SDP answer + host candidates.
    let answer_res = answerer
        .accept_offer(MobileWebRtcOfferParams {
            session_id: "sess-e2e".to_owned(),
            sdp: sdp_offer.to_sdp_string(),
            facing: Some("front".to_owned()),
            max_dimension: Some(640),
            max_fps: Some(30),
            audio_receive: Some(true),
            audio_send: Some(true),
        })
        .await
        .expect("accept_offer");
    assert_eq!(answer_res.session_id, "sess-e2e");
    assert_eq!(answer_res.video_codec, "H264");
    assert_eq!(answer_res.audio_codec, "opus");
    assert!(!answer_res.candidates.is_empty());
    let answer_json = serde_json::to_value(&answer_res).expect("serialize answer");
    assert_eq!(answer_json["candidates"][0]["sdpMLineIndex"], 0);
    assert_eq!(answer_json["candidates"][0]["sdpMid"], "0");

    // Apply Answerer SDP + feed Offerer candidate to Answerer.
    let parsed_answer = SdpAnswer::from_sdp_string(&answer_res.sdp).expect("parse answer SDP");
    offer_rtc
        .sdp_api()
        .accept_answer(pending, parsed_answer)
        .expect("offerer accept_answer");
    for cand in &answer_res.candidates {
        if let Ok(parsed) = Candidate::from_sdp_string(&cand.candidate) {
            offer_rtc.add_remote_candidate(parsed);
        }
    }
    let ice_ack = answerer
        .add_ice_candidate(MobileWebRtcIceParams {
            session_id: "sess-e2e".to_owned(),
            candidate: offer_cand_sdp,
            sdp_mid: Some("0".to_owned()),
            sdp_mline_index: Some(0),
        })
        .await
        .expect("add_ice_candidate");
    assert!(ice_ack.accepted);

    // 3. Drive Offerer loop on Tokio while verifying bidirectional media + DataChannel.
    let (offer_cmd_tx, mut offer_cmd_rx) = tokio::sync::mpsc::channel::<OffererCmd>(32);
    let (offer_obs_tx, mut offer_obs_rx) = tokio::sync::mpsc::channel::<OffererObs>(64);

    let offerer_task = tokio::spawn(async move {
        let mut buf = vec![0u8; 2048];
        let mut connected = false;
        let mut open_dc: Option<ChannelId> = None;
        let mut opus_dec = OpusVoiceDecoder::new().expect("offerer opus dec");
        let mut opus_enc = OpusVoiceEncoder::new().expect("offerer opus enc");
        let mut audio_ts_48k = 0u64;

        loop {
            let timeout = loop {
                match offer_rtc.poll_output().expect("offerer poll_output") {
                    Output::Timeout(at) => break at,
                    Output::Transmit(tx) => {
                        let _ = offer_socket.send_to(&tx.contents, tx.destination).await;
                    }
                    Output::Event(ev) => match ev {
                        Event::Connected => {
                            connected = true;
                            let _ = offer_obs_tx.try_send(OffererObs::Connected);
                        }
                        Event::ChannelOpen(cid, label) => {
                            if cid == offer_teleop_cid || label == "teleop" {
                                open_dc = Some(cid);
                                let _ = offer_obs_tx.try_send(OffererObs::ChannelOpen(label));
                            }
                        }
                        Event::ChannelData(data) => {
                            if let Ok(text) = String::from_utf8(data.data) {
                                let _ = offer_obs_tx.try_send(OffererObs::ChannelText(text));
                            }
                        }
                        Event::MediaData(data) => {
                            if data.mid == offer_video_mid {
                                let _ = offer_obs_tx.try_send(OffererObs::VideoFrame {
                                    bytes: data.data.to_vec(),
                                    is_keyframe: data.is_keyframe(),
                                });
                            } else if data.mid == offer_audio_mid {
                                if let Ok(pcm_48k) = opus_dec.decode_to_48k(&data.data) {
                                    let _ = offer_obs_tx.try_send(OffererObs::AudioPcm48k(pcm_48k));
                                }
                            }
                        }
                        Event::Closed => return,
                        _ => {}
                    },
                }
            };

            let now = Instant::now();
            let capped = timeout.min(now + Duration::from_millis(50)).max(now);
            let deadline = tokio::time::Instant::from_std(capped);

            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => {
                    if offer_rtc.handle_input(Input::Timeout(Instant::now())).is_err() {
                        return;
                    }
                }
                recv = offer_socket.recv_from(&mut buf) => {
                    if let Ok((n, source)) = recv && n > 0 {
                        if let Ok(contents) = buf[..n].try_into() {
                            let _ = offer_rtc.handle_input(Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source,
                                    destination: offer_addr,
                                    contents,
                                },
                            ));
                        }
                    }
                }
                maybe_cmd = offer_cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { return; };
                    match cmd {
                        OffererCmd::SendTeleop(text) => {
                            if let Some(cid) = open_dc
                                && let Some(mut ch) = offer_rtc.channel(cid)
                            {
                                let _ = ch.write(false, text.as_bytes());
                            }
                        }
                        OffererCmd::SendOpusFrames(frames_48k) => {
                            if connected {
                                for frame in frames_48k {
                                    let pkt = opus_enc.encode_frame_48k(&frame).expect("encode 48k");
                                    if let Some(writer) = offer_rtc.writer(offer_audio_mid) {
                                        let pt = writer
                                            .payload_params()
                                            .find(|p| p.spec().codec == Codec::Opus)
                                            .map(|p| p.pt())
                                            .expect("opus pt");
                                        let mt = MediaTime::new(audio_ts_48k, Frequency::FORTY_EIGHT_KHZ);
                                        audio_ts_48k += OPUS_FRAME_SAMPLES_48K as u64;
                                        let _ = writer.write(pt, Instant::now(), mt, pkt);
                                    }
                                    // Drain between writes per str0m single-mutation invariant.
                                    while !matches!(offer_rtc.poll_output().expect("drain"), Output::Timeout(_)) {}
                                }
                            }
                        }
                        OffererCmd::Stop => {
                            offer_rtc.disconnect();
                            return;
                        }
                    }
                }
            }
        }
    });

    // Wait for both peers to connect and DataChannel "teleop" to open.
    let mut offerer_connected = false;
    let mut offerer_dc_open = false;
    let connect_deadline = Instant::now() + Duration::from_secs(5);
    while (!offerer_connected || !offerer_dc_open) && Instant::now() < connect_deadline {
        if let Ok(Some(obs)) =
            tokio::time::timeout(Duration::from_millis(500), offer_obs_rx.recv()).await
        {
            match obs {
                OffererObs::Connected => offerer_connected = true,
                OffererObs::ChannelOpen(label) => {
                    assert_eq!(label, "teleop");
                    offerer_dc_open = true;
                }
                _ => {}
            }
        }
    }
    assert!(offerer_connected, "Offerer did not complete ICE+DTLS");
    assert!(offerer_dc_open, "Offerer teleop DataChannel did not open");

    // Wait briefly for Answerer state to reflect connected + dataChannelOpen.
    let wait_ans = Instant::now() + Duration::from_secs(2);
    while Instant::now() < wait_ans {
        let st = answerer.status();
        if st.state == "connected" && st.data_channel_open {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let st = answerer.status();
    assert_eq!(st.state, "connected");
    assert!(st.data_channel_open);

    // 4. Verify H.264 Annex-B video Answerer -> Offerer.
    let h264_idr: Vec<u8> = vec![
        0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0, 0x1F, 0xDA, 0x02, 0x80, 0xF6, 0x80, // SPS
        0x00, 0x00, 0x00, 0x01, 0x68, 0xCE, 0x3C, 0x80, // PPS
        0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21, 0xA0, 0x55, 0xAA, 0x33, // IDR
    ];
    let h264_p: Vec<u8> = vec![
        0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x24, 0x6C, 0x11, 0x22, 0x33, 0x44, // P-slice
    ];
    assert!(answerer.inject_test_h264_frame(H264EncodedFrame {
        annex_b: h264_idr.clone(),
        pts_us: 100_000,
        is_keyframe: true,
    }));
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(answerer.inject_test_h264_frame(H264EncodedFrame {
        annex_b: h264_p.clone(),
        pts_us: 133_333,
        is_keyframe: false,
    }));

    // 5. Verify bidirectional Opus audio:
    //    5a. Answerer -> Offerer (16 kHz mic tap -> 48 kHz Opus -> Offerer decoded 48 kHz PCM)
    let mic_16k = sine_pcm(16_000, 440.0, 1600, 15_000.0); // 100 ms = 5 Opus frames
    for chunk in mic_16k.chunks(320) {
        audio_tap.push_test_capture_16k(chunk);
    }

    //    5b. Offerer -> Answerer (48 kHz Opus -> Answerer decoded 24 kHz PCM into AudioBuffers)
    let talkback_frames: Vec<Vec<i16>> = (0..6)
        .map(|i| {
            let full = sine_pcm(48_000, 880.0, OPUS_FRAME_SAMPLES_48K * 6, 15_000.0);
            full[i * OPUS_FRAME_SAMPLES_48K..(i + 1) * OPUS_FRAME_SAMPLES_48K].to_vec()
        })
        .collect();
    offer_cmd_tx
        .send(OffererCmd::SendOpusFrames(talkback_frames))
        .await
        .expect("send offerer opus");

    // 6. Verify bidirectional "teleop" DataChannel:
    //    6a. Offerer -> Answerer ("servo.drive")
    let drive_msg = r#"{"type":"servo.drive","seq":7,"speed":0.45,"turn":-0.2,"ttlMs":300}"#;
    offer_cmd_tx
        .send(OffererCmd::SendTeleop(drive_msg.to_owned()))
        .await
        .expect("send teleop");

    //    6b. Answerer -> Offerer ("telemetry")
    let telemetry_msg = r#"{"type":"telemetry","headingDeg":123.5,"servoActive":true,"cliffAny":false,"ts":1700000000}"#;
    assert!(answerer.send_telemetry(Some("sess-e2e"), telemetry_msg.to_owned()));

    // Collect Offerer observations (video frames, decoded audio, telemetry text).
    let mut received_video_keyframe = false;
    let mut received_video_count = 0usize;
    let mut offerer_audio_pcm = Vec::<i16>::new();
    let mut received_telemetry: Option<String> = None;

    let media_deadline = Instant::now() + Duration::from_secs(5);
    while (received_video_count < 2
        || offerer_audio_pcm.len() < OPUS_FRAME_SAMPLES_48K * 4
        || received_telemetry.is_none())
        && Instant::now() < media_deadline
    {
        if let Ok(Some(obs)) =
            tokio::time::timeout(Duration::from_millis(250), offer_obs_rx.recv()).await
        {
            match obs {
                OffererObs::VideoFrame { bytes, is_keyframe } => {
                    assert!(!bytes.is_empty());
                    if is_keyframe {
                        received_video_keyframe = true;
                        assert!(is_annex_b_keyframe(&bytes));
                    }
                    received_video_count += 1;
                }
                OffererObs::AudioPcm48k(pcm) => {
                    offerer_audio_pcm.extend_from_slice(&pcm);
                }
                OffererObs::ChannelText(text) => {
                    received_telemetry = Some(text);
                }
                _ => {}
            }
        }
    }

    assert!(
        received_video_keyframe && received_video_count >= 2,
        "Expected H.264 keyframe + P-frame at Offerer, got count={received_video_count}, keyframe={received_video_keyframe}"
    );
    let offerer_audio_rms =
        pcm_rms(&offerer_audio_pcm[OPUS_FRAME_SAMPLES_48K.min(offerer_audio_pcm.len())..]);
    assert!(
        offerer_audio_rms > 800.0,
        "Expected non-silent decoded Opus audio at Offerer, got RMS={offerer_audio_rms} (samples={})",
        offerer_audio_pcm.len()
    );
    assert_eq!(received_telemetry.as_deref(), Some(telemetry_msg));

    // Verify Answerer received Offerer's Opus talkback into AudioBuffers playback queue (24 kHz).
    let mut answerer_playback_24k = Vec::<i16>::new();
    let playback_deadline = Instant::now() + Duration::from_secs(3);
    while answerer_playback_24k.len() < 480 * 4 && Instant::now() < playback_deadline {
        let chunk = audio_tap.drain_test_playback_24k();
        if !chunk.is_empty() {
            answerer_playback_24k.extend_from_slice(&chunk);
        } else {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let playback_rms = pcm_rms(&answerer_playback_24k[480.min(answerer_playback_24k.len())..]);
    assert!(
        playback_rms > 800.0,
        "Expected non-silent 24 kHz talkback PCM in VoiceAudio playback queue, got RMS={playback_rms} (samples={})",
        answerer_playback_24k.len()
    );

    // Verify Answerer emitted the "teleop" event for Offerer's "servo.drive".
    let mut got_teleop = false;
    let teleop_deadline = Instant::now() + Duration::from_secs(3);
    while !got_teleop && Instant::now() < teleop_deadline {
        if let Some(ev) = answerer.next_event(Some("sess-e2e".to_owned()), 200).await {
            if let WebRtcEvent::Teleop {
                session_id,
                payload_json,
                payload,
            } = ev
            {
                assert_eq!(session_id, "sess-e2e");
                assert_eq!(payload_json, drive_msg);
                assert_eq!(payload.unwrap()["type"], "servo.drive");
                got_teleop = true;
            }
        }
    }
    assert!(
        got_teleop,
        "Answerer did not receive servo.drive teleop event"
    );

    let stats = answerer.status();
    assert!(stats.video_frames_sent >= 2);
    assert_eq!(stats.video_write_errors, 0);
    assert_eq!(stats.video_encoder_errors, 0);
    assert_eq!(stats.last_video_error, None);
    assert!(stats.audio_frames_sent >= 4);
    assert!(stats.audio_frames_received >= 4);

    // Verify encoder errors are tracked per active session and exposed via camelCase JSON.
    answerer.record_test_video_encoder_error(
        "sess-other",
        "ERR_H264_CODEC_EXCEPTION",
        "stale session should be ignored",
    );
    assert_eq!(answerer.status().video_encoder_errors, 0);

    answerer.record_test_video_encoder_error(
        "sess-e2e",
        "ERR_H264_CODEC_EXCEPTION",
        "simulated codec stall after 8 frames",
    );
    let err_stats = answerer.status();
    assert_eq!(err_stats.video_encoder_errors, 1);
    assert_eq!(
        err_stats.last_video_error.as_deref(),
        Some(
            "[stage=webrtc.video.encoder code=ERR_H264_CODEC_EXCEPTION] simulated codec stall after 8 frames"
        )
    );
    let err_json = serde_json::to_value(&err_stats).expect("serialize MobileWebRtcState");
    assert_eq!(err_json["videoEncoderErrors"], 1);
    assert_eq!(err_json["videoWriteErrors"], 0);
    assert_eq!(
        err_json["lastVideoError"],
        "[stage=webrtc.video.encoder code=ERR_H264_CODEC_EXCEPTION] simulated codec stall after 8 frames"
    );

    // 7. Verify hot reconfigure updates parameters and triggers keyframe request without closing PC.
    let reconf = answerer
        .reconfigure(MobileWebRtcReconfigureParams {
            session_id: "sess-e2e".to_owned(),
            facing: Some("back".to_owned()),
            max_dimension: Some(1280),
            max_fps: Some(60),
            audio_receive: Some(true),
            audio_send: Some(false),
            request_keyframe: Some(true),
        })
        .await
        .expect("reconfigure");
    assert!(reconf.active);
    assert_eq!(reconf.state, "connected");
    assert_eq!(reconf.facing, "back");
    assert_eq!(reconf.max_dimension, 1280);
    assert_eq!(reconf.max_fps, 60);
    assert!(!reconf.audio_send);
    assert!(answerer.keyframe_request_count() >= 1);

    // 8. Verify close tears down cleanly and emits Closed event.
    let closed_state = answerer
        .close(Some("sess-e2e".to_owned()), Some("test_done".to_owned()))
        .await;
    assert!(!closed_state.active);
    assert_eq!(closed_state.state, "closed");
    assert!(!closed_state.data_channel_open);

    let mut saw_closed = false;
    for _ in 0..8 {
        match answerer.next_event(Some("sess-e2e".to_owned()), 200).await {
            Some(WebRtcEvent::Closed { reason, state, .. }) => {
                assert_eq!(state, "closed");
                assert_eq!(reason.as_deref(), Some("test_done"));
                saw_closed = true;
                break;
            }
            Some(_) => continue,
            None => break,
        }
    }
    assert!(saw_closed, "Expected WebRtcEvent::Closed after close()");

    let _ = offer_cmd_tx.send(OffererCmd::Stop).await;
    let _ = offerer_task.await;
}

enum OffererCmd {
    SendTeleop(String),
    SendOpusFrames(Vec<Vec<i16>>),
    Stop,
}

enum OffererObs {
    Connected,
    ChannelOpen(String),
    ChannelText(String),
    VideoFrame { bytes: Vec<u8>, is_keyframe: bool },
    AudioPcm48k(Vec<i16>),
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn accept_offer_reports_empty_video_codec_when_offer_lacks_h264() {
    let device_camera = Arc::new(DeviceCameraHost::from_data_dir(None));
    device_camera.set_foreground(true);
    let audio_tap = Arc::new(WebRtcAudioTap::standalone_for_test());
    let answerer = EmbodiedWebRtcHost::new_with_options(device_camera, audio_tap, true);

    let mut offer_cfg = RtcConfig::new()
        .clear_codecs()
        .enable_vp8(true)
        .enable_opus(true, false);
    let _ = offer_cfg.codec_config();
    let mut offer_rtc = offer_cfg.build(Instant::now());
    let offer_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234);
    offer_rtc.add_local_candidate(Candidate::host(offer_addr, "udp").expect("host cand"));

    let (sdp_offer, _pending) = {
        let mut sdp = offer_rtc.sdp_api();
        sdp.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        sdp.add_media(MediaKind::Audio, Direction::SendRecv, None, None, None);
        sdp.apply().expect("vp8-only offer")
    };

    let answer_res = answerer
        .accept_offer(MobileWebRtcOfferParams {
            session_id: "sess-no-h264".to_owned(),
            sdp: sdp_offer.to_sdp_string(),
            facing: Some("front".to_owned()),
            max_dimension: Some(640),
            max_fps: Some(30),
            audio_receive: Some(true),
            audio_send: Some(true),
        })
        .await
        .expect("accept_offer should succeed for audio even if H.264 is absent");

    assert_eq!(answer_res.video_codec, "");
    assert_eq!(answer_res.audio_codec, "opus");
    assert_eq!(answerer.status().video_codec, None);
    let _ = answerer
        .close(
            Some("sess-no-h264".to_owned()),
            Some("test_done".to_owned()),
        )
        .await;
}
