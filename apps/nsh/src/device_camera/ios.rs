//! iOS AVCaptureSession native FFI bindings for `DeviceCameraHost`.
use super::{
    CroppedPortraitBytes, DetectedCameraNativeFace, EncodedFrame, FacesOnlyFrame, H264EncodedFrame,
    H264ErrorCallback, H264FrameCallback, NativeSessionStatus, format_backend_error,
};
use std::{
    ffi::{CStr, c_char, c_void},
    sync::Mutex,
};

type LCH264FrameCallback = unsafe extern "C" fn(*mut c_void, *const u8, usize, i64, i32);

struct H264CallbackBox {
    on_frame: H264FrameCallback,
}

unsafe extern "C" fn ios_h264_frame_trampoline(
    ctx: *mut c_void,
    annex_b: *const u8,
    length: usize,
    pts_us: i64,
    is_keyframe: i32,
) {
    if ctx.is_null() || annex_b.is_null() || length == 0 {
        return;
    }
    let holder = unsafe { &*(ctx as *const H264CallbackBox) };
    let data = unsafe { std::slice::from_raw_parts(annex_b, length).to_vec() };
    (holder.on_frame)(H264EncodedFrame {
        annex_b: data,
        pts_us,
        is_keyframe: is_keyframe != 0,
    });
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct LCDetectedFace {
    track_id: i32,
    offset_x: f32,
    offset_y: f32,
    width: f32,
    height: f32,
    confidence: f32,
}

unsafe extern "C" {
    fn looi_device_camera_permission() -> i32;
    fn looi_device_camera_request_permission() -> i32;
    fn looi_device_camera_create(
        facing: i32,
        max_dimension: i32,
        max_fps: i32,
        error_out: *mut *mut c_char,
    ) -> *mut c_void;
    fn looi_device_camera_reconfigure(handle: *mut c_void, max_dimension: i32, max_fps: i32);
    fn looi_device_camera_start_h264(
        handle: *mut c_void,
        max_dimension: i32,
        max_fps: i32,
        bitrate_kbps: i32,
        cb: LCH264FrameCallback,
        ctx: *mut c_void,
        err_out: *mut *mut c_char,
    ) -> i32;
    fn looi_device_camera_request_h264_keyframe(handle: *mut c_void);
    fn looi_device_camera_stop_h264(handle: *mut c_void);
    fn looi_device_camera_close(handle: *mut c_void);
    fn looi_device_camera_release(handle: *mut c_void);
    fn looi_device_camera_status(
        handle: *mut c_void,
        frames: *mut u64,
        width: *mut i32,
        height: *mut i32,
        captured_at_ms: *mut i64,
        error: *mut i32,
        displayed: *mut i32,
        failure_out: *mut *mut c_char,
    );
    fn looi_device_camera_jpeg(
        handle: *mut c_void,
        max_dimension: i32,
        length: *mut usize,
        width: *mut i32,
        height: *mut i32,
        captured_at_ms: *mut i64,
        seq: *mut u64,
    ) -> *mut u8;
    fn looi_device_camera_faces(
        handle: *mut c_void,
        out_faces: *mut LCDetectedFace,
        max_faces: i32,
    ) -> i32;
    fn looi_device_camera_query_hfov(facing: i32) -> f64;
    fn looi_device_camera_frame_meta(
        handle: *mut c_void,
        captured_monotonic_ms: *mut f64,
        faces_monotonic_ms: *mut f64,
        hfov_deg: *mut f64,
    );
    fn looi_device_camera_faces_snapshot(
        handle: *mut c_void,
        out_faces: *mut LCDetectedFace,
        max_faces: i32,
        width: *mut i32,
        height: *mut i32,
        captured_at_ms: *mut i64,
        captured_monotonic_ms: *mut f64,
        faces_monotonic_ms: *mut f64,
        hfov_deg: *mut f64,
        seq: *mut u64,
    ) -> i32;
    fn looi_device_camera_crop_jpeg(
        handle: *mut c_void,
        nx: f32,
        ny: f32,
        nw: f32,
        nh: f32,
        max_dimension: i32,
        jpeg_quality: i32,
        length: *mut usize,
        out_w: *mut i32,
        out_h: *mut i32,
        captured_monotonic_ms: *mut f64,
    ) -> *mut u8;
    fn looi_device_camera_bytes_free(bytes: *mut c_void);
    pub fn looi_device_camera_view_create() -> *mut c_void;
    pub fn looi_device_camera_view_bind(view: *mut c_void, session: *mut c_void);
    pub fn looi_device_camera_view_present_sample(
        view: *mut c_void,
        facing: i32,
        seq: u64,
        offset_x: f32,
        offset_y: f32,
        face_w: f32,
        face_h: f32,
    );
    pub fn looi_device_camera_view_release(view: *mut c_void);
}

fn map_permission(code: i32) -> &'static str {
    match code {
        1 => "granted",
        2 => "denied",
        3 => "unavailable",
        _ => "undetermined",
    }
}

