impl Audio {
    fn observe_interruptions(&mut self) -> Result<(), String> {
        unsafe {
            let center: Retained<AnyObject> =
                msg_send![class(c"NSNotificationCenter")?, defaultCenter];
            for name in [
                UIApplicationWillResignActiveNotification,
                UIApplicationDidEnterBackgroundNotification,
                AVAudioSessionInterruptionNotification,
                AVAudioSessionRouteChangeNotification,
                AVAudioEngineConfigurationChangeNotification,
            ] {
                let name = name
                    .as_ref()
                    .ok_or("Native audio notification unavailable")?;
                let shared = self.shared.clone();
                let notification_name = name.to_string();
                let interrupted = self.interrupted.clone();
                let engine = self.engine.clone();
                let player = self.player.clone();
                let session = self.session.clone();
                let is_route_change = notification_name == "AVAudioSessionRouteChangeNotification";
                let block = RcBlock::new(move |notification: *mut AnyObject| {
                    let mut detail_suffix = String::new();
                    if is_route_change && !notification.is_null() {
                        let user_info: *mut AnyObject = msg_send![notification, userInfo];
                        if !user_info.is_null() {
                            let key = NSString::from_str("AVAudioSessionRouteChangeReasonKey");
                            let reason_obj: *mut AnyObject =
                                msg_send![user_info, objectForKey: &*key];
                            if !reason_obj.is_null() {
                                let reason: usize = msg_send![reason_obj, unsignedIntegerValue];
                                // Ignore benign intra-app/system route notifications that do not
                                // indicate hardware disconnect or another app taking audio focus:
                                // 3 = CategoryChange, 4 = Override, 6 = WakeFromSleep,
                                // 8 = RouteConfigurationChange (e.g. stereo DoA <-> VPIO data source change).
                                // (Apple's AVAudioSessionRouteChangeReason skips 5; 7 is NoSuitableRouteForCategory.)
                                if matches!(reason, 3 | 4 | 6 | 8) {
                                    return;
                                }
                                detail_suffix = format!(" (reason={reason})");
                            }
                        }
                    }
                    // A one-way latch rejects resumption even when the route or
                    // application becomes active again. This is native-only:
                    // suspended JavaScript cannot keep the microphone running.
                    if interrupted.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    if let Ok(mut state) = shared.lock() {
                        state.error =
                            format!("iOS audio interrupted: {notification_name}{detail_suffix}");
                        state.capture.clear();
                        state.partial.clear();
                        state.clear_playback();
                    }
                    let _: () = msg_send![&engine, stop];
                    let _: () = msg_send![&player, stop];
                    let mut error: *mut AnyObject = ptr::null_mut();
                    let _: bool = msg_send![&session, setActive: false, withOptions: 1usize, error: &mut error];
                });
                // nil queue delivers synchronously on the native notification
                // posting thread. No JavaScript or NSH callbacks are involved.
                let observer: Retained<AnyObject> = msg_send![&center, addObserverForName: name, object: ptr::null::<AnyObject>(), queue: ptr::null::<AnyObject>(), usingBlock: &*block];
                self.observers.push(observer);
            }
        }
        Ok(())
    }
}

impl Drop for Audio {
    fn drop(&mut self) {
        self.interrupted.store(true, Ordering::Release);
        if let Ok(mut guard) = self.flusher_guard.lock() {
            *guard = None;
        }
        unsafe {
            if let Ok(center_class) = class(c"NSNotificationCenter") {
                let center: Retained<AnyObject> = msg_send![center_class, defaultCenter];
                for observer in self.observers.drain(..) {
                    let _: () = msg_send![&center, removeObserver: &*observer];
                }
            }
            let _: () = msg_send![&self.player, stop];
            let _: () = msg_send![&self.engine, stop];
            if let Some(mixer) = &self.mixer_tap {
                let _: () = msg_send![mixer,removeTapOnBus:0usize];
            }
            if self.tap_installed {
                if let Some(input) = &self.input {
                    let _: () = msg_send![input, removeTapOnBus: 0usize];
                }
            }
            let category = self.before_category.to_string();
            let mode = self.before_mode.to_string();
            let options = self.before_options;
            // Recording is already stopped. Only the blocking system-session
            // deactivation and restore remain; no Objective-C object crosses threads.
            let restoring = std::thread::spawn(move || {
                objc2::rc::autoreleasepool(|_| {
                    if let Ok(session) = session() {
                        let category = NSString::from_str(&category);
                        let mode = NSString::from_str(&mode);
                        let mut error: *mut AnyObject = ptr::null_mut();
                        let _: bool = msg_send![&session, setActive: false, withOptions: 1usize, error: &mut error];
                        let _: bool = msg_send![&session, setCategory: &*category, mode: &*mode, options: options, error: &mut error];
                    }
                });
            });
            *SESSION_RESTORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(restoring);
        }
    }
}
