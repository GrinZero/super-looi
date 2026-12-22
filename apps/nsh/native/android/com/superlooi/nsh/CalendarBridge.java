package com.superlooi.nsh;

import android.Manifest;
import android.app.Activity;
import android.app.Fragment;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.CalendarContract;
import android.provider.Settings;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** App-owned Android bridge for CalendarContract read/write and runtime permission flow. */
public final class CalendarBridge {
    private static final String PREFS_NAME = "com.superlooi.nsh.calendar";
    private static final String PREF_PERMISSION_ASKED = "permission_asked";
    private static final int PERMISSION_REQUEST_CODE = 7404;

    private static final long SELF_WRITE_IGNORE_MS = 1200L;

    private static volatile boolean permissionPending;
    private static volatile boolean permissionCancelled;
    private static volatile boolean observingDesired;
    private static volatile ContentObserver registeredObserver;
    private static volatile long lastSelfWriteElapsedMs;
    private static final AtomicLong changeCount = new AtomicLong(0L);
    private static final Object observerLock = new Object();

    private CalendarBridge() {}

    public static boolean isPermissionRequestPending() {
        return permissionPending;
    }

    private static void markSelfWrite() {
        lastSelfWriteElapsedMs = SystemClock.elapsedRealtime();
    }

    private static void registerObserverIfPossible() {
        synchronized (observerLock) {
            if (!observingDesired || registeredObserver != null) return;
            Context app = SuperLooiHost.appContext();
            if (app == null) return;
            if (Build.VERSION.SDK_INT >= 23 && !hasRead(app)) return;
            try {
                ContentResolver resolver = app.getContentResolver();
                ContentObserver observer = new ContentObserver(new Handler(Looper.getMainLooper())) {
                    @Override public void onChange(boolean selfChange) {
                        onChange(selfChange, null);
                    }

                    @Override public void onChange(boolean selfChange, Uri uri) {
                        if (!observingDesired || selfChange) return;
                        long last = lastSelfWriteElapsedMs;
                        if (last > 0L && SystemClock.elapsedRealtime() - last < SELF_WRITE_IGNORE_MS) {
                            return;
                        }
                        changeCount.incrementAndGet();
                    }
                };
                resolver.registerContentObserver(CalendarContract.Events.CONTENT_URI, true, observer);
                registeredObserver = observer;
            } catch (RuntimeException ignored) {
                registeredObserver = null;
            }
        }
    }

    private static void unregisterObserver() {
        synchronized (observerLock) {
            ContentObserver observer = registeredObserver;
            registeredObserver = null;
            if (observer == null) return;
            Context app = SuperLooiHost.appContext();
            if (app == null) return;
            try {
                app.getContentResolver().unregisterContentObserver(observer);
            } catch (RuntimeException ignored) {
            }
        }
    }

    public static void setObserving(boolean enabled) {
        synchronized (observerLock) {
            observingDesired = enabled;
            if (!enabled) {
                unregisterObserver();
                changeCount.set(0L);
                return;
            }
        }
        registerObserverIfPossible();
    }

