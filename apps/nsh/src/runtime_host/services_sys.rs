//! System, credential, BLE, scheduling, calendar, update, and LAN room native services
//! directly attached to Runtime VM #2.

use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use crate::{
    app_update::AppUpdateHost, ble::LooiBle, calendar_native::CalendarHost,
    credentials::CredentialVault, lan_room::LanRoomHost, schedule_native::ScheduleHost,
};

pub(crate) struct SysServices {
    pub(crate) vault: Arc<CredentialVault>,
    pub(crate) ble: Arc<Mutex<LooiBle>>,
    pub(crate) schedule: Arc<ScheduleHost>,
    pub(crate) calendar: Arc<CalendarHost>,
    pub(crate) update: Arc<AppUpdateHost>,
    pub(crate) lan_room: Arc<LanRoomHost>,
}

impl SysServices {
    pub(crate) fn new(data_dir: &Path, platform_os: &str) -> Result<Self, String> {
        let vault = Arc::new(CredentialVault::from_data_dir(data_dir, platform_os)?);
        let ble = Arc::new(Mutex::new(LooiBle::new()));
        let schedule = Arc::new(ScheduleHost::from_os_name(platform_os));
        let calendar = Arc::new(CalendarHost::new());
        let update = Arc::new(AppUpdateHost::from_data_dir(Some(data_dir)));
        let lan_room = Arc::new(LanRoomHost::new());
        Ok(Self {
            vault,
            ble,
            schedule,
            calendar,
            update,
            lan_room,
        })
    }

    pub(crate) fn close(&self) {
        if let Ok(mut ble) = self.ble.lock() {
            ble.disconnect();
        }
        self.calendar.set_observing_direct(false);
        self.lan_room.stop_all();
    }

    pub(crate) fn call_sync(
        &self,
        service: &str,
        method: &str,
        args: &Value,
    ) -> Result<Value, String> {
        match service {
            "vault" => self.call_vault_sync(method, args),
            "ble" => self.call_ble_sync(method, args),
            "schedule" => self.call_schedule_sync(method, args),
            "calendar" => self.call_calendar_sync(method, args),
            "update" => self.call_update_sync(method, args),
            "lan_room" => self.call_lan_room_sync(method, args),
            _ => Err(format!("ERR_UNKNOWN_SERVICE: {service}")),
        }
    }

