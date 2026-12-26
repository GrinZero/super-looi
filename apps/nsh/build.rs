use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=LOOI_BUNDLED_PLUGIN_SOURCE");
    let bundled_source = match env::var_os("LOOI_BUNDLED_PLUGIN_SOURCE") {
        Some(path) => {
            let path = PathBuf::from(path);
            println!("cargo:rerun-if-changed={}", path.display());
            fs::read_to_string(path).expect("Read bundled development plugins")
        }
        None => String::from(
            "fn bundled_development_catalog() -> Option<&'static str> { None }
             fn bundled_development_file(_: &str) -> Option<&'static [u8]> { None }",
        ),
    };
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("development-plugins.rs"),
        bundled_source,
    )
    .expect("Generate development plugin bindings");

    println!("cargo:rerun-if-env-changed=LOOI_RUNTIME_WORKER_BUNDLE");
    println!("cargo:rerun-if-env-changed=LOOI_RUNTIME_WORKER_PATH");
    println!("cargo:rerun-if-changed=generated/looi-runtime-worker.js");
    println!("cargo:rerun-if-changed=generated/looi-runtime-worker.dev.js");
    let worker_bundle_path = env::var_os("LOOI_RUNTIME_WORKER_BUNDLE")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| {
            let prod = PathBuf::from("generated/looi-runtime-worker.js");
            prod.is_file().then_some(prod)
        });
    let dev_worker_path_rs = match env::var_os("LOOI_RUNTIME_WORKER_PATH") {
        Some(path) if !path.is_empty() => {
            let p = PathBuf::from(path);
            let canonical = fs::canonicalize(&p).unwrap_or(p);
            let escaped = canonical
                .to_string_lossy()
                .replace('\\', "\\\\")
                .replace('"', "\\\"");
            format!(
                "pub(crate) fn bundled_dev_worker_path() -> Option<&'static str> {{ Some(\"{escaped}\") }}\n"
            )
        }
        _ => String::from(
            "pub(crate) fn bundled_dev_worker_path() -> Option<&'static str> { None }\n",
        ),
    };
    let mut worker_rs = match worker_bundle_path {
        Some(path) => {
            let canonical = fs::canonicalize(&path).unwrap_or(path);
            let escaped = canonical
                .to_string_lossy()
                .replace('\\', "\\\\")
                .replace('"', "\\\"");
            format!(
                "pub(crate) fn bundled_runtime_worker_source() -> Option<&'static str> {{ Some(include_str!(\"{escaped}\")) }}\n"
            )
        }
        None => String::from(
            "pub(crate) fn bundled_runtime_worker_source() -> Option<&'static str> { None }\n",
        ),
    };
    worker_rs.push_str(&dev_worker_path_rs);
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("runtime-worker-bundle.rs"),
        worker_rs,
    )
    .expect("Generate runtime worker bundle binding");

    println!("cargo:rerun-if-changed=assets/fastpath/model.slfp");
    let fastpath_model_path = PathBuf::from("assets/fastpath/model.slfp");
    let fastpath_rs = if fastpath_model_path.is_file() {
        let canonical = fs::canonicalize(&fastpath_model_path).unwrap_or(fastpath_model_path);
        let escaped = canonical
            .to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"");
        format!(
            "pub(crate) fn bundled_fastpath_model() -> Option<&'static [u8]> {{ Some(include_bytes!(\"{escaped}\")) }}\n"
        )
    } else {
        String::from("pub(crate) fn bundled_fastpath_model() -> Option<&'static [u8]> { None }\n")
    };
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("fastpath-model-bundle.rs"),
        fastpath_rs,
    )
    .expect("Generate fastpath model bundle binding");

    println!("cargo:rerun-if-env-changed=LOOI_SHERPA_CACHE_DIR");
    let target = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target != "ios" && target != "android" {
        return;
    }
    let cache = PathBuf::from(
        env::var("LOOI_SHERPA_CACHE_DIR").expect("Prepare sherpa-onnx before mobile build"),
    );
    let model = cache.join("model/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20");
    for name in [
        "encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
        "decoder-epoch-13-avg-2-chunk-16-left-64.onnx",
        "joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx",
        "tokens.txt",
    ] {
        let path = model.join(name);
        assert!(path.is_file(), "Missing KWS model: {}", path.display());
        println!("cargo:rerun-if-changed={}", path.display());
    }
    println!("cargo:rustc-env=LOOI_KWS_MODEL_DIR={}", model.display());
    let gate = cache.join("gate");
    let silero_vad = gate.join("silero_vad.onnx");
    let smart_turn = gate.join("smart-turn-v3.2-cpu.onnx");
    assert!(
        silero_vad.is_file(),
        "Missing Silero VAD model: {}",
        silero_vad.display()
    );
    assert!(
        smart_turn.is_file(),
        "Missing Smart-Turn model: {}",
        smart_turn.display()
    );
    println!("cargo:rerun-if-changed={}", silero_vad.display());
    println!("cargo:rerun-if-changed={}", smart_turn.display());
    println!(
        "cargo:rustc-env=LOOI_SILERO_VAD_PATH={}",
        silero_vad.display()
    );
    println!(
        "cargo:rustc-env=LOOI_SMART_TURN_PATH={}",
        smart_turn.display()
    );
    if target == "ios" {
        println!("cargo:rerun-if-changed=native/ios/CameraMedia.m");
        println!("cargo:rerun-if-changed=native/ios/DeviceCamera.m");
        println!("cargo:rerun-if-changed=native/ios/DeviceMotion.m");
        println!("cargo:rerun-if-changed=native/ios/ScheduleNative.m");
        println!("cargo:rerun-if-changed=native/ios/CalendarNative.m");
        println!("cargo:rerun-if-changed=native/ios/SystemTts.m");
        println!("cargo:rerun-if-changed=native/ios/AppUpdateNative.m");
        println!("cargo:rerun-if-changed=native/ios/MediaWebPlayer.m");
        println!("cargo:rerun-if-changed=native/ios/WakeAudioIos.m");
        cc::Build::new()
            .file("native/ios/MediaWebPlayer.m")
            .file("native/ios/CameraMedia.m")
            .file("native/ios/DeviceCamera.m")
            .file("native/ios/DeviceMotion.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_camera_media");
        cc::Build::new()
            .file("native/ios/ScheduleNative.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_schedule_native");
        cc::Build::new()
            .file("native/ios/CalendarNative.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_calendar_native");
        cc::Build::new()
            .file("native/ios/SystemTts.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_system_tts");
        cc::Build::new()
            .file("native/ios/WakeAudioIos.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_wake_audio");
        cc::Build::new()
            .file("native/ios/AppUpdateNative.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_app_update_native");
        println!("cargo:rerun-if-changed=native/ios/WorkspaceShare.m");
        cc::Build::new()
            .file("native/ios/WorkspaceShare.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("looi_workspace_share");
        for framework in [
            "WebKit",
            "UIKit",
            "AVFoundation",
            "VideoToolbox",
            "CoreMedia",
            "CoreVideo",
            "CoreGraphics",
            "CoreMotion",
            "QuartzCore",
            "ImageIO",
            "UserNotifications",
            "EventKit",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        let triple = env::var("TARGET").unwrap_or_default();
        let simulator = env::var("CARGO_CFG_TARGET_ABI").unwrap_or_default() == "sim"
            || triple.contains("-sim")
            || triple == "x86_64-apple-ios";
        if env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default() == "aarch64" {
            let linux = PathBuf::from(
                env::var("LOOI_LINUX_CACHE_DIR").expect("Prepare Linux Shell before mobile build"),
            );
            let ish = linux.join("openminis/deps/ish");
            let build = ish.join(if simulator {
                "build-ios-sim"
            } else {
                "build-ios"
            });
            println!("cargo:rerun-if-env-changed=LOOI_LINUX_CACHE_DIR");
            println!("cargo:rerun-if-changed=native/linux/ish_host.m");
            for library in ["ish", "ish_emu", "fakefs"] {
                println!(
                    "cargo:rerun-if-changed={}",
                    build.join(format!("lib{library}.a")).display()
                );
                println!("cargo:rustc-link-search=native={}", build.display());
                println!("cargo:rustc-link-lib=static={library}");
            }
            cc::Build::new()
                .file("native/linux/ish_host.m")
                .include(&ish)
                .include(&build)
                .define("ISH_INTERNAL", "1")
                .define("GUEST_ARM64", "1")
                .define("ENGINE_ASBESTOS", "1")
                .define("ISH_JIT", "1")
                .define("ISH_JIT_NO_EMIT", "1")
                .flag("-fblocks")
                .flag("-fobjc-arc")
                .compile("looi_ish_host");
        }
        // ONNX's device archive references compiler-rt's stack probe.
        let clang = std::process::Command::new("xcrun")
            .args([
                "--sdk",
                if simulator {
                    "iphonesimulator"
                } else {
                    "iphoneos"
                },
                "clang",
                "--print-resource-dir",
            ])
            .output()
            .expect("Xcode clang resource directory");
        let resources = PathBuf::from(String::from_utf8(clang.stdout).unwrap().trim());
        let runtime = if simulator {
            "clang_rt.iossim"
        } else {
            "clang_rt.ios"
        };
        let output = PathBuf::from(env::var("OUT_DIR").unwrap());
        let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
        let arch = if arch == "aarch64" { "arm64" } else { &arch };
        let status = std::process::Command::new("xcrun")
            .args(["lipo", "-thin", arch])
            .arg(resources.join(format!("lib/darwin/lib{runtime}.a")))
            .arg("-output")
            .arg(output.join(format!("lib{runtime}.a")))
            .status()
            .unwrap();
        assert!(status.success(), "Cannot thin Clang builtins");
        println!("cargo:rustc-link-search=native={}", output.display());
        println!("cargo:rustc-link-lib=static={runtime}");
        let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
        let derived = cache.join("ios/derived").join(if simulator {
            format!("{}-sim", if arch == "x86_64" { "x86_64" } else { "arm64" })
        } else {
            "arm64-device-thin".to_string()
        });
        println!("cargo:rustc-link-search=native={}", derived.display());
        println!("cargo:rustc-link-lib=static=sherpa-onnx");
        println!("cargo:rustc-link-lib=static=onnxruntime");
        println!("cargo:rustc-link-lib=c++");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=Accelerate");
        println!("cargo:rustc-link-lib=framework=CoreML");
    } else {
        let abi = match env::var("CARGO_CFG_TARGET_ARCH")
            .unwrap_or_default()
            .as_str()
        {
            "aarch64" => "arm64-v8a",
            "arm" => "armeabi-v7a",
            "x86_64" => "x86_64",
            _ => panic!("Unsupported Android architecture"),
        };
        println!(
            "cargo:rustc-link-search=native={}",
            cache.join("android/jniLibs").join(abi).display()
        );
        println!("cargo:rustc-link-lib=dylib=sherpa-onnx-c-api");
        println!("cargo:rustc-link-lib=dylib=onnxruntime");
    }
}