unsafe fn take_c_string(ptr: *mut c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
    unsafe { looi_device_camera_bytes_free(ptr.cast()) };
    Some(text)
}

pub fn query_hfov(facing: &str) -> f64 {
    let facing_code = if facing == "back" { 1 } else { 0 };
    let val = unsafe { looi_device_camera_query_hfov(facing_code) };
    if val.is_finite() && val > 0.0 {
        val
    } else {
        0.0
    }
}

pub fn permission() -> String {
    map_permission(unsafe { looi_device_camera_permission() }).into()
}

pub fn request_permission_blocking() -> String {
    map_permission(unsafe { looi_device_camera_request_permission() }).into()
}

pub struct PlatformSession {
    pub handle: *mut c_void,
    h264_ctx: Mutex<Option<*mut H264CallbackBox>>,
}

// ObjC serializes session operations on dedicated dispatch queues and guards shared buffers via NSLock.
unsafe impl Send for PlatformSession {}
unsafe impl Sync for PlatformSession {}

impl PlatformSession {
    pub fn open(_id: &str, facing: &str, max_dimension: i32, max_fps: i32) -> Result<Self, String> {
        let facing_code = if facing == "back" { 1 } else { 0 };
        let mut error_ptr: *mut c_char = std::ptr::null_mut();
        let handle = unsafe {
            looi_device_camera_create(facing_code, max_dimension, max_fps, &mut error_ptr)
        };
        if handle.is_null() {
            let reason = unsafe { take_c_string(error_ptr) }
                .unwrap_or_else(|| "ERR_DEVICE_CAMERA_OPEN_FAILED".into());
            return Err(format_backend_error(
                "native.ios.open",
                "ERR_DEVICE_CAMERA_OPEN_FAILED",
                &reason,
            ));
        }
        Ok(Self {
            handle,
            h264_ctx: Mutex::new(None),
        })
    }

    pub fn reconfigure(&self, max_dimension: i32, max_fps: i32) -> Result<(), String> {
        unsafe {
            looi_device_camera_reconfigure(self.handle, max_dimension, max_fps);
        }
        Ok(())
    }

    pub fn start_h264(
        &self,
        max_dimension: i32,
        max_fps: i32,
        bitrate_kbps: i32,
        on_frame: H264FrameCallback,
        _on_error: H264ErrorCallback,
    ) -> Result<(), String> {
        self.stop_h264();
        let ptr = Box::into_raw(Box::new(H264CallbackBox { on_frame }));
        let mut err_ptr: *mut c_char = std::ptr::null_mut();
        let ok = unsafe {
            looi_device_camera_start_h264(
                self.handle,
                max_dimension,
                max_fps,
                bitrate_kbps,
                ios_h264_frame_trampoline,
                ptr.cast(),
                &mut err_ptr,
            )
        };
        if ok == 0 {
            unsafe {
                drop(Box::from_raw(ptr));
            }
            let reason =
                unsafe { take_c_string(err_ptr) }.unwrap_or_else(|| "ERR_H264_START_FAILED".into());
            return Err(format_backend_error(
                "native.ios.h264",
                "ERR_H264_START_FAILED",
                &reason,
            ));
        }
        *self.h264_ctx.lock().unwrap_or_else(|e| e.into_inner()) = Some(ptr);
        Ok(())
    }