    pub(crate) async fn call_async(
        self: Arc<Self>,
        service: String,
        method: String,
        args: Value,
    ) -> Result<Value, String> {
        match service.as_str() {
            "schedule" => match method.as_str() {
                "requestPermission" => Ok(json!(self.schedule.request_permission_direct().await?)),
                _ => Err(format!("ERR_UNKNOWN_METHOD: schedule.{method}")),
            },
            "calendar" => match method.as_str() {
                "requestPermission" => Ok(json!(self.calendar.request_permission_direct().await?)),
                "openSettings" => Ok(json!(self.calendar.open_settings_direct().await?)),
                "listCalendars" => Ok(json!(self.calendar.list_calendars_direct().await?)),
                "listEvents" => {
                    let q = str_arg(&args, "queryJson")?;
                    Ok(json!(self.calendar.list_events_direct(q).await?))
                }
                "createEvent" => {
                    let input = str_arg(&args, "inputJson")?;
                    Ok(json!(self.calendar.create_event_direct(input).await?))
                }
                "updateEvent" => {
                    let id = str_arg(&args, "eventId")?;
                    let patch = str_arg(&args, "patchJson")?;
                    Ok(json!(self.calendar.update_event_direct(id, patch).await?))
                }
                "deleteEvent" => {
                    let id = str_arg(&args, "eventId")?;
                    let cal_id = args["calendarId"].as_str().unwrap_or("").to_owned();
                    self.calendar.delete_event_direct(id, cal_id).await?;
                    Ok(Value::Null)
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: calendar.{method}")),
            },
            "update" => match method.as_str() {
                "openInstallPermissionSettings" => Ok(json!(
                    self.update
                        .open_install_permission_settings_direct()
                        .await?
                )),
                "installApk" => {
                    let path = str_arg(&args, "virtualPath")?;
                    Ok(json!(self.update.install_apk_direct(path).await?))
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: update.{method}")),
            },
            "lan_room" => match method.as_str() {
                "openRoom" => {
                    let id = args["requestedId"].as_str().unwrap_or("").to_owned();
                    let port = args["preferredPort"].as_u64().map(|p| p as u32);
                    let info = self.lan_room.open_room_direct(id, port).await?;
                    serde_json::to_value(info).map_err(|e| e.to_string())
                }
                "openLoopbackRoom" => {
                    let id = args["requestedId"].as_str().unwrap_or("").to_owned();
                    let info = self.lan_room.open_loopback_room_direct(id).await?;
                    serde_json::to_value(info).map_err(|e| e.to_string())
                }
                "nextRequest" => {
                    let room_id = str_arg(&args, "roomId")?;
                    let req = self.lan_room.next_request_direct(room_id).await?;
                    serde_json::to_value(req).map_err(|e| e.to_string())
                }
                _ => Err(format!("ERR_UNKNOWN_METHOD: lan_room.{method}")),
            },
            _ => Err(format!("ERR_UNKNOWN_ASYNC_SERVICE: {service}.{method}")),
        }
    }

    fn call_vault_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "backend" => Ok(json!(self.vault.backend())),
            "get" => Ok(json!(self.vault.get(str_arg(args, "key")?)?)),
            "set" => {
                self.vault
                    .set(str_arg(args, "key")?, str_arg(args, "value")?)?;
                Ok(Value::Null)
            }
            "remove" => {
                self.vault.remove(str_arg(args, "key")?)?;
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: vault.{method}")),
        }
    }

    fn call_ble_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        let mut ble = self
            .ble
            .lock()
            .map_err(|_| "BLE lock poisoned".to_owned())?;
        match method {
            "permission" => Ok(json!(ble.permission())),
            "requestPermission" => Ok(json!(ble.request_permission())),
            "startScan" => {
                ble.start_scan()?;
                Ok(Value::Null)
            }
            "stopScan" => {
                ble.stop_scan();
                Ok(Value::Null)
            }
            "scannedDevices" => {
                serde_json::to_value(ble.scanned_devices()).map_err(|e| e.to_string())
            }
            "connect" => {
                ble.connect(str_arg(args, "deviceId")?)?;
                Ok(Value::Null)
            }
            "disconnect" => {
                ble.disconnect();
                Ok(Value::Null)
            }
            "subscribe" => {
                ble.subscribe(str_arg(args, "characteristic")?)?;
                Ok(Value::Null)
            }
            "write" => {
                ble.write(
                    str_arg(args, "characteristic")?,
                    str_arg(args, "hexPayload")?,
                    args["withResponse"].as_bool().unwrap_or(false),
                )?;
                Ok(Value::Null)
            }
            "read" => {
                ble.read(str_arg(args, "characteristic")?)?;
                Ok(Value::Null)
            }
            "drainEvents" => serde_json::to_value(ble.drain_events()).map_err(|e| e.to_string()),
            "status" => serde_json::to_value(ble.status()).map_err(|e| e.to_string()),
            _ => Err(format!("ERR_UNKNOWN_METHOD: ble.{method}")),
        }
    }

