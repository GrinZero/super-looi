package com.superlooi.nsh;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import java.io.IOException;
import java.util.HashSet;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Native owner of the consent dialog, scoped grants, live token and stop notification. */
public final class PhoneBridge extends BroadcastReceiver {
    private static final String CHANNEL = "phone-control";
    private static final long GRANT_DURATION = 30L * 86400000;
    private static final int NOTIFICATION = 9040;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static Run current;
    private static final PhoneBridge SCREEN = new PhoneBridge();

    private static Context app() { return SuperLooiHost.appContext(); }
    private static SharedPreferences prefs() { return app().getSharedPreferences(CHANNEL, Context.MODE_PRIVATE); }
    private static NotificationManager notifications() { return app().getSystemService(NotificationManager.class); }
    private static boolean enabled() { return prefs().getBoolean("enabled", false); }
    private static boolean locked() {
        return !app().getSystemService(PowerManager.class).isInteractive()
                || app().getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    private static boolean canStop() {
        NotificationManager nm = notifications();
        if (!nm.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < 26) return false;
        NotificationChannel channel = nm.getNotificationChannel(CHANNEL);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    private static JSONObject status() throws JSONException {
        boolean ready = enabled() && PhoneAccessibility.service != null && canStop();
        boolean virtual = ready && (current != null && current.display != null
                ? current.display.valid(app()) : PhoneDisplay.available());
        String reason = !enabled() ? "请在 LOOI 设置中开启手机操控"
                : PhoneAccessibility.service == null ? "请开启 LOOI 无障碍服务"
                : !canStop() ? "请允许任务停止通知"
                : !virtual ? "后台副屏需要 Android 15 及手机上的 ADB 显示服务" : null;
        return new JSONObject().put("capability", new JSONObject().put("enabled", enabled())
                .put("foreground", ready).put("virtual", virtual).put("reason", reason)
                .put("actions", ready ? new JSONArray().put("observe").put("tap").put("setText") : new JSONArray()));
    }

    private static synchronized void settings() {
        Activity owner = SuperLooiHost.foregroundActivity();
        if (owner == null) return;
        if (current != null && current.stopped == null) {
            current.showPreview(owner);
            return;
        }
        String summary = enabled() ? "已开启" : "默认关闭";
        summary += PhoneAccessibility.service == null ? " · 待开启无障碍" : " · 无障碍已连接";
        summary += canStop() ? "" : " · 请允许通知";
        summary += PhoneDisplay.available() ? " · 副屏就绪" : " · 副屏需要 Android 15 和 ADB 显示服务";
        boolean needsNotifications = enabled() && PhoneAccessibility.service != null && !canStop();
        new AlertDialog.Builder(owner).setTitle("手机操控").setMessage(summary)
                .setPositiveButton(enabled() ? "关闭并撤销授权" : "开启", (dialog, which) -> {
                    synchronized (PhoneBridge.class) {
                        if (enabled()) {
                            interrupt("已撤权");
                            prefs().edit().clear().commit();
                        } else {
                            prefs().edit().putBoolean("enabled", true).apply();
                            if (PhoneAccessibility.service == null) owner.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                            else if (!canStop()) ScheduleBridge.requestPermission();
                        }
                    }
                })
                .setNeutralButton(needsNotifications ? "允许停止通知" : "无障碍设置", (d, w) -> {
                    if (!needsNotifications) owner.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                    else if (Build.VERSION.SDK_INT >= 33 && owner.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                            != PackageManager.PERMISSION_GRANTED) ScheduleBridge.requestPermission();
                    else owner.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, owner.getPackageName()));
                })
                .setNegativeButton("完成", null).show();
    }

    static synchronized void interrupt(String reason) {
        if (current != null) current.stop(reason);
    }