    pub fn request_h264_keyframe(&self) {
        unsafe {
            looi_device_camera_request_h264_keyframe(self.handle);
        }
    }

    pub fn stop_h264(&self) {
        unsafe {
            looi_device_camera_stop_h264(self.handle);
        }
        let prev = self
            .h264_ctx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(ptr) = prev {
            unsafe {
                drop(Box::from_raw(ptr));
            }
        }
    }

    pub fn status(&self) -> NativeSessionStatus {
        let mut frames = 0u64;
        let mut width = 0i32;
        let mut height = 0i32;
        let mut captured_at_ms = 0i64;
        let mut error = 0i32;
        let mut displayed = -1i32;
        let mut failure_ptr: *mut c_char = std::ptr::null_mut();
        unsafe {
            looi_device_camera_status(
                self.handle,
                &mut frames,
                &mut width,
                &mut height,
                &mut captured_at_ms,
                &mut error,
                &mut displayed,
                &mut failure_ptr,
            );
        }
        let failure = unsafe { take_c_string(failure_ptr) };
        NativeSessionStatus {
            frames,
            width,
            height,
            captured_at_ms,
            error,
            displayed: (displayed >= 0).then_some(displayed != 0),
            failure,
        }
    }

    pub fn jpeg(&self, max_dimension: i32) -> Result<EncodedFrame, String> {
        let mut length = 0usize;
        let mut width = 0i32;
        let mut height = 0i32;
        let mut captured_at_ms = 0i64;
        let mut seq = 0u64;
        let bytes = unsafe {
            looi_device_camera_jpeg(
                self.handle,
                max_dimension,
                &mut length,
                &mut width,
                &mut height,
                &mut captured_at_ms,
                &mut seq,
            )
        };
        if bytes.is_null() {
            return Err("[stage=native.ios.jpeg code=ERR_DEVICE_CAMERA_FRAME_UNAVAILABLE] Latest pixel buffer is not ready".into());
        }
        let data = unsafe { std::slice::from_raw_parts(bytes, length).to_vec() };
        unsafe {
            looi_device_camera_bytes_free(bytes.cast());
        }
        let mut captured_monotonic_ms = 0.0f64;
        let mut faces_monotonic_ms = 0.0f64;
        let mut hfov_deg = 0.0f64;
        unsafe {
            looi_device_camera_frame_meta(
                self.handle,
                &mut captured_monotonic_ms,
                &mut faces_monotonic_ms,
                &mut hfov_deg,
            );
        }
        let mut raw_faces = [LCDetectedFace::default(); 8];
        let face_count = unsafe {
            looi_device_camera_faces(self.handle, raw_faces.as_mut_ptr(), raw_faces.len() as i32)
        }
        .clamp(0, raw_faces.len() as i32) as usize;
        let faces = raw_faces[..face_count]
            .iter()
            .map(|face| DetectedCameraNativeFace {
                track_id: face.track_id.max(0) as u32,
                offset_x: (face.offset_x as f64).clamp(-1.0, 1.0),
                offset_y: (face.offset_y as f64).clamp(-1.0, 1.0),
                width: (face.width as f64).clamp(0.0, 1.0),
                height: (face.height as f64).clamp(0.0, 1.0),
                confidence: (face.confidence as f64).clamp(0.0, 1.0),
            })
            .collect();
        Ok(EncodedFrame {
            jpeg: data,
            width: width.max(0) as u32,
            height: height.max(0) as u32,
            captured_at_ms,
            captured_monotonic_ms: if captured_monotonic_ms.is_finite()
                && captured_monotonic_ms > 0.0
            {
                captured_monotonic_ms
            } else {
                0.0
            },
            faces_monotonic_ms: if faces_monotonic_ms.is_finite() && faces_monotonic_ms > 0.0 {
                faces_monotonic_ms
            } else {
                0.0
            },
            hfov_deg: if hfov_deg.is_finite() && hfov_deg > 0.0 {
                hfov_deg
            } else {
                0.0
            },
            seq,
            faces,
        })
    }

