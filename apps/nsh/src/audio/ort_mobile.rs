//! Direct ONNX Runtime C API v28 bindings for mobile neural audio gating (`SileroVad` + `OrtSmartTurn`).

#[cfg(any(target_os = "ios", target_os = "android"))]
use std::{
    ffi::{CStr, c_char, c_void},
    ptr,
    sync::OnceLock,
};

#[cfg(any(target_os = "ios", target_os = "android"))]
const ORT_API_VERSION: u32 = 28;

#[cfg(any(target_os = "ios", target_os = "android"))]
#[repr(C)]
struct OrtApiBase {
    get_api: unsafe extern "C" fn(u32) -> *const *const c_void,
    _v: unsafe extern "C" fn() -> *const c_char,
}

#[cfg(any(target_os = "ios", target_os = "android"))]
unsafe extern "C" {
    fn OrtGetApiBase() -> *const OrtApiBase;
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) struct OrtCtx {
    pub api: *const *const c_void,
    pub env: *mut c_void,
    pub mem: *mut c_void,
}

#[cfg(any(target_os = "ios", target_os = "android"))]
unsafe impl Send for OrtCtx {}
#[cfg(any(target_os = "ios", target_os = "android"))]
unsafe impl Sync for OrtCtx {}

#[cfg(any(target_os = "ios", target_os = "android"))]
static ORT: OnceLock<Result<OrtCtx, String>> = OnceLock::new();

#[cfg(any(target_os = "ios", target_os = "android"))]
#[inline]
pub(crate) unsafe fn api_fn<F>(api: *const *const c_void, idx: usize) -> F {
    unsafe { std::mem::transmute_copy(&*api.add(idx)) }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) unsafe fn check(api: *const *const c_void, st: *mut c_void) -> Result<(), String> {
    if st.is_null() {
        return Ok(());
    }
    unsafe {
        let msg_fn: unsafe extern "C" fn(*const c_void) -> *const c_char = api_fn(api, 2);
        let rel_fn: unsafe extern "C" fn(*mut c_void) = api_fn(api, 93);
        let msg = CStr::from_ptr(msg_fn(st)).to_string_lossy().into_owned();
        rel_fn(st);
        Err(msg)
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn ort() -> Result<&'static OrtCtx, String> {
    ORT.get_or_init(|| unsafe {
        let base = OrtGetApiBase();
        if base.is_null() {
            return Err("OrtGetApiBase returned null".into());
        }
        let api = ((*base).get_api)(ORT_API_VERSION);
        if api.is_null() {
            return Err("OrtApi v28 unavailable".into());
        }
        let create_env: unsafe extern "C" fn(i32, *const c_char, *mut *mut c_void) -> *mut c_void =
            api_fn(api, 3);
        let mut env = ptr::null_mut();
        check(api, create_env(2, c"super-looi-gate".as_ptr(), &mut env))?;
        let create_mem: unsafe extern "C" fn(i32, i32, *mut *mut c_void) -> *mut c_void =
            api_fn(api, 69);
        let mut mem = ptr::null_mut();
        if let Err(e) = check(api, create_mem(1, 0, &mut mem)) {
            let rel_env: unsafe extern "C" fn(*mut c_void) = api_fn(api, 92);
            rel_env(env);
            return Err(e);
        }
        Ok(OrtCtx { api, env, mem })
    })
    .as_ref()
    .map_err(Clone::clone)
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn session_from_bytes_with_threads(
    bytes: &[u8],
    intra_threads: i32,
) -> Result<*mut c_void, String> {
    let ctx = ort()?;
    unsafe {
        let create_o: unsafe extern "C" fn(*mut *mut c_void) -> *mut c_void = api_fn(ctx.api, 10);
        let rel_o: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 100);
        let mut opts = ptr::null_mut();
        check(ctx.api, create_o(&mut opts))?;
        let set_opt: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void = api_fn(ctx.api, 23);
        let set_intra: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void = api_fn(ctx.api, 24);
        let set_inter: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void = api_fn(ctx.api, 25);
        let _ = check(ctx.api, set_opt(opts, 99));
        let _ = check(ctx.api, set_intra(opts, intra_threads.max(1)));
        let _ = check(ctx.api, set_inter(opts, 1));
        let create_s: unsafe extern "C" fn(
            *const c_void,
            *const c_void,
            usize,
            *const c_void,
            *mut *mut c_void,
        ) -> *mut c_void = api_fn(ctx.api, 8);
        let mut sess = ptr::null_mut();
        let res = check(
            ctx.api,
            create_s(ctx.env, bytes.as_ptr().cast(), bytes.len(), opts, &mut sess),
        );
        rel_o(opts);
        res?;
        Ok(sess)
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn session_from_bytes(bytes: &[u8]) -> Result<*mut c_void, String> {
    session_from_bytes_with_threads(bytes, 1)
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) unsafe fn tensor<T>(
    ctx: &OrtCtx,
    data: &mut [T],
    shape: &[i64],
    ty: i32,
) -> Result<*mut c_void, String> {
    unsafe {
        let create_t: unsafe extern "C" fn(
            *const c_void,
            *mut c_void,
            usize,
            *const i64,
            usize,
            i32,
            *mut *mut c_void,
        ) -> *mut c_void = api_fn(ctx.api, 49);
        let mut val = ptr::null_mut();
        check(
            ctx.api,
            create_t(
                ctx.mem,
                data.as_mut_ptr().cast(),
                std::mem::size_of_val(data),
                shape.as_ptr(),
                shape.len(),
                ty,
                &mut val,
            ),
        )?;
        Ok(val)
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) unsafe fn release_value(ctx: &OrtCtx, val: *mut c_void) {
    if !val.is_null() {
        unsafe {
            let rel: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 96);
            rel(val);
        }
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) unsafe fn release_session(ctx: &OrtCtx, sess: *mut c_void) {
    if !sess.is_null() {
        unsafe {
            let rel: unsafe extern "C" fn(*mut c_void) = api_fn(ctx.api, 95);
            rel(sess);
        }
    }
}

#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) unsafe fn run_session(
    ctx: &OrtCtx,
    session: *mut c_void,
    in_names: &[*const c_char],
    ins: &[*mut c_void],
    out_names: &[*const c_char],
    outs: &mut [*mut c_void],
) -> Result<(), String> {
    unsafe {
        let run: unsafe extern "C" fn(
            *mut c_void,
            *const c_void,
            *const *const c_char,
            *const *mut c_void,
            usize,
            *const *const c_char,
            usize,
            *mut *mut c_void,
        ) -> *mut c_void = api_fn(ctx.api, 9);
        check(
            ctx.api,
            run(
                session,
                ptr::null(),
                in_names.as_ptr(),
                ins.as_ptr(),
                ins.len(),
                out_names.as_ptr(),
                outs.len(),
                outs.as_mut_ptr(),
            ),
        )
    }
}
