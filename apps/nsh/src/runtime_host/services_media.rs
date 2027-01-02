//! Audio, Xiaomi camera, device camera, and IMU motion native services
//! directly attached to Runtime VM #2.

use base64::Engine as _;
use serde_json::{Value, json};
use std::{cell::RefCell, path::Path, rc::Rc, sync::Arc};

use crate::local_tts::LocalTtsHost;
use crate::{
    audio::VoiceAudio,
    camera::XiaomiCameraHost,
    credentials::CredentialVault,
    device_camera::DeviceCameraHost,
    device_motion::DeviceMotionHost,
    media_web_player::MediaWebPlayerHost,
    webrtc::{
        EmbodiedWebRtcHost, MobileWebRtcCloseParams, MobileWebRtcIceParams,
        MobileWebRtcOfferParams, MobileWebRtcReconfigureParams,
    },
};

use super::services_sys::str_arg;

pub(crate) struct MediaServices {
    media_web_player: MediaWebPlayerHost,
    pub(crate) audio: Rc<RefCell<VoiceAudio>>,
    pub(crate) xiaomi_camera: Arc<XiaomiCameraHost>,
    pub(crate) device_camera: Arc<DeviceCameraHost>,
    pub(crate) device_motion: Arc<DeviceMotionHost>,
    pub(crate) local_tts: Arc<LocalTtsHost>,
    pub(crate) embodied_webrtc: Arc<EmbodiedWebRtcHost>,
}

pub(crate) struct MediaAsyncHandles {
    pub(crate) audio: Rc<RefCell<VoiceAudio>>,
    pub(crate) xiaomi_camera: Arc<XiaomiCameraHost>,
    pub(crate) device_camera: Arc<DeviceCameraHost>,
    pub(crate) device_motion: Arc<DeviceMotionHost>,
    pub(crate) local_tts: Arc<LocalTtsHost>,
    pub(crate) embodied_webrtc: Arc<EmbodiedWebRtcHost>,
}

impl MediaServices {
    pub(crate) fn new(data_dir: &Path, platform_os: &str) -> Result<Self, String> {
        let audio = Rc::new(RefCell::new(VoiceAudio::from_data_dir(data_dir)?));
        let cam_vault = CredentialVault::from_data_dir(data_dir, platform_os)?;
        let xiaomi_camera = Arc::new(XiaomiCameraHost::from_vault(cam_vault));
        let device_camera = Arc::new(DeviceCameraHost::from_data_dir(Some(data_dir)));
        let device_motion = Arc::new(DeviceMotionHost::new());
        let audio_tap = audio.borrow().webrtc_tap();
        let embodied_webrtc = EmbodiedWebRtcHost::new(device_camera.clone(), audio_tap);
        Ok(Self {
            media_web_player: MediaWebPlayerHost,
            audio,
            xiaomi_camera,
            device_camera,
            device_motion,
            local_tts: Arc::new(LocalTtsHost::from_data_dir(data_dir)),
            embodied_webrtc,
        })
    }

    pub(crate) fn close(&self) {
        self.embodied_webrtc.close_nonblocking("runtime_close");
        self.media_web_player.close_login();
        self.media_web_player.stop();
        self.audio.borrow_mut().stop();
        self.xiaomi_camera.stop_all();
        self.device_camera.stop_all();
        self.device_motion.stop_all();
        self.local_tts.cancel_download();
        self.local_tts.cancel();
    }

    pub(crate) fn call_sync(
        &self,
        service: &str,
        method: &str,
        args: &Value,
    ) -> Result<Value, String> {
        match service {
            "media_web_player" => self.call_media_web_player_sync(method, args),
            "audio" => self.call_audio_sync(method, args),
            "xiaomi_camera" => self.call_xiaomi_camera_sync(method, args),
            "device_camera" => self.call_device_camera_sync(method, args),
            "device_motion" => self.call_device_motion_sync(method, args),
            "local_tts" => self.call_local_tts_sync(method, args),
            "embodied_webrtc" => self.call_embodied_webrtc_sync(method, args),
            _ => Err(format!("ERR_UNKNOWN_SERVICE: {service}")),
        }
    }