    @Override public void onReceive(Context context, Intent intent) {
        synchronized (PhoneBridge.class) {
            if (current == null) return;
            if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) {
                interrupt("手机已锁屏");
            } else if (current.token.equals(intent.getStringExtra("token"))) {
                interrupt(intent.getAction());
            }
        }
    }

    public static synchronized String dispatch(String json) {
        String op = "dispatch";
        try {
            JSONObject input = new JSONObject(json);
            op = input.getString("op");
            return handle(op, input).toString();
        } catch (Exception error) {
            try {
                String code = error instanceof SecurityException ? "needs_user" : error.getClass().getSimpleName();
                return fail(op, code, error.getMessage() == null ? code : error.getMessage()).toString();
            } catch (JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }
    }

    private static JSONObject fail(String stage, String code, String reason) throws JSONException {
        return new JSONObject().put("error", new JSONObject().put("stage", "phone." + stage)
                .put("code", code).put("reason", reason));
    }

    private static JSONObject handle(String op, JSONObject input) throws Exception {
        if ("status".equals(op)) return status();
        if ("settings".equals(op)) {
            MAIN.post(PhoneBridge::settings);
            return new JSONObject();
        }
        if ("revoke".equals(op)) {
            String key = input.getString("grant");
            prefs().edit().remove(key).commit();
            if (current != null && current.grant.equals(key)) interrupt("计划已撤销");
            return new JSONObject();
        }
        String token = input.getString("token");
        if ("stop".equals(op)) {
            if (current != null && token.equals(current.token)) {
                current.stop("已停止");
                current = null;
            }
            return new JSONObject();
        }
        if (!enabled()) return fail(op, "disabled", "请先开启手机操控");
        if ("authorize".equals(op)) {
            if (current != null) return fail(op, "busy", "已有任务在执行");
            Run run = new Run(input);
            app().registerReceiver(SCREEN, new IntentFilter(Intent.ACTION_SCREEN_OFF));
            current = run;
            MAIN.postDelayed(() -> {
                synchronized (PhoneBridge.class) {
                    if (current == run) {
                        interrupt("执行超时");
                        current = null;
                    }
                }
            }, 90000);
        }
        Run run = current;
        if (run == null || !token.equals(run.token)) return fail(op, "cancelled", "执行令牌失效");
        if (run.stopped != null) return fail(op, "cancelled", run.stopped);
        if ("handoff".equals(op)) {
            run.approved = false;
            run.release();
            run.notifyUser(input.getString("reason"));
            return new JSONObject();
        }
        if ("check".equals(op) && !run.approved) return new JSONObject();
        if (locked()) return fail(op, "locked", "请先解锁手机");
        if (PhoneAccessibility.service == null || !canStop()) return fail(op, "missing_service", "请开启无障碍服务和停止通知");
        if ("authorize".equals(op)) return run.authorize(input.optBoolean("occurrence"));
        if ("approval".equals(op)) return new JSONObject().put("pending", !run.approved);
        if (!run.approved || System.currentTimeMillis() >= run.expires) return fail(op, "expired", "授权已过期");
        if ("open".equals(op)) return run.open();
        if (run.virtual && (run.display == null || !run.display.valid(app()))) return fail(op, "display_lost", "副屏已断开");
        if ("check".equals(op)) return new JSONObject();
        PhoneAccessibility.Snapshot screen = PhoneAccessibility.service.read(run.displayId(), run.appId);
        if ("observe".equals(op)) {
            run.latest = screen;
            if (screen == null) return new JSONObject().put("pending", true);
            return new JSONObject().put("snapshot", new JSONObject(screen.data.toString()).put("snapshotId", screen.id));
        }
        if ("act".equals(op)) return run.act(screen, input.getJSONObject("action"));
        return fail(op, "unsupported", "不支持此操作");
    }

    private static final class Run {
        final String token, source, grant, title, appId;
        final JSONObject request;
        final boolean virtual;
        final int minutes;
        final HashSet<String> actions = new HashSet<>();
        boolean approved;
        long expires;
        String stopped;
        PhoneDisplay.Lease display;
        PhoneAccessibility.Snapshot latest;
        AlertDialog dialog;

        Run(JSONObject input) throws JSONException {
            token = input.getString("token");
            grant = input.getString("grant");
            source = input.getString("source");
            title = input.getString("title");
            request = input.getJSONObject("request");
            virtual = request.getString("display").equals("virtual");
            minutes = request.getJSONObject("goal").optInt("minutes", 0);
            appId = request.optString("app", findApp(minutes > 0));
        }

        static String findApp(boolean clock) {
            String[] candidates = clock
                    ? new String[]{"com.google.android.deskclock", "com.android.deskclock", "com.sec.android.app.clockpackage", "com.coloros.alarmclock"}
                    : new String[]{"com.miui.weather2", "com.huawei.android.totemweather", "com.coloros.weather2", "com.vivo.weather", "com.google.android.apps.weather"};
            for (String name : candidates) if (app().getPackageManager().getLaunchIntentForPackage(name) != null) return name;
            return "";
        }

        String scope() throws JSONException {
            return new JSONArray().put(source).put(request.getString("taskId")).put(appId).put(virtual)
                    .put(title).put(minutes).toString();
        }

        JSONObject authorize(boolean occurrence) throws Exception {
            JSONObject schedule = request.optJSONObject("schedule");
            if (schedule != null && schedule.optLong("once") >= System.currentTimeMillis() + GRANT_DURATION) {
                return fail("authorize", "outside_grant", "授权有效期为 30 天，请选择 30 天内的执行时间");
            }
            if (appId.isEmpty()) return fail("authorize", "needs_user", "未找到目标应用，请指定应用包名");
            if (virtual && !PhoneDisplay.available()) return fail("authorize", "display_lost", "请连接 Android 15 后台副屏服务");
            String saved = prefs().getString(grant, null);
            if (saved != null) {
                JSONObject auth = new JSONObject(saved);
                expires = auth.getLong("expires");
                int left = auth.getInt("left");
                if (!auth.getString("scope").equals(scope()) || left <= 0 || System.currentTimeMillis() >= expires) {
                    return fail("authorize", "expired", "计划授权已失效");
                }
                if (!prefs().edit().putString(grant, auth.put("left", left - 1).toString()).commit()) {
                    return fail("authorize", "storage", "无法保存授权次数");
                }
                approved = true;
                return new JSONObject().put("remaining", left - 1).put("expires", expires);
            }
            if (occurrence) return fail("authorize", "expired", "计划授权已撤销");
            Activity owner = SuperLooiHost.foregroundActivity();
            if (owner == null) return fail("authorize", "needs_user", "请回到 LOOI 授权");
            PackageManager pm = app().getPackageManager();
            String label = pm.getApplicationLabel(pm.getApplicationInfo(appId, 0)).toString();
            String frequency = schedule == null ? "本次" : schedule.has("daily") ? "每天 " + schedule.getString("daily")
                    : new java.util.Date(schedule.getLong("once")).toString();
            String target = source.startsWith("orca:") ? "配对的 Orca · " + source.substring(5) : "当前对话模型 · " + source;
            String message = frequency + " · " + label + " (" + appId + ") · " + (virtual ? "独立副屏" : "切至前台")
                    + "\n" + (minutes > 0 ? "打开、读屏、填写数字" : "打开并只读天气")
                    + "\n仅发送核对结果至" + target;
            MAIN.post(() -> {
                synchronized (PhoneBridge.class) {
                    if (current != this || stopped != null || owner.isFinishing() || owner.isDestroyed()) return;
                    AlertDialog.Builder builder = new AlertDialog.Builder(owner).setTitle(title).setMessage(message)
                            .setNegativeButton("拒绝", (d, w) -> deny()).setOnCancelListener(d -> deny())
                            .setPositiveButton(schedule == null ? "允许本次" : "允许 1 次 · 30 天", (d, w) -> approve(1));
                    if (schedule != null && schedule.has("daily")) {
                        builder.setNeutralButton("允许 30 天 · 最多 30 次", (d, w) -> approve(30));
                    }
                    dialog = builder.show();
                }
            });
            return new JSONObject().put("pending", true);
        }

        void deny() {
            synchronized (PhoneBridge.class) {
                if (current == this) stop("已拒绝");
            }
        }

        void approve(int count) {
            synchronized (PhoneBridge.class) {
                if (current != this || stopped != null || locked()) return;
                expires = System.currentTimeMillis() + (request.has("schedule") ? GRANT_DURATION : 90000);
                try {
                    if (request.has("schedule")) {
                        String auth = new JSONObject().put("scope", scope()).put("expires", expires).put("left", count).toString();
                        if (!prefs().edit().putString(grant, auth).commit()) {
                            stop("保存授权失败");
                            return;
                        }
                    }
                    approved = true;
                } catch (JSONException e) {
                    stop("授权信息无效");
                }
            }
        }

        int displayId() { return display == null ? 0 : display.id; }

        JSONObject open() throws Exception {
            Intent launch = app().getPackageManager().getLaunchIntentForPackage(appId);
            if (launch == null) return fail("open", "needs_user", "无法打开指定应用");
            notifyUser(title);
            ActivityOptions options = ActivityOptions.makeBasic();
            if (virtual) {
                try {
                    display = new PhoneDisplay.Lease();
                } catch (IOException e) {
                    return fail("open", "display_lost", "副屏创建失败 · " + e.getMessage());
                }
                if (!display.valid(app())) return fail("open", "display_lost", "副屏焦点未隔离");
                options.setLaunchDisplayId(display.id);
                launch.addFlags(Intent.FLAG_ACTIVITY_MULTIPLE_TASK | Intent.FLAG_ACTIVITY_NEW_DOCUMENT);
            }
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (virtual && !app().getSystemService(android.app.ActivityManager.class)
                    .isActivityStartAllowedOnDisplay(app(), display.id, launch)) {
                return fail("open", "display_lost", "系统拒绝在副屏启动目标应用");
            }
            app().startActivity(launch, options.toBundle());
            return new JSONObject();
        }

        JSONObject act(PhoneAccessibility.Snapshot screen, JSONObject action) throws JSONException {
            PhoneAccessibility.Snapshot previous = latest;
            latest = null;
            if (minutes <= 0) throw new SecurityException("此任务仅读屏");
            if (!actions.add(action.getString("actionId"))) return fail("act", "duplicate_action", "重复动作");
            if (screen == null || previous == null || !previous.id.equals(action.getString("snapshotId"))
                    || previous.window != screen.window || !previous.data.toString().equals(screen.data.toString())) {
                return fail("act", "stale_snapshot", "目标窗口或控件已变化");
            }
            try {
                screen.perform(action, minutes);
            } catch (IllegalStateException e) {
                return fail("act", "outcome_unknown", e.getMessage());
            }
            return new JSONObject();
        }

        PendingIntent control(String label) {
            Intent intent = new Intent(app(), PhoneBridge.class).setAction(label).putExtra("token", token);
            return PendingIntent.getBroadcast(app(), token.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        }

        void notifyUser(String message) {
            NotificationManager nm = notifications();
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "手机操控", NotificationManager.IMPORTANCE_DEFAULT));
            Notification.Builder builder = new Notification.Builder(app(), CHANNEL)
                    .setSmallIcon(android.R.drawable.ic_menu_view).setContentTitle("LOOI 手机操控")
                    .setContentText(message).setOngoing(true).setOnlyAlertOnce(true);
            for (String label : new String[]{"暂停", "接管", "停止"}) {
                builder.addAction(new Notification.Action.Builder(null, label, control(label)).build());
            }
            nm.notify(NOTIFICATION, builder.build());
        }

        void showPreview(Activity owner) {
            AlertDialog preview = new AlertDialog.Builder(owner).setTitle("只读预览 · " + title)
                    .setMessage("正在读取目标窗口…")
                    .setNegativeButton("停止", (d, w) -> {
                        synchronized (PhoneBridge.class) {
                            if (current == this) stop("已停止");
                        }
                    }).setPositiveButton("返回", null).show();
            preview.getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
            MAIN.post(new Runnable() {
                @Override public void run() {
                    synchronized (PhoneBridge.class) {
                        if (!preview.isShowing()) return;
                        if (current != Run.this || stopped != null || locked()) {
                            preview.dismiss();
                            return;
                        }
                        if (latest != null) {
                            StringBuilder labels = new StringBuilder(appId).append(" · Display ").append(displayId());
                            for (int i = 0; i < latest.nodes.length(); i++) {
                                JSONObject node = latest.nodes.optJSONObject(i);
                                String label = node.optString("text");
                                if (!label.isEmpty() && !node.optBoolean("editable")) labels.append('\n').append(label);
                            }
                            preview.setMessage(labels);
                        }
                        MAIN.postDelayed(this, 250);
                    }
                }
            });
        }

        void release() {
            latest = null;
            if (display != null) {
                try { display.close(); } catch (IOException ignored) {}
                display = null;
            }
        }

        void stop(String reason) {
            if (stopped != null) return;
            stopped = reason;
            approved = false;
            if (dialog != null) MAIN.post(dialog::dismiss);
            release();
            notifications().cancel(NOTIFICATION);
            app().unregisterReceiver(SCREEN);
        }
    }
}