    pub fn faces_only(&self) -> Result<FacesOnlyFrame, String> {
        let mut raw_faces = [LCDetectedFace::default(); 8];
        let mut width = 0i32;
        let mut height = 0i32;
        let mut captured_at_ms = 0i64;
        let mut captured_monotonic_ms = 0.0f64;
        let mut faces_monotonic_ms = 0.0f64;
        let mut hfov_deg = 0.0f64;
        let mut seq = 0u64;
        let count = unsafe {
            looi_device_camera_faces_snapshot(
                self.handle,
                raw_faces.as_mut_ptr(),
                raw_faces.len() as i32,
                &mut width,
                &mut height,
                &mut captured_at_ms,
                &mut captured_monotonic_ms,
                &mut faces_monotonic_ms,
                &mut hfov_deg,
                &mut seq,
            )
        };
        if seq == 0 {
            return Err("[stage=native.ios.faces code=ERR_DEVICE_CAMERA_FRAME_UNAVAILABLE] Latest camera faces snapshot is not ready".into());
        }
        let valid_count = count.clamp(0, raw_faces.len() as i32) as usize;
        let faces = raw_faces[..valid_count]
            .iter()
            .map(|face| DetectedCameraNativeFace {
                track_id: face.track_id.max(0) as u32,
                offset_x: (face.offset_x as f64).clamp(-1.0, 1.0),
                offset_y: (face.offset_y as f64).clamp(-1.0, 1.0),
                width: (face.width as f64).clamp(0.0, 1.0),
                height: (face.height as f64).clamp(0.0, 1.0),
                confidence: (face.confidence as f64).clamp(0.0, 1.0),
            })
            .collect();
        Ok(FacesOnlyFrame {
            width: width.max(0) as u32,
            height: height.max(0) as u32,
            captured_at_ms,
            captured_monotonic_ms: if captured_monotonic_ms.is_finite()
                && captured_monotonic_ms > 0.0
            {
                captured_monotonic_ms
            } else {
                0.0
            },
            faces_monotonic_ms: if faces_monotonic_ms.is_finite() && faces_monotonic_ms > 0.0 {
                faces_monotonic_ms
            } else {
                0.0
            },
            hfov_deg: if hfov_deg.is_finite() && hfov_deg > 0.0 {
                hfov_deg
            } else {
                0.0
            },
            seq,
            faces,
        })
    }

    pub fn crop_jpeg(
        &self,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        max_dimension: i32,
        jpeg_quality: i32,
    ) -> Result<CroppedPortraitBytes, String> {
        let mut length = 0usize;
        let mut out_w = 0i32;
        let mut out_h = 0i32;
        let mut captured_monotonic_ms = 0.0f64;
        let bytes = unsafe {
            looi_device_camera_crop_jpeg(
                self.handle,
                x as f32,
                y as f32,
                width as f32,
                height as f32,
                max_dimension,
                jpeg_quality,
                &mut length,
                &mut out_w,
                &mut out_h,
                &mut captured_monotonic_ms,
            )
        };
        if bytes.is_null() {
            return Err("[stage=native.ios.crop code=ERR_DEVICE_CAMERA_CROP_FAILED] Latest pixel buffer unavailable for portrait crop".into());
        }
        let data = unsafe { std::slice::from_raw_parts(bytes, length).to_vec() };
        unsafe {
            looi_device_camera_bytes_free(bytes.cast());
        }
        Ok(CroppedPortraitBytes {
            jpeg: data,
            width: out_w.max(0) as u32,
            height: out_h.max(0) as u32,
            captured_monotonic_ms: if captured_monotonic_ms.is_finite()
                && captured_monotonic_ms > 0.0
            {
                captured_monotonic_ms
            } else {
                0.0
            },
        })
    }

    pub fn close(&self) {
        self.stop_h264();
        unsafe {
            looi_device_camera_close(self.handle);
        }
    }
}

impl Drop for PlatformSession {
    fn drop(&mut self) {
        self.stop_h264();
        unsafe {
            looi_device_camera_release(self.handle);
        }
    }
}
