//! Direct native bindings installed inside Runtime VM #2.
//! Owns the VM-local `nsh_node_compat::Bridge` (plus `LinuxShell` on mobile aarch64)
//! and attaches all 10 hardware/credential/scheduling Rust services directly without
//! hopping through UI VM #1.

use rquickjs::{Ctx, Function, prelude::Async};
use serde_json::{Value, json};
use std::{rc::Rc, sync::Arc};

use super::{services_media::MediaServices, services_sys::SysServices};

pub(crate) struct NativeServicesGuard {
    pub(crate) bridge: Rc<nsh_node_compat::Bridge>,
    pub(crate) sys: Arc<SysServices>,
    pub(crate) media: Rc<MediaServices>,
}

impl NativeServicesGuard {
    pub(crate) fn close(&self) {
        self.media.close();
        self.sys.close();
        self.bridge.close();
    }
}

fn json_result(res: Result<Value, String>) -> String {
    match res {
        Ok(value) => json!({ "value": value }).to_string(),
        Err(error) => json!({ "error": error }).to_string(),
    }
}

pub(crate) fn install(
    ctx: &Ctx<'_>,
    data_dir: &std::path::Path,
    platform_os: &str,
) -> rquickjs::Result<NativeServicesGuard> {
    let compat_dir = data_dir.join("node-compat");
    std::fs::create_dir_all(&compat_dir).map_err(|e| {
        rquickjs::Error::new_from_js_message("io", "node-compat dir", e.to_string())
    })?;

    #[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
    let shell_runner = Some(Arc::new(
        crate::linux_shell::LinuxShell::new(&compat_dir)
            .map_err(|e| rquickjs::Error::new_from_js_message("io", "linux-shell", e))?,
    ) as Arc<dyn nsh_node_compat::shell_runner::ShellRunner>);
    #[cfg(not(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64")))]
    let shell_runner: Option<Arc<dyn nsh_node_compat::shell_runner::ShellRunner>> = None;

    let bridge = nsh_node_compat::install_with_shell_runner(ctx, &compat_dir, shell_runner)?;

    let sys = Arc::new(
        SysServices::new(data_dir, platform_os)
            .map_err(|e| rquickjs::Error::new_from_js_message("native", "sys services", e))?,
    );
    let media = Rc::new(
        MediaServices::new(data_dir, platform_os)
            .map_err(|e| rquickjs::Error::new_from_js_message("native", "media services", e))?,
    );

    // Unified synchronous dispatch: `__looi_native_sync(service, method, argsJson)`.
    {
        let sys_sync = sys.clone();
        let media_sync = media.clone();
        ctx.globals().set(
            "__looi_native_sync",
            Function::new(
                ctx.clone(),
                move |service: String, method: String, args_json: Option<String>| -> String {
                    let res = (|| -> Result<Value, String> {
                        let args: Value = match args_json.as_deref() {
                            Some(raw) if !raw.is_empty() => {
                                serde_json::from_str(raw).map_err(|e| e.to_string())?
                            }
                            _ => Value::Null,
                        };
                        match service.as_str() {
                            "phone" => crate::phone::dispatch(&args),
                            "vault" | "ble" | "schedule" | "calendar" | "update" | "lan_room" => {
                                sys_sync.call_sync(&service, &method, &args)
                            }
                            "local_tts" => media_sync.call_sync(&service, &method, &args),
                            "audio" | "xiaomi_camera" | "device_camera" | "device_motion"
                            | "media_web_player" | "embodied_webrtc" => {
                                media_sync.call_sync(&service, &method, &args)
                            }
                            _ => Err(format!("ERR_UNKNOWN_SERVICE: {service}")),
                        }
                    })();
                    json_result(res)
                },
            )?,
        )?;
    }

    // Unified async dispatch: `__looi_native_async(service, method, argsJson)`.
    {
        let sys_async = sys.clone();
        let audio_async = media.audio.clone();
        let xcam_async = media.xiaomi_camera.clone();
        let dcam_async = media.device_camera.clone();
        let dm_async = media.device_motion.clone();
        let tts_async = media.local_tts.clone();
        let webrtc_async = media.embodied_webrtc.clone();
        ctx.globals().set(
            "__looi_native_async",
            Function::new(
                ctx.clone(),
                Async(
                    move |service: String, method: String, args_json: Option<String>| {
                        let sys = sys_async.clone();
                        let audio = audio_async.clone();
                        let xcam = xcam_async.clone();
                        let dcam = dcam_async.clone();
                        let dm = dm_async.clone();
                        let tts = tts_async.clone();
                        let webrtc = webrtc_async.clone();
                        async move {
                            let res = async {
                                let args: Value = match args_json.as_deref() {
                                    Some(raw) if !raw.is_empty() => {
                                        serde_json::from_str(raw).map_err(|e| e.to_string())?
                                    }
                                    _ => Value::Null,
                                };
                                match service.as_str() {
                                    "schedule" | "calendar" | "update" | "lan_room" => {
                                        sys.call_async(service, method, args).await
                                    }
                                    "audio" | "xiaomi_camera" | "device_camera"
                                    | "device_motion" | "local_tts" | "embodied_webrtc" => {
                                        MediaServices::call_async(
                                            super::services_media::MediaAsyncHandles {
                                                audio,
                                                xiaomi_camera: xcam,
                                                device_camera: dcam,
                                                device_motion: dm,
                                                local_tts: tts,
                                                embodied_webrtc: webrtc,
                                            },
                                            service,
                                            method,
                                            args,
                                        )
                                        .await
                                    }
                                    _ => Err(format!(
                                        "ERR_UNKNOWN_ASYNC_SERVICE: {service}.{method}"
                                    )),
                                }
                            }
                            .await;
                            json_result(res)
                        }
                    },
                ),
            )?,
        )?;
    }

    // Platform & development plugin catalog capabilities mirrored from NodeCompat.
    ctx.globals()
        .set("__looi_platform_os", platform_os.to_owned())?;
    ctx.globals()
        .set("__looi_has_dev_plugins", crate::compat::has_dev_plugins())?;
    ctx.globals().set(
        "__looi_bundled_dev_catalog",
        crate::compat::bundled_dev_catalog().map(str::to_owned),
    )?;

    ctx.globals().set(
        "__looi_fetch_dev_catalog",
        Function::new(
            ctx.clone(),
            Async(move || async move {
                let res = async {
                    let bytes = crate::compat::development_file("catalog").await?;
                    let text =
                        String::from_utf8(bytes).map_err(|e| format!("plugin.dev.catalog: {e}"))?;
                    Ok(json!(text))
                }
                .await;
                json_result(res)
            }),
        )?,
    )?;

    let files_root = compat_dir.join("files");
    ctx.globals().set(
        "__looi_stage_dev_plugin",
        Function::new(
            ctx.clone(),
            Async(move |digest: String, tool: bool| {
                let files_root = files_root.clone();
                async move {
                    let res = async {
                        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err(format!("plugin.dev.digest: {digest}"));
                        }
                        let bytes = match crate::compat::bundled_dev_file(&digest) {
                            Some(bundled) => std::borrow::Cow::Borrowed(bundled),
                            None => std::borrow::Cow::Owned(
                                crate::compat::development_file(&digest).await?,
                            ),
                        };
                        let (directory, name) = if tool {
                            (files_root.join("workspace/.looi-plugin-tools"), digest)
                        } else {
                            (
                                files_root.join("home/plugin-packages"),
                                format!("{digest}.nshpkg"),
                            )
                        };
                        crate::compat::stage_file(&directory, &name, &bytes)
                            .map_err(|e| format!("plugin.dev.stage {name}: {e}"))?;
                        Ok(Value::Null)
                    }
                    .await;
                    json_result(res)
                }
            }),
        )?,
    )?;

    Ok(NativeServicesGuard { bridge, sys, media })
}