    public static long takeChangeCount() {
        return changeCount.getAndSet(0L);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static boolean hasRead(Context app) {
        return app.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    private static boolean hasWrite(Context app) {
        return app.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    public static String permission() {
        Context app = SuperLooiHost.appContext();
        if (app == null) return "unavailable";
        if (Build.VERSION.SDK_INT < 23) return "granted";
        boolean r = hasRead(app);
        boolean w = hasWrite(app);
        if (r && w) return "granted";
        if (permissionPending) return "undetermined";
        if (w && !r) return "write_only";
        if (r && !w) return "read_only";
        if (permissionCancelled) return "denied";
        return prefs(app).getBoolean(PREF_PERMISSION_ASKED, false) ? "denied" : "undetermined";
    }

    public static String requestPermission() {
        Context app = SuperLooiHost.appContext();
        if (app == null) return "unavailable";
        String state = permission();
        if ("granted".equals(state) || "unavailable".equals(state) || Build.VERSION.SDK_INT < 23) {
            return state;
        }
        final Activity owner = SuperLooiHost.foregroundActivity();
        if (owner == null) return "unavailable";
        if (!permissionPending) {
            permissionCancelled = false;
            permissionPending = true;
            new Handler(Looper.getMainLooper()).post(() -> {
                if (SuperLooiHost.foregroundActivity() != owner || owner.isFinishing()) {
                    permissionPending = false;
                    return;
                }
                try {
                    owner.getFragmentManager()
                            .beginTransaction()
                            .add(new CalendarPermissionFragment(), "looi-calendar-permission")
                            .commit();
                } catch (RuntimeException error) {
                    permissionPending = false;
                }
            });
        }
        return "undetermined";
    }

    public static boolean openSettings() {
        Context app = SuperLooiHost.appContext();
        if (app == null) return false;
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.fromParts("package", app.getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            app.startActivity(intent);
            return true;
        } catch (RuntimeException error) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    public static final class CalendarPermissionFragment extends Fragment {
        private boolean requested;

        @Override public void onResume() {
            super.onResume();
            if (!requested && Build.VERSION.SDK_INT >= 23) {
                requested = true;
                requestPermissions(
                        new String[]{Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR},
                        PERMISSION_REQUEST_CODE);
            }
        }

        @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
            if (code == PERMISSION_REQUEST_CODE) {
                Context app = SuperLooiHost.appContext();
                permissionCancelled = results.length == 0;
                if (!permissionCancelled && app != null) {
                    prefs(app).edit().putBoolean(PREF_PERMISSION_ASKED, true).apply();
                    if (hasRead(app)) {
                        registerObserverIfPossible();
                    }
                }
                permissionPending = false;
                if (getFragmentManager() != null) {
                    getFragmentManager().beginTransaction().remove(this).commitAllowingStateLoss();
                }
            }
        }
    }

    private static ContentResolver requireReadResolver() {
        Context app = SuperLooiHost.appContext();
        if (app == null) throw new IllegalStateException("ERR_SYSTEM_CALENDAR_UNAVAILABLE: Application unavailable");
        if (Build.VERSION.SDK_INT >= 23 && !hasRead(app)) {
            throw new IllegalStateException("ERR_SYSTEM_CALENDAR_PERMISSION_DENIED: READ_CALENDAR permission denied");
        }
        return app.getContentResolver();
    }

    private static ContentResolver requireWriteResolver() {
        Context app = SuperLooiHost.appContext();
        if (app == null) throw new IllegalStateException("ERR_SYSTEM_CALENDAR_UNAVAILABLE: Application unavailable");
        if (Build.VERSION.SDK_INT >= 23 && !hasWrite(app)) {
            throw new IllegalStateException("ERR_SYSTEM_CALENDAR_PERMISSION_DENIED: WRITE_CALENDAR permission denied");
        }
        return app.getContentResolver();
    }

    private static String colorHex(int color) {
        return String.format("#%06X", (0xFFFFFF & color));
    }

    public static String listCalendarsJson() {
        ContentResolver resolver = requireReadResolver();
        String[] projection = new String[]{
            CalendarContract.Calendars._ID,
            CalendarContract.Calendars.CALENDAR_DISPLAY_NAME,
            CalendarContract.Calendars.ACCOUNT_NAME,
            CalendarContract.Calendars.ACCOUNT_TYPE,
            CalendarContract.Calendars.CALENDAR_COLOR,
            CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
            CalendarContract.Calendars.IS_PRIMARY
        };
        JSONArray out = new JSONArray();
        try (Cursor cursor = resolver.query(
                CalendarContract.Calendars.CONTENT_URI,
                projection,
                CalendarContract.Calendars.VISIBLE + " = 1",
                null,
                CalendarContract.Calendars.IS_PRIMARY + " DESC")) {
            if (cursor == null) return "[]";
            Context app = SuperLooiHost.appContext();
            boolean canWriteHost = app != null && (Build.VERSION.SDK_INT < 23 || hasWrite(app));
            while (cursor.moveToNext()) {
                JSONObject item = new JSONObject();
                item.put("id", String.valueOf(cursor.getLong(0)));
                String title = cursor.getString(1);
                item.put("title", title != null && !title.isEmpty() ? title : "Calendar");
                if (!cursor.isNull(2)) item.put("accountName", cursor.getString(2));
                if (!cursor.isNull(3)) item.put("accountType", cursor.getString(3));
                if (!cursor.isNull(4)) item.put("color", colorHex(cursor.getInt(4)));
                int access = cursor.getInt(5);
                item.put("readOnly", !canWriteHost || access < CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR);
                if (!cursor.isNull(6) && cursor.getInt(6) != 0) item.put("isPrimary", true);
                out.put(item);
            }
        } catch (JSONException err) {
            throw new IllegalStateException("ERR_ANDROID_CALENDAR_JSON: " + err.getMessage(), err);
        }
        return out.toString();
    }

    private static long allDayLocalToUtcMidnight(long localMs, boolean isExclusiveEnd, long floorUtcMs) {
        Calendar local = Calendar.getInstance(TimeZone.getDefault());
        local.setTimeInMillis(localMs);
        int year = local.get(Calendar.YEAR);
        int month = local.get(Calendar.MONTH);
        int day = local.get(Calendar.DAY_OF_MONTH);
        int extraDay = (isExclusiveEnd && (local.get(Calendar.HOUR_OF_DAY) > 0 || local.get(Calendar.MINUTE) > 0 || local.get(Calendar.SECOND) > 0)) ? 1 : 0;
        Calendar utc = Calendar.getInstance(TimeZone.getTimeZone("UTC"));
        utc.clear();
        utc.set(year, month, day + extraDay, 0, 0, 0);
        return Math.max(floorUtcMs, utc.getTimeInMillis());
    }

    private static long allDayUtcToLocalMidnight(long utcMs) {
        Calendar utc = Calendar.getInstance(TimeZone.getTimeZone("UTC"));
        utc.setTimeInMillis(utcMs);
        Calendar local = Calendar.getInstance(TimeZone.getDefault());
        local.clear();
        local.set(utc.get(Calendar.YEAR), utc.get(Calendar.MONTH), utc.get(Calendar.DAY_OF_MONTH), 0, 0, 0);
        return local.getTimeInMillis();
    }

    public static String listEventsJson(String queryJson) {
        ContentResolver resolver = requireReadResolver();
        try {
            JSONObject query = new JSONObject(queryJson);
            long startMs = query.getLong("startMs");
            long endMs = query.getLong("endMs");
            Set<String> filterIds = new HashSet<>();
            JSONArray rawIds = query.optJSONArray("calendarIds");
            boolean hasFilter = rawIds != null;
            if (rawIds != null) {
                for (int i = 0; i < rawIds.length(); i++) {
                    String id = rawIds.optString(i, "");
                    if (!id.isEmpty()) filterIds.add(id);
                }
            }
            if (hasFilter && filterIds.isEmpty()) return "[]";
            Uri.Builder builder = CalendarContract.Instances.CONTENT_URI.buildUpon();
            ContentUris.appendId(builder, startMs - 86_400_000L);
            ContentUris.appendId(builder, endMs + 86_400_000L);
            String[] projection = new String[]{
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.CALENDAR_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.DESCRIPTION,
                CalendarContract.Instances.EVENT_LOCATION,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.ALL_DAY,
                CalendarContract.Instances.EVENT_TIMEZONE,
                CalendarContract.Instances.STATUS,
                CalendarContract.Instances.ORGANIZER,
                CalendarContract.Instances.SELF_ATTENDEE_STATUS
            };
            JSONArray out = new JSONArray();
            try (Cursor cursor = resolver.query(
                    builder.build(),
                    projection,
                    CalendarContract.Instances.VISIBLE + " = 1",
                    null,
                    CalendarContract.Instances.BEGIN + " ASC")) {
                if (cursor == null) return "[]";
                while (cursor.moveToNext()) {
                    String calId = String.valueOf(cursor.getLong(1));
                    if (hasFilter && !filterIds.contains(calId)) continue;
                    boolean allDay = cursor.getInt(7) != 0;
                    long rawBegin = cursor.getLong(5);
                    long rawEnd = cursor.getLong(6);
                    long begin = allDay ? allDayUtcToLocalMidnight(rawBegin) : rawBegin;
                    long end = allDay ? allDayUtcToLocalMidnight(Math.max(rawEnd, rawBegin + 86_400_000L)) : rawEnd;
                    if (end <= startMs || begin >= endMs) continue;
                    JSONObject item = new JSONObject();
                    item.put("id", String.valueOf(cursor.getLong(0)));
                    item.put("calendarId", calId);
                    String title = cursor.getString(2);
                    item.put("title", title != null && !title.isEmpty() ? title : "(无标题)");
                    if (!cursor.isNull(3) && !cursor.getString(3).isEmpty()) item.put("description", cursor.getString(3));
                    if (!cursor.isNull(4) && !cursor.getString(4).isEmpty()) item.put("location", cursor.getString(4));
                    item.put("startMs", begin);
                    item.put("endMs", end);
                    item.put("occurrenceStartMs", begin);
                    item.put("allDay", allDay);
                    if (!cursor.isNull(8) && !cursor.getString(8).isEmpty()) item.put("timeZone", cursor.getString(8));
                    int status = cursor.isNull(9) ? CalendarContract.Events.STATUS_CONFIRMED : cursor.getInt(9);
                    item.put("status", status == CalendarContract.Events.STATUS_TENTATIVE
                            ? "tentative"
                            : status == CalendarContract.Events.STATUS_CANCELED ? "cancelled" : "confirmed");
                    if (!cursor.isNull(10) && !cursor.getString(10).isEmpty()) item.put("organizer", cursor.getString(10));
                    if (!cursor.isNull(11)) {
                        int selfStatus = cursor.getInt(11);
                        String mapped = mapAttendeeStatus(selfStatus);
                        if (mapped != null) item.put("myRsvp", mapped);
                    }
                    out.put(item);
                }
            }
            return out.toString();
        } catch (JSONException err) {
            throw new IllegalStateException("ERR_ANDROID_CALENDAR_QUERY: " + err.getMessage(), err);
        }
    }

    private static String mapAttendeeStatus(int status) {
        switch (status) {
            case CalendarContract.Attendees.ATTENDEE_STATUS_ACCEPTED: return "accepted";
            case CalendarContract.Attendees.ATTENDEE_STATUS_DECLINED: return "declined";
            case CalendarContract.Attendees.ATTENDEE_STATUS_TENTATIVE: return "tentative";
            case CalendarContract.Attendees.ATTENDEE_STATUS_INVITED: return "needs_action";
            default: return null;
        }
    }

    private static long resolveTargetCalendarId(ContentResolver resolver, String requested) {
        if (requested != null && !requested.trim().isEmpty()) {
            return Long.parseLong(requested.trim());
        }
        try (Cursor cursor = resolver.query(
                CalendarContract.Calendars.CONTENT_URI,
                new String[]{CalendarContract.Calendars._ID, CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.IS_PRIMARY},
                CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL + " >= ?",
                new String[]{String.valueOf(CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR)},
                CalendarContract.Calendars.IS_PRIMARY + " DESC")) {
            if (cursor != null && cursor.moveToFirst()) {
                return cursor.getLong(0);
            }
        }
        throw new IllegalStateException("ERR_ANDROID_CALENDAR_NOT_FOUND: No writable system calendar available");
    }

    private static String readSingleEventJson(ContentResolver resolver, long eventId) throws JSONException {
        Uri uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId);
        String[] projection = new String[]{
            CalendarContract.Events._ID,
            CalendarContract.Events.CALENDAR_ID,
            CalendarContract.Events.TITLE,
            CalendarContract.Events.DESCRIPTION,
            CalendarContract.Events.EVENT_LOCATION,
            CalendarContract.Events.DTSTART,
            CalendarContract.Events.DTEND,
            CalendarContract.Events.ALL_DAY,
            CalendarContract.Events.EVENT_TIMEZONE,
            CalendarContract.Events.STATUS
        };
        try (Cursor cursor = resolver.query(uri, projection, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) {
                throw new IllegalStateException("ERR_CALENDAR_EVENT_NOT_FOUND: System calendar event not found");
            }
            JSONObject item = new JSONObject();
            item.put("id", String.valueOf(cursor.getLong(0)));
            item.put("calendarId", String.valueOf(cursor.getLong(1)));
            item.put("title", cursor.isNull(2) ? "(无标题)" : cursor.getString(2));
            if (!cursor.isNull(3) && !cursor.getString(3).isEmpty()) item.put("description", cursor.getString(3));
            if (!cursor.isNull(4) && !cursor.getString(4).isEmpty()) item.put("location", cursor.getString(4));
            boolean allDay = cursor.getInt(7) != 0;
            long rawStart = cursor.getLong(5);
            long rawEnd = cursor.getLong(6);
            item.put("startMs", allDay ? allDayUtcToLocalMidnight(rawStart) : rawStart);
            item.put("endMs", allDay ? allDayUtcToLocalMidnight(Math.max(rawEnd, rawStart + 86_400_000L)) : rawEnd);
            item.put("allDay", allDay);
            if (!cursor.isNull(8) && !cursor.getString(8).isEmpty()) item.put("timeZone", cursor.getString(8));
            int status = cursor.isNull(9) ? CalendarContract.Events.STATUS_CONFIRMED : cursor.getInt(9);
            item.put("status", status == CalendarContract.Events.STATUS_TENTATIVE
                    ? "tentative"
                    : status == CalendarContract.Events.STATUS_CANCELED ? "cancelled" : "confirmed");
            return item.toString();
        }
    }

    public static String createEventJson(String inputJson) {
        ContentResolver resolver = requireWriteResolver();
        try {
            JSONObject input = new JSONObject(inputJson);
            long calId = resolveTargetCalendarId(resolver, input.optString("calendarId", ""));
            ContentValues values = new ContentValues();
            values.put(CalendarContract.Events.CALENDAR_ID, calId);
            values.put(CalendarContract.Events.TITLE, input.getString("title"));
            if (input.has("description")) values.put(CalendarContract.Events.DESCRIPTION, input.optString("description", ""));
            if (input.has("location")) values.put(CalendarContract.Events.EVENT_LOCATION, input.optString("location", ""));
            boolean allDay = input.optBoolean("allDay", false);
            long rawStart = input.getLong("startMs");
            long rawEnd = input.getLong("endMs");
            if (allDay) {
                long utcStart = allDayLocalToUtcMidnight(rawStart, false, Long.MIN_VALUE);
                long utcEnd = allDayLocalToUtcMidnight(rawEnd, true, utcStart + 86_400_000L);
                values.put(CalendarContract.Events.DTSTART, utcStart);
                values.put(CalendarContract.Events.DTEND, utcEnd);
                values.put(CalendarContract.Events.ALL_DAY, 1);
                values.put(CalendarContract.Events.EVENT_TIMEZONE, "UTC");
            } else {
                values.put(CalendarContract.Events.DTSTART, rawStart);
                values.put(CalendarContract.Events.DTEND, rawEnd);
                values.put(CalendarContract.Events.ALL_DAY, 0);
                String tz = input.optString("timeZone", TimeZone.getDefault().getID());
                values.put(CalendarContract.Events.EVENT_TIMEZONE, tz.isEmpty() ? TimeZone.getDefault().getID() : tz);
            }
            markSelfWrite();
            Uri inserted = resolver.insert(CalendarContract.Events.CONTENT_URI, values);
            if (inserted == null) {
                throw new IllegalStateException("ERR_ANDROID_CALENDAR_CREATE: Insert returned null URI");
            }
            return readSingleEventJson(resolver, ContentUris.parseId(inserted));
        } catch (JSONException | NumberFormatException err) {
            throw new IllegalStateException("ERR_ANDROID_CALENDAR_CREATE: " + err.getMessage(), err);
        }
    }

    public static String updateEventJson(String eventId, String patchJson) {
        ContentResolver resolver = requireWriteResolver();
        try {
            long id = Long.parseLong(eventId.trim());
            JSONObject patch = new JSONObject(patchJson);
            ContentValues values = new ContentValues();
            if (patch.has("calendarId") && !patch.isNull("calendarId") && !patch.optString("calendarId", "").trim().isEmpty()) {
                values.put(CalendarContract.Events.CALENDAR_ID, Long.parseLong(patch.getString("calendarId").trim()));
            }
            if (patch.has("title") && !patch.isNull("title")) values.put(CalendarContract.Events.TITLE, patch.getString("title"));
            if (patch.has("description") && !patch.isNull("description")) values.put(CalendarContract.Events.DESCRIPTION, patch.getString("description"));
            if (patch.has("location") && !patch.isNull("location")) values.put(CalendarContract.Events.EVENT_LOCATION, patch.getString("location"));
            boolean hasAllDay = patch.has("allDay") && !patch.isNull("allDay");
            boolean allDay = hasAllDay && patch.getBoolean("allDay");
            if (!hasAllDay && (patch.has("startMs") || patch.has("endMs"))) {
                Uri existingUri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id);
                try (Cursor existing = resolver.query(existingUri, new String[]{CalendarContract.Events.ALL_DAY}, null, null, null)) {
                    if (existing != null && existing.moveToFirst()) {
                        allDay = existing.getInt(0) != 0;
                    }
                }
            }
            if (hasAllDay) values.put(CalendarContract.Events.ALL_DAY, allDay ? 1 : 0);
            if (patch.has("startMs") && !patch.isNull("startMs")) {
                long rawStart = patch.getLong("startMs");
                values.put(CalendarContract.Events.DTSTART, allDay ? allDayLocalToUtcMidnight(rawStart, false, Long.MIN_VALUE) : rawStart);
            }
            if (patch.has("endMs") && !patch.isNull("endMs")) {
                long rawEnd = patch.getLong("endMs");
                long floorUtc = values.containsKey(CalendarContract.Events.DTSTART)
                        ? values.getAsLong(CalendarContract.Events.DTSTART) + 86_400_000L
                        : Long.MIN_VALUE;
                values.put(CalendarContract.Events.DTEND, allDay ? allDayLocalToUtcMidnight(rawEnd, true, floorUtc) : rawEnd);
            }
            if (allDay) {
                values.put(CalendarContract.Events.EVENT_TIMEZONE, "UTC");
            } else if (patch.has("timeZone") && !patch.isNull("timeZone")) {
                values.put(CalendarContract.Events.EVENT_TIMEZONE, patch.getString("timeZone"));
            }
            Uri uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id);
            if (values.size() > 0) {
                markSelfWrite();
                int updated = resolver.update(uri, values, null, null);
                if (updated <= 0) {
                    throw new IllegalStateException("ERR_CALENDAR_EVENT_NOT_FOUND: System calendar event not found");
                }
            }
            return readSingleEventJson(resolver, id);
        } catch (JSONException | NumberFormatException err) {
            throw new IllegalStateException("ERR_ANDROID_CALENDAR_UPDATE: " + err.getMessage(), err);
        }
    }

    public static void deleteEvent(String eventId, String calendarId) {
        ContentResolver resolver = requireWriteResolver();
        try {
            long id = Long.parseLong(eventId.trim());
            Uri uri = ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id);
            markSelfWrite();
            int deleted = resolver.delete(uri, null, null);
            if (deleted <= 0) {
                throw new IllegalStateException("ERR_CALENDAR_EVENT_NOT_FOUND: System calendar event not found");
            }
        } catch (NumberFormatException err) {
            throw new IllegalStateException("ERR_ANDROID_CALENDAR_DELETE: " + err.getMessage(), err);
        }
    }
}
