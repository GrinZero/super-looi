//! App-owned native capabilities, registered in the fixed NSH host.
use nsh_core::prelude::*;
#[cfg(target_os = "android")]
mod android_jni;
mod app_update;
#[cfg(target_os = "ios")]
mod application_lifecycle;
mod audio;
mod ble;
mod calendar_native;
mod camera;
mod compat;
mod credentials;
mod device_camera;
mod device_motion;
pub mod intelligent_ui;
mod lan_room;
#[cfg(any(
    test,
    all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64")
))]
mod linux_shell;
mod local_tts;
mod login_browser;
mod media_web_player;
mod oauth_browser;
mod phone;
mod runtime_host;
mod schedule_native;
mod webrtc;
#[cfg(unix)]
mod workspace_files;
use app_update::AppUpdateHost;
use audio::VoiceAudio;
use ble::LooiBle;
use calendar_native::CalendarHost;
use compat::NodeCompat;
use credentials::CredentialVault;
use login_browser::MiotLoginBrowser;
use schedule_native::ScheduleHost;

/// Returns a monotonic clock timestamp in milliseconds shared across camera and IMU pipelines.
pub(crate) fn host_monotonic_ms() -> f64 {
    #[cfg(any(target_os = "ios", target_os = "android"))]
    {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let rc = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
        if rc == 0 {
            return (ts.tv_sec as f64) * 1000.0 + (ts.tv_nsec as f64) / 1_000_000.0;
        }
    }
    static MONOTONIC_EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    // Offset by 1ms so the very first reading is strictly > 0.0 (0.0 is the unseen sentinel).
    MONOTONIC_EPOCH
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_secs_f64()
        * 1000.0
        + 1.0
}

/// Private Node-compatible sandbox and OS credential vault for Super LOOI.
#[native_module("super-looi/native")]
fn native(registry: &mut Registry) {
    #[cfg(unix)]
    registry.class::<workspace_files::WorkspaceFileHost>();
    registry
        .class::<NodeCompat>()
        .class::<CredentialVault>()
        .class::<VoiceAudio>()
        .class::<LooiBle>()
        .class::<MiotLoginBrowser>()
        .class::<oauth_browser::OAuthBrowser>()
        .class::<camera::XiaomiCameraHost>()
        .class::<device_camera::DeviceCameraHost>()
        .class::<device_motion::DeviceMotionHost>()
        .class::<lan_room::LanRoomHost>()
        .class::<ScheduleHost>()
        .class::<CalendarHost>()
        .class::<AppUpdateHost>()
        .class::<intelligent_ui::IntelligentUiHost>()
        .class::<runtime_host::LooiRuntimeHost>();
}

#[cfg(target_os = "ios")]
#[native_components(ios)]
fn components(components: &nsh_platform_ios::Components) {
    application_lifecycle::install(
        objc2::MainThreadMarker::new().expect("iOS components register on the main thread"),
    );
    intelligent_ui::pressure::install();
    schedule_native::ios::install();
    components.register("looi.CameraVideo", camera::view_ios::factory());
    components.register(
        "looi.DeviceCameraPreview",
        device_camera::view_ios::factory(),
    );
}