    fn call_schedule_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "permissionStatus" => Ok(json!(self.schedule.permission_status())),
            "exactAlarmStatus" => {
                serde_json::to_value(self.schedule.exact_alarm_status()).map_err(|e| e.to_string())
            }
            "openExactAlarmSettings" => Ok(json!(self.schedule.open_exact_alarm_settings()?)),
            "syncUpcomingAlarms" => {
                let res = self
                    .schedule
                    .sync_upcoming_alarms(str_arg(args, "alarmsJson")?)?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            "cancelAlarm" => Ok(json!(self.schedule.cancel_alarm(str_arg(args, "ruleId")?)?)),
            "syncQuietHours" => {
                self.schedule
                    .sync_quiet_hours(str_arg(args, "quietSnapshotJson")?)?;
                Ok(Value::Null)
            }
            "postNotification" => Ok(json!(
                self.schedule
                    .post_notification(str_arg(args, "payloadJson")?)?
            )),
            "setAndroidKeepAlive" => {
                let active = args["active"].as_bool().unwrap_or(false);
                let has_running = args["hasRunningCheck"].as_bool().unwrap_or(false);
                let next_ms = args["nextTriggerAtMs"].as_f64();
                let res = self
                    .schedule
                    .set_android_keep_alive(active, has_running, next_ms)?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            "beginIosBackgroundGrace" => Ok(json!(
                self.schedule
                    .begin_ios_background_grace(str_arg(args, "label")?)?
            )),
            "endIosBackgroundGrace" => {
                self.schedule
                    .end_ios_background_grace(str_arg(args, "handle")?);
                Ok(Value::Null)
            }
            "drainEvents" => {
                serde_json::to_value(self.schedule.drain_events()).map_err(|e| e.to_string())
            }
            "setForeground" => {
                self.schedule
                    .set_foreground(args["active"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: schedule.{method}")),
        }
    }

    fn call_calendar_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "permissionStatus" => Ok(json!(self.calendar.permission_status())),
            "setObserving" => {
                let enabled = args["enabled"].as_bool().unwrap_or(false);
                self.calendar.set_observing_direct(enabled);
                Ok(Value::Null)
            }
            "takeChangeCount" => Ok(json!(self.calendar.take_change_count_direct())),
            _ => Err(format!("ERR_UNKNOWN_METHOD: calendar.{method}")),
        }
    }

    fn call_update_sync(&self, method: &str, _args: &Value) -> Result<Value, String> {
        match method {
            "appInfo" => Ok(json!(self.update.app_info())),
            "canRequestPackageInstalls" => Ok(json!(self.update.can_request_package_installs())),
            _ => Err(format!("ERR_UNKNOWN_METHOD: update.{method}")),
        }
    }

    fn call_lan_room_sync(&self, method: &str, args: &Value) -> Result<Value, String> {
        match method {
            "respondRequest" => {
                self.lan_room.respond_request(
                    str_arg(args, "roomId")?,
                    str_arg(args, "requestId")?,
                    args["status"].as_i64().unwrap_or(200) as i32,
                    args["contentType"]
                        .as_str()
                        .unwrap_or("text/plain")
                        .to_owned(),
                    args["cacheControl"]
                        .as_str()
                        .unwrap_or("no-store")
                        .to_owned(),
                    args["body"].as_str().unwrap_or("").to_owned(),
                );
                Ok(Value::Null)
            }
            "notifyRevision" => {
                self.lan_room.notify_revision(
                    str_arg(args, "roomId")?,
                    args["revision"].as_f64().unwrap_or(0.0),
                );
                Ok(Value::Null)
            }
            "refreshAddresses" => {
                let info = self.lan_room.refresh_addresses(str_arg(args, "roomId")?)?;
                serde_json::to_value(info).map_err(|e| e.to_string())
            }
            "closeRoom" => {
                self.lan_room.close_room(str_arg(args, "roomId")?);
                Ok(Value::Null)
            }
            "setForeground" => {
                self.lan_room
                    .set_foreground(args["active"].as_bool().unwrap_or(false));
                Ok(Value::Null)
            }
            "stopAll" => {
                self.lan_room.stop_all();
                Ok(Value::Null)
            }
            _ => Err(format!("ERR_UNKNOWN_METHOD: lan_room.{method}")),
        }
    }
}

pub(crate) fn str_arg(args: &Value, key: &str) -> Result<String, String> {
    args[key]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("ERR_MISSING_ARG: {key}"))
}