    pub(crate) async fn call_async(
        handles: MediaAsyncHandles,
        service: String,
        method: String,
        args: Value,
    ) -> Result<Value, String> {
        let MediaAsyncHandles {
            audio,
            xiaomi_camera,
            device_camera,
            device_motion,
            local_tts,
            embodied_webrtc,
        } = handles;
        match service.as_str() {
            "local_tts" => match method.as_str() {
                "installPack" => {
                    let pack_id = str_arg(&args, "packId")?.to_owned();
                    let url = str_arg(&args, "url")?.to_owned();
                    let expected_sha256 = args["expectedSha256"].as_str().map(str::to_owned);
                    let bearer_token = args["bearerToken"].as_str().map(str::to_owned);
                    let res = local_tts
                        .install_pack(pack_id, url, expected_sha256, bearer_token)
                        .await;
                    serde_json::to_value(res).map_err(|e| e.to_string())
                }
                "removePack" => {
                    let pack_id = str_arg(&args, "packId")?.to_owned();
                    let res = local_tts.remove_pack(pack_id).await;
                    serde_json::to_value(res).map_err(|e| e.to_string())
                }
                "loadModel" => {
                    let pack_id = str_arg(&args, "packId")?.to_owned();
                    let res = local_tts.load_model(pack_id).await;
                    serde_json::to_value(res).map_err(|e| e.to_string())
                }
                "unloadModel" => {
                    let res = local_tts.unload_model().await;
                    serde_json::to_value(res).map_err(|e| e.to_string())
                }
                "synthesize" => {
                    let text = str_arg(&args, "text")?.to_owned();
                    let sid = args["sid"].as_i64().unwrap_or(0) as i32;
                    let speed = args["speed"].as_f64().unwrap_or(1.0);
                    let lang = args["lang"].as_str().map(str::to_owned);
                    let num_steps = args["numSteps"].as_i64().map(|v| v as i32);
                    let silence_scale = args["silenceScale"].as_f64();
                    let res = local_tts
                        .synthesize(text, sid, speed, lang, num_steps, silence_scale)
                        .await;
                    let pcm_b64 = base64::engine::general_purpose::STANDARD.encode(&res.pcm24k);
                    Ok(json!({
                        "ok": res.ok,
                        "cancelled": res.cancelled,
                        "pcm24kBase64": pcm_b64,
                        "sampleRate": res.sample_rate,
                        "nativeSampleRate": res.native_sample_rate,
                        "durationMs": res.duration_ms,
                        "synthMs": res.synth_ms,
                        "rtf": res.rtf,
                        "failure": res.failure,
                    }))
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: local_tts.{method}")),
            },
            "audio" => match method.as_str() {
                "startWake" => {
                    let generation = args["generation"].as_u64().unwrap_or(0) as u32;
                    let resume_focus = args["resumeFocus"].as_bool().unwrap_or(false);
                    let prepared = audio.borrow_mut().prepare_wake_direct(generation)?;
                    let directory = match prepared {
                        None => return Ok(json!(false)),
                        Some(None) => return Ok(json!(true)),
                        Some(Some(dir)) => dir,
                    };
                    let spotter = tokio::task::spawn_blocking(move || {
                        VoiceAudio::kws_new_blocking(&directory)
                    })
                    .await
                    .map_err(|_| "Cannot load local wake model".to_owned())??;
                    let started =
                        audio
                            .borrow_mut()
                            .finish_wake_direct(generation, resume_focus, spotter)?;
                    Ok(json!(started))
                }
                "transcribeLocal" => {
                    let b64 = str_arg(&args, "pcmBase64")?;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| e.to_string())?;
                    let sample_rate = args["sampleRate"].as_u64().unwrap_or(16000) as u32;
                    let runner = audio.borrow().sense_voice_runner();
                    let text =
                        tokio::task::spawn_blocking(move || runner.transcribe(bytes, sample_rate))
                            .await
                            .map_err(|_| {
                                "asr.local:ERR_THREAD_CANCELLED:Local ASR task cancelled".to_owned()
                            })??;
                    Ok(json!(text))
                }
                "awaitLocalAsr" => {
                    let utterance_id = str_arg(&args, "utteranceId")?;
                    let runner = audio.borrow().sense_voice_runner();
                    let text =
                        tokio::task::spawn_blocking(move || runner.await_utterance(&utterance_id))
                            .await
                            .map_err(|_| {
                                "asr.local:ERR_THREAD_CANCELLED:Local ASR task cancelled".to_owned()
                            })??;
                    Ok(json!(text))
                }
                "releaseCascadedModelMemory" => {
                    let (gate, unloaded) = audio.borrow_mut().begin_release_cascaded_direct()?;
                    tokio::task::spawn_blocking(move || -> Result<(), String> {
                        if let Some(thread) = gate {
                            thread
                                .join()
                                .map_err(|_| "Neural gate worker panicked".to_owned())?;
                        }
                        unloaded
                            .recv()
                            .map_err(|_| "SenseVoice worker stopped during release".to_owned())
                    })
                    .await
                    .map_err(|_| "Model release cancelled".to_owned())??;
                    Ok(Value::Null)
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: audio.{method}")),
            },
            "xiaomi_camera" => match method.as_str() {
                "initialize" => Ok(json!(xiaomi_camera.initialize_direct().await?)),
                "login" => Ok(json!(
                    xiaomi_camera
                        .login_direct(
                            str_arg(&args, "username")?,
                            str_arg(&args, "password")?,
                            args["region"].as_str().unwrap_or("cn").to_owned(),
                        )
                        .await?
                )),
                "submit" => Ok(json!(
                    xiaomi_camera
                        .submit_direct(str_arg(&args, "answer")?)
                        .await?
                )),
                "resumeLogin" => Ok(json!(xiaomi_camera.resume_login_direct().await?)),
                "refreshCaptcha" => Ok(json!(xiaomi_camera.refresh_captcha_direct().await?)),
                "resendTicket" => Ok(json!(xiaomi_camera.resend_ticket_direct().await?)),
                "logout" => {
                    xiaomi_camera.logout_direct().await?;
                    Ok(Value::Null)
                }
                "openPreview" => Ok(json!(
                    xiaomi_camera
                        .open_preview_direct(str_arg(&args, "did")?)
                        .await?
                )),
                "panTilt" => {
                    xiaomi_camera
                        .pan_tilt_direct(str_arg(&args, "did")?, str_arg(&args, "direction")?)
                        .await?;
                    Ok(Value::Null)
                }
                "captureDevice" => {
                    let frame = xiaomi_camera
                        .capture_device_direct(str_arg(&args, "requestId")?)
                        .await?;
                    serde_json::to_value(frame).map_err(|e| e.to_string())
                }
                "capture" => {
                    let frame = xiaomi_camera
                        .capture_direct(str_arg(&args, "sessionId")?)
                        .await?;
                    serde_json::to_value(frame).map_err(|e| e.to_string())
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: xiaomi_camera.{method}")),
            },
            "device_camera" => match method.as_str() {
                "requestPermission" => Ok(json!(device_camera.request_permission_direct().await?)),
                "openSession" => Ok(json!(
                    device_camera
                        .open_session_direct(
                            args["facing"].as_str().unwrap_or("front").to_owned(),
                            args["maxDimension"].as_i64().unwrap_or(640) as i32,
                            args["maxFps"].as_i64().unwrap_or(15) as i32,
                            args["sessionId"].as_str().unwrap_or("").to_owned(),
                        )
                        .await?
                )),
                "openSample" => Ok(json!(
                    device_camera
                        .open_sample_direct(
                            args["facing"].as_str().unwrap_or("front").to_owned(),
                            args["maxDimension"].as_i64().unwrap_or(640) as i32,
                            args["maxFps"].as_i64().unwrap_or(15) as i32,
                            args["sessionId"].as_str().unwrap_or("").to_owned(),
                        )
                        .await?
                )),
                "captureFrame" => {
                    let frame = device_camera
                        .capture_frame_direct(
                            str_arg(&args, "sessionId")?,
                            args["maxDimension"].as_i64().unwrap_or(640) as i32,
                            args["afterSeq"].as_f64().unwrap_or(0.0),
                        )
                        .await?;
                    serde_json::to_value(frame).map_err(|e| e.to_string())
                }
                "captureFaces" => {
                    let frame = device_camera
                        .capture_faces_direct(
                            str_arg(&args, "sessionId")?,
                            args["afterSeq"].as_f64().unwrap_or(0.0),
                        )
                        .await?;
                    serde_json::to_value(frame).map_err(|e| e.to_string())
                }
                "captureCroppedPortrait" => {
                    let portrait = device_camera
                        .capture_cropped_portrait_direct(
                            str_arg(&args, "sessionId")?,
                            crate::device_camera::PortraitCropRequest {
                                x: args["x"].as_f64().unwrap_or(0.0),
                                y: args["y"].as_f64().unwrap_or(0.0),
                                width: args["width"].as_f64().unwrap_or(0.0),
                                height: args["height"].as_f64().unwrap_or(0.0),
                                portrait_id: str_arg(&args, "portraitId")?,
                                max_dimension: args["maxDimension"].as_i64().unwrap_or(512) as i32,
                                jpeg_quality: args["jpegQuality"].as_i64().unwrap_or(85) as i32,
                            },
                        )
                        .await?;
                    serde_json::to_value(portrait).map_err(|e| e.to_string())
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: device_camera.{method}")),
            },
            "device_motion" => match method.as_str() {
                "startSession" => Ok(json!(
                    device_motion
                        .start_session_direct(
                            args["rateHz"].as_i64().unwrap_or(50) as i32,
                            args["sessionId"].as_str().unwrap_or("").to_owned(),
                        )
                        .await?
                )),
                "startSample" => Ok(json!(
                    device_motion
                        .start_sample_direct(
                            args["rateHz"].as_i64().unwrap_or(50) as i32,
                            args["sessionId"].as_str().unwrap_or("").to_owned(),
                        )
                        .await?
                )),
                "readNextSample" => {
                    let sample = device_motion
                        .read_next_sample_direct(
                            str_arg(&args, "sessionId")?,
                            args["afterSeq"].as_f64().unwrap_or(0.0),
                        )
                        .await?;
                    serde_json::to_value(sample).map_err(|e| e.to_string())
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: device_motion.{method}")),
            },
            "embodied_webrtc" => match method.as_str() {
                "acceptOffer" => {
                    let params: MobileWebRtcOfferParams = serde_json::from_value(args)
                        .map_err(|e| format!("[stage=webrtc.offer code=ERR_INVALID_ARGS] {e}"))?;
                    let want_audio =
                        params.audio_receive.unwrap_or(true) || params.audio_send.unwrap_or(true);
                    if want_audio {
                        let _ = audio.borrow_mut().ensure_webrtc_audio_started();
                    }
                    let answer = embodied_webrtc.accept_offer(params).await?;
                    serde_json::to_value(answer).map_err(|e| e.to_string())
                }
                "addIceCandidate" => {
                    let params: MobileWebRtcIceParams = serde_json::from_value(args)
                        .map_err(|e| format!("[stage=webrtc.ice code=ERR_INVALID_ARGS] {e}"))?;
                    let res = embodied_webrtc.add_ice_candidate(params).await?;
                    serde_json::to_value(res).map_err(|e| e.to_string())
                }
                "reconfigure" => {
                    let params: MobileWebRtcReconfigureParams = serde_json::from_value(args)
                        .map_err(|e| {
                            format!("[stage=webrtc.reconfigure code=ERR_INVALID_ARGS] {e}")
                        })?;
                    if params.audio_receive == Some(true) || params.audio_send == Some(true) {
                        let _ = audio.borrow_mut().ensure_webrtc_audio_started();
                    }
                    let state = embodied_webrtc.reconfigure(params).await?;
                    serde_json::to_value(state).map_err(|e| e.to_string())
                }
                "close" => {
                    let params: MobileWebRtcCloseParams = if args.is_null() {
                        MobileWebRtcCloseParams {
                            session_id: None,
                            reason: None,
                        }
                    } else {
                        serde_json::from_value(args).map_err(|e| {
                            format!("[stage=webrtc.close code=ERR_INVALID_ARGS] {e}")
                        })?
                    };
                    let state = embodied_webrtc
                        .close(params.session_id, params.reason)
                        .await;
                    if !state.active {
                        audio.borrow_mut().release_webrtc_audio_if_owned();
                    }
                    serde_json::to_value(state).map_err(|e| e.to_string())
                }
                "nextEvent" => {
                    let session_id = args["sessionId"].as_str().map(ToOwned::to_owned);
                    let timeout_ms = args["timeoutMs"].as_u64().unwrap_or(250);
                    match embodied_webrtc.next_event(session_id, timeout_ms).await {
                        Some(ev) => serde_json::to_value(ev).map_err(|e| e.to_string()),
                        None => Ok(Value::Null),
                    }
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: embodied_webrtc.{method}")),
            },
            _ => Err(format!("ERR_UNKNOWN_ASYNC_SERVICE: {service}.{method}")),
        }
    }

    fn call_audio_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        let mut audio = self.audio.borrow_mut();
        match method {
            "setAecMode" => {
                audio.set_aec_mode(str_arg(args, "mode")?)?;
                Ok(Value::Null)
            }
            "setWakeDoaEnabled" => {
                audio.set_wake_doa_enabled(args["enabled"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "takeWakeDoa" => {
                let seq = args["wakeSeq"].as_u64().unwrap_or(0) as u32;
                serde_json::to_value(audio.take_wake_doa(seq)).map_err(|e| e.to_string())
            }
            "requestPermission" => Ok(json!(audio.request_permission()?)),
            "start" => {
                audio.start(args["capture"].as_bool().unwrap_or(false))?;
                Ok(Value::Null)
            }
            "enqueue" => {
                let pcm = decode_b64_arg(args, "pcmBase64")?;
                let sr = args["sampleRate"].as_u64().unwrap_or(24000) as u32;
                audio.enqueue(pcm, sr)?;
                Ok(Value::Null)
            }
            "clearPlayback" => {
                audio.clear_playback();
                Ok(Value::Null)
            }
            "beginWake" => Ok(json!(audio.begin_wake())),
            "setCaptureMode" => {
                audio.set_capture_mode(str_arg(args, "mode")?)?;
                Ok(Value::Null)
            }
            "setCascadedConfig" => {
                audio.set_cascaded_config(str_arg(args, "configJson")?)?;
                Ok(Value::Null)
            }
            "setPlaybackGain" => {
                let gain = args["gainLinear"].as_f64().unwrap_or(1.0);
                let ramp = args["rampMs"].as_u64().map(|v| v as u32);
                audio.set_playback_gain(gain, ramp)?;
                Ok(Value::Null)
            }
            "drainCascadedEvents" => {
                serde_json::to_value(audio.drain_cascaded_events()).map_err(|e| e.to_string())
            }
            "pollCascadedTick" => {
                serde_json::to_value(audio.poll_cascaded_tick()).map_err(|e| e.to_string())
            }
            "cancelLocalAsr" => {
                audio.cancel_local_asr(str_arg(args, "utteranceId")?);
                Ok(Value::Null)
            }
            "prewarmLocalAsr" => {
                audio.prewarm_local_asr();
                Ok(Value::Null)
            }
            "takeLocalAsrMetrics" => Ok(json!(audio.take_local_asr_metrics())),
            "speakSystemTts" => {
                audio.speak_system_tts(
                    str_arg(args, "utteranceId")?,
                    str_arg(args, "text")?,
                    args["lang"].as_str().unwrap_or("zh-CN").to_owned(),
                )?;
                Ok(Value::Null)
            }
            "stopSystemTts" => {
                audio.stop_system_tts();
                Ok(Value::Null)
            }
            "startModelDownload" => {
                audio.start_model_download(str_arg(args, "requestJson")?)?;
                Ok(Value::Null)
            }
            "pollModelDownload" => Ok(json!(audio.poll_model_download(str_arg(args, "modelId")?))),
            "cancelModelDownload" => {
                audio.cancel_model_download(str_arg(args, "modelId")?)?;
                Ok(Value::Null)
            }
            "inspectModelDir" => Ok(json!(
                audio.inspect_model_dir(str_arg(args, "requestJson")?)
            )),
            "deleteModelDir" => {
                audio.delete_model_dir(str_arg(args, "virtualDir")?)?;
                Ok(Value::Null)
            }
            "enqueueCue" => {
                let pcm = decode_b64_arg(args, "pcmBase64")?;
                let sr = args["sampleRate"].as_u64().unwrap_or(24000) as u32;
                audio.enqueue_cue(pcm, sr)?;
                Ok(Value::Null)
            }
            "playReadyCue" => {
                audio.play_ready_cue()?;
                Ok(Value::Null)
            }
            "playWakeSoftCue" => {
                audio.play_wake_soft_cue()?;
                Ok(Value::Null)
            }
            "playWakeAckPcm" => {
                let pcm = decode_b64_arg(args, "pcmBase64")?;
                let sr = args["sampleRate"].as_u64().unwrap_or(24000) as u32;
                audio.play_wake_ack_pcm(pcm, sr)?;
                Ok(Value::Null)
            }
            "playDockCue" => {
                audio.play_dock_cue(args["docked"].as_bool().unwrap_or(false))?;
                Ok(Value::Null)
            }
            "setMuted" => {
                audio.set_muted(args["muted"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "setFastpathModel" => {
                let bytes = decode_b64_arg(args, "bytesBase64")?;
                audio.set_fastpath_model(bytes)?;
                Ok(Value::Null)
            }
            "pushFastpathIndex" => {
                audio.push_fastpath_index(str_arg(args, "indexJson")?)?;
                Ok(Value::Null)
            }
            "setFastpathHold" => {
                audio.set_fastpath_hold(args["enabled"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "drainFastpathEvents" => {
                serde_json::to_value(audio.drain_fastpath_events()).map_err(|e| e.to_string())
            }
            "takeWakeRewindPackets" => {
                let from_sample = args["fromSample16k"]
                    .as_u64()
                    .or_else(|| args["fromSample16k"].as_f64().map(|v| v.max(0.0) as u64))
                    .unwrap_or(0);
                serde_json::to_value(audio.take_wake_rewind_packets(from_sample))
                    .map_err(|e| e.to_string())
            }
            "drainCapture" => {
                serde_json::to_value(audio.drain_capture()).map_err(|e| e.to_string())
            }
            "status" => serde_json::to_value(audio.status()).map_err(|e| e.to_string()),
            "stop" => {
                audio.stop();
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: audio.{method}")),
        }
    }

    fn call_local_tts_sync(&self, method: &str, _args: &Value) -> Result<Value, String> {
        match method {
            "supported" => Ok(json!(self.local_tts.supported())),
            "storageDir" => Ok(json!(self.local_tts.storage_dir())),
            "listPacks" => {
                serde_json::to_value(self.local_tts.list_packs()).map_err(|e| e.to_string())
            }
            "downloadStatus" => {
                serde_json::to_value(self.local_tts.download_status()).map_err(|e| e.to_string())
            }
            "cancelDownload" => {
                self.local_tts.cancel_download();
                Ok(Value::Null)
            }
            "modelStatus" => {
                serde_json::to_value(self.local_tts.model_status()).map_err(|e| e.to_string())
            }
            "cancel" => Ok(json!(self.local_tts.cancel())),
            _ => Err(format!("ERR_UNKNOWN_METHOD: local_tts.{method}")),
        }
    }

    fn call_xiaomi_camera_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "cancelLogin" => {
                self.xiaomi_camera.cancel_login();
                Ok(Value::Null)
            }
            "setPreviewAudio" => {
                self.xiaomi_camera.set_preview_audio(
                    str_arg(args, "sessionId")?,
                    args["enabled"].as_bool().unwrap_or(false),
                )?;
                Ok(Value::Null)
            }
            "previewAudioState" => Ok(json!(
                self.xiaomi_camera
                    .preview_audio_state(str_arg(args, "sessionId")?)
            )),
            "closePreview" => {
                self.xiaomi_camera
                    .close_preview(str_arg(args, "sessionId")?);
                Ok(Value::Null)
            }
            "beginCapture" => Ok(json!(
                self.xiaomi_camera.begin_capture(str_arg(args, "did")?)?
            )),
            "cancelCapture" => {
                self.xiaomi_camera
                    .cancel_capture(str_arg(args, "requestId")?);
                Ok(Value::Null)
            }
            "status" => Ok(json!(
                self.xiaomi_camera.status(str_arg(args, "sessionId")?)?
            )),
            "close" => {
                self.xiaomi_camera.close(str_arg(args, "sessionId")?);
                Ok(Value::Null)
            }
            "stopAll" => {
                self.xiaomi_camera.stop_all();
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: xiaomi_camera.{method}")),
        }
    }

    fn call_device_camera_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "permission" => Ok(json!(self.device_camera.permission())),
            "reconfigureSession" => {
                self.device_camera.reconfigure_session(
                    str_arg(args, "sessionId")?,
                    args["maxDimension"].as_i64().unwrap_or(640) as i32,
                    args["maxFps"].as_i64().unwrap_or(15) as i32,
                )?;
                Ok(Value::Null)
            }
            "status" => Ok(json!(
                self.device_camera.status(str_arg(args, "sessionId")?)?
            )),
            "deletePortrait" => Ok(json!(
                self.device_camera
                    .delete_portrait(str_arg(args, "portraitIdOrUri")?)?
            )),
            "cameraHfovDeg" => Ok(json!(
                self.device_camera
                    .camera_hfov_deg(args["facing"].as_str().unwrap_or("front").to_owned())
            )),
            "closeSession" => {
                self.device_camera
                    .close_session(str_arg(args, "sessionId")?);
                Ok(Value::Null)
            }
            "setForeground" => {
                self.device_camera
                    .set_foreground(args["active"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "stopAll" => {
                self.device_camera.stop_all();
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: device_camera.{method}")),
        }
    }

    fn call_device_motion_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "availability" => Ok(json!(self.device_motion.availability())),
            "status" => Ok(json!(
                self.device_motion.status(str_arg(args, "sessionId")?)?
            )),
            "latestSample" => {
                let sample = self
                    .device_motion
                    .latest_sample(str_arg(args, "sessionId")?)?;
                serde_json::to_value(sample).map_err(|e| e.to_string())
            }
            "resetHeading" => {
                let sample = self.device_motion.reset_heading(
                    str_arg(args, "sessionId")?,
                    args["headingDeg"].as_f64().unwrap_or(0.0),
                )?;
                serde_json::to_value(sample).map_err(|e| e.to_string())
            }
            "pushSampleQuaternion" => {
                let sample = self.device_motion.push_sample_quaternion(
                    str_arg(args, "sessionId")?,
                    args["qw"].as_f64().unwrap_or(1.0),
                    args["qx"].as_f64().unwrap_or(0.0),
                    args["qy"].as_f64().unwrap_or(0.0),
                    args["qz"].as_f64().unwrap_or(0.0),
                    args["monotonicMs"].as_f64().unwrap_or(0.0),
                )?;
                serde_json::to_value(sample).map_err(|e| e.to_string())
            }
            "stopSession" => {
                self.device_motion.stop_session(str_arg(args, "sessionId")?);
                Ok(Value::Null)
            }
            "setForeground" => {
                self.device_motion
                    .set_foreground(args["active"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "stopAll" => {
                self.device_motion.stop_all();
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: device_motion.{method}")),
        }
    }

    fn call_media_web_player_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "supported" => Ok(json!(self.media_web_player.supported())),
            "loadHtml" => {
                let html = str_arg(args, "html")?.to_owned();
                let base_url = str_arg(args, "baseUrl")?.to_owned();
                Ok(json!(self.media_web_player.load_html(html, base_url)?))
            }
            "evalJs" => {
                let script = str_arg(args, "script")?.to_owned();
                Ok(json!(self.media_web_player.eval_js(script)?))
            }
            "stop" => Ok(json!(self.media_web_player.stop())),
            "openLogin" => {
                let url = str_arg(args, "url")?.to_owned();
                let title = args["title"].as_str().map(str::to_owned);
                Ok(json!(self.media_web_player.open_login(url, title)?))
            }
            "closeLogin" => Ok(json!(self.media_web_player.close_login())),
            "drainEventsJson" => Ok(json!(self.media_web_player.drain_events_json())),
            _ => Err(format!("ERR_UNKNOWN_METHOD: media_web_player.{method}")),
        }
    }

    fn call_embodied_webrtc_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "status" => {
                serde_json::to_value(self.embodied_webrtc.status()).map_err(|e| e.to_string())
            }
            "sendTelemetry" => {
                let session_id = args["sessionId"].as_str();
                let payload_json = if let Some(s) = args["payloadJson"].as_str() {
                    s.to_owned()
                } else if !args["payload"].is_null() {
                    args["payload"].to_string()
                } else {
                    return Err(
                        "[stage=webrtc.telemetry code=ERR_MISSING_PAYLOAD] Expected payloadJson or payload"
                            .to_owned(),
                    );
                };
                let sent = self
                    .embodied_webrtc
                    .send_telemetry(session_id, payload_json);
                Ok(json!(sent))
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: embodied_webrtc.{method}")),
        }
    }
}

fn decode_b64_arg(args: &Value, key: &str) -> Result<Vec<u8>, String> {
    let raw = str_arg(args, key)?;
    base64::engine::general_purpose::STANDARD
        .decode(raw)
        .map_err(|e| format!("ERR_BASE64_{key}: {e}"))
}
