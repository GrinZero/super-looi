use nsh_core::prelude::*;

/// Presents a browser for interactive sign-in on mobile.
#[class]
pub struct OAuthBrowser {
    #[cfg(target_os = "ios")]
    id: u64,
}

#[class]
impl OAuthBrowser {
    /// Create a browser handle without presenting any UI.
    pub fn new() -> Self {
        Self {
            #[cfg(target_os = "ios")]
            id: ios::next_id(),
        }
    }

    /// Present an HTTPS sign-in page in a browser tab.
    pub fn open(&self, url: String) -> Result<(), String> {
        #[cfg(target_os = "ios")]
        return ios::open(self.id, &url);
        #[cfg(target_os = "android")]
        return open_android(&url);
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        {
            let _ = url;
            Err("OAuth browser is unavailable on this platform".into())
        }
    }

    /// Dismiss the Safari interface presented by this handle.
    pub fn close(&self) {
        #[cfg(target_os = "ios")]
        ios::close(self.id);
    }
}

impl Drop for OAuthBrowser {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(target_os = "android")]
fn open_android(url: &str) -> Result<(), String> {
    use crate::android_jni::{self, CachedClass};
    use jni::objects::{JClass, JValue};

    static HOST: CachedClass = CachedClass::new("com.superlooi.nsh.SuperLooiHost");
    let vm = android_jni::java_vm()?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    env.with_local_frame(16, |env| {
        let class: &JClass<'_> = HOST.get(env)?.as_obj().into();
        let uri = env.new_string(url)?;
        env.call_static_method(
            class,
            "openOAuthBrowser",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&uri)],
        )?;
        Ok(())
    })
    .map_err(|e: jni::errors::Error| {
        let detail = android_jni::extract_java_exception(&mut env, "ERR_OPEN_BROWSER")
            .unwrap_or_else(|| e.to_string());
        let _ = env.exception_clear();
        format!("[oauth.browser.open · {e}] {detail}")
    })
}

#[cfg(target_os = "ios")]
mod ios {
    use dispatch2::DispatchQueue;
    use objc2::{
        MainThreadMarker, msg_send,
        rc::{Allocated, Retained},
        runtime::{AnyClass, AnyObject},
    };
    use objc2_foundation::{NSString, NSURL};
    use std::{
        cell::RefCell,
        ptr,
        sync::atomic::{AtomicU64, Ordering},
    };

    #[link(name = "SafariServices", kind = "framework")]
    unsafe extern "C" {}

    thread_local! {
        static BROWSER: RefCell<Option<(u64, Retained<AnyObject>)>> = const { RefCell::new(None) };
    }

    pub(super) fn next_id() -> u64 {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    }

    pub(super) fn open(id: u64, raw_url: &str) -> Result<(), String> {
        let show = || {
            let url = NSURL::URLWithString(&NSString::from_str(raw_url))
                .filter(|url| {
                    url.scheme()
                        .is_some_and(|scheme| scheme.to_string() == "https")
                })
                .ok_or("Safari authentication requires an HTTPS URL")?;
            let safari = AnyClass::get(c"SFSafariViewController").ok_or("Safari is unavailable")?;
            let application =
                AnyClass::get(c"UIApplication").ok_or("UIApplication is unavailable")?;
            unsafe {
                let app: Retained<AnyObject> = msg_send![application, sharedApplication];
                let window: Option<Retained<AnyObject>> = msg_send![&app, keyWindow];
                let window = window.ok_or("No active application window")?;
                let mut presenter: Retained<AnyObject> = msg_send![&window, rootViewController];
                // Dismiss any existing OAuth Safari controller first so automatic retry re-presentation
                // is never dropped by UIKit while a previous sheet is still presented or dismissing.
                if let Some((_, previous)) = BROWSER.with(|slot| slot.borrow_mut().take()) {
                    let presenting: Option<Retained<AnyObject>> =
                        msg_send![&previous, presentingViewController];
                    if presenting.is_some() {
                        let _: () = msg_send![&previous, dismissViewControllerAnimated: false, completion: ptr::null::<AnyObject>()];
                    }
                }
                while let Some(next) = msg_send![&presenter, presentedViewController] {
                    let is_safari: bool = msg_send![&next, isKindOfClass: safari];
                    let is_dismissing: bool = msg_send![&next, isBeingDismissed];
                    if is_safari || is_dismissing {
                        let _: () = msg_send![&presenter, dismissViewControllerAnimated: false, completion: ptr::null::<AnyObject>()];
                        break;
                    }
                    presenter = next;
                }
                let controller: Allocated<AnyObject> = msg_send![safari, alloc];
                let controller: Retained<AnyObject> = msg_send![controller, initWithURL: &*url];
                let _: () = msg_send![&controller, setModalPresentationStyle: 0isize];
                let _: () = msg_send![&presenter, presentViewController: &*controller, animated: true, completion: ptr::null::<AnyObject>()];
                BROWSER.with(|slot| *slot.borrow_mut() = Some((id, controller)));
            }
            Ok(())
        };
        if MainThreadMarker::new().is_some() {
            show()
        } else {
            let mut result = Ok(());
            DispatchQueue::main().exec_sync(|| result = show());
            result
        }
    }

    pub(super) fn close(id: u64) {
        DispatchQueue::main().exec_async(move || {
            let browser = BROWSER.with(|slot| slot.borrow_mut().take_if(|(owner, _)| *owner == id));
            if let Some((_, controller)) = browser {
                unsafe {
                    let presenting: Option<Retained<AnyObject>> = msg_send![&controller, presentingViewController];
                    if presenting.is_some() {
                        let _: () = msg_send![&controller, dismissViewControllerAnimated: true, completion: ptr::null::<AnyObject>()];
                    }
                }
            }
        });
    }
}
