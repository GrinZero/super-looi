//! Process-level OS memory and thermal pressure hooks for Intelligent UI VM3 reclamation.
//! Never exposed to sandboxed JS; only native OS notifications/JNI may trigger revocation.

use super::supervisor;

/// Revokes any active Intelligent UI sandbox immediately on severe OS memory or thermal pressure.
#[cfg_attr(
    not(any(target_os = "ios", target_os = "android", test)),
    allow(dead_code)
)]
pub(crate) fn on_system_pressure(reason: &'static str) {
    supervisor().revoke_all(reason);
}

#[cfg(target_os = "ios")]
pub fn install() {
    use block2::RcBlock;
    use objc2::{msg_send, rc::Retained, runtime::AnyObject};
    use objc2_foundation::NSString;
    use std::{cell::RefCell, ptr, sync::Once};

    #[link(name = "UIKit", kind = "framework")]
    unsafe extern "C" {
        static UIApplicationDidReceiveMemoryWarningNotification: *const NSString;
    }
    #[link(name = "Foundation", kind = "framework")]
    unsafe extern "C" {
        static NSProcessInfoThermalStateDidChangeNotification: *const NSString;
    }

    thread_local! {
        static PRESSURE_OBSERVERS: RefCell<Vec<Retained<AnyObject>>> =
            const { RefCell::new(Vec::new()) };
    }

    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| unsafe {
        let center: Retained<AnyObject> =
            msg_send![objc2::class!(NSNotificationCenter), defaultCenter];

        let mem_block = RcBlock::new(move |_note: *mut AnyObject| {
            on_system_pressure("low_memory");
        });
        let mem_obs: Retained<AnyObject> = msg_send![&center,
            addObserverForName: UIApplicationDidReceiveMemoryWarningNotification,
            object: ptr::null::<AnyObject>(),
            queue: ptr::null::<AnyObject>(),
            usingBlock: &*mem_block
        ];

        let thermal_block = RcBlock::new(move |_note: *mut AnyObject| {
            let info: Retained<AnyObject> = msg_send![objc2::class!(NSProcessInfo), processInfo];
            // NSProcessInfoThermalStateCritical == 3
            let state: isize = msg_send![&info, thermalState];
            if state >= 3 {
                on_system_pressure("thermal_critical");
            }
        });
        let thermal_obs: Retained<AnyObject> = msg_send![&center,
            addObserverForName: NSProcessInfoThermalStateDidChangeNotification,
            object: ptr::null::<AnyObject>(),
            queue: ptr::null::<AnyObject>(),
            usingBlock: &*thermal_block
        ];

        PRESSURE_OBSERVERS.with(|list| {
            let mut list = list.borrow_mut();
            list.push(mem_obs);
            list.push(thermal_obs);
        });
    });
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_SuperLooiHost_onIntelligentUiMemoryPressure(
    _env: jni::JNIEnv<'_>,
    _cls: jni::objects::JClass<'_>,
    level: jni::sys::jint,
) {
    // ComponentCallbacks2: -1 sentinel for onLowMemory, 15 RUNNING_CRITICAL, 60 MODERATE, 80 COMPLETE.
    if level == -1 || level >= 15 {
        on_system_pressure("low_memory");
    }
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_superlooi_nsh_SuperLooiHost_onIntelligentUiThermalState(
    _env: jni::JNIEnv<'_>,
    _cls: jni::objects::JClass<'_>,
    status: jni::sys::jint,
) {
    // PowerManager.THERMAL_STATUS_CRITICAL == 4 (EMERGENCY == 5, SHUTDOWN == 6).
    if status >= 4 {
        on_system_pressure("thermal_critical");
    }
}

#[cfg(test)]
pub(crate) fn simulate_os_pressure(reason: &'static str) {
    on_system_pressure(reason);
}
