package com.superlooi.nsh;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import org.json.JSONException;
import org.json.JSONObject;

/** App-owned Android bridge for version lookup, unknown-sources permission, and APK system installer launch. */
public final class AppUpdateBridge {
    static native void registerVm();

    private static final String APK_MIME = "application/vnd.android.package-archive";

    private AppUpdateBridge() {}

    public static String appVersionJson() {
        SuperLooiApplication app = SuperLooiApplication.appContext();
        if (app == null) {
            throw new IllegalStateException("ERR_APP_UPDATE_CONTEXT: Application unavailable");
        }
        try {
            PackageInfo info;
            PackageManager pm = app.getPackageManager();
            if (Build.VERSION.SDK_INT >= 33) {
                info = pm.getPackageInfo(app.getPackageName(), PackageManager.PackageInfoFlags.of(0));
            } else {
                @SuppressWarnings("deprecation")
                PackageInfo legacy = pm.getPackageInfo(app.getPackageName(), 0);
                info = legacy;
            }
            long buildCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
            JSONObject out = new JSONObject();
            out.put("version", info.versionName != null ? info.versionName : "");
            out.put("build", buildCode);
            return out.toString();
        } catch (PackageManager.NameNotFoundException | JSONException error) {
            throw new IllegalStateException("ERR_APP_UPDATE_PACKAGE_INFO: " + error.getMessage(), error);
        }
    }

    public static String canRequestPackageInstalls() {
        SuperLooiApplication app = SuperLooiApplication.appContext();
        if (app == null) return "unavailable";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return "granted";
        return app.getPackageManager().canRequestPackageInstalls() ? "granted" : "denied";
    }

    public static boolean openInstallPermissionSettings() {
        SuperLooiApplication app = SuperLooiApplication.appContext();
        if (app == null) return false;
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.fromParts("package", app.getPackageName(), null));
        } else {
            intent = new Intent(Settings.ACTION_SECURITY_SETTINGS);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            app.startActivity(intent);
            return true;
        } catch (ActivityNotFoundException error) {
            Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            fallback.setData(Uri.fromParts("package", app.getPackageName(), null));
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                app.startActivity(fallback);
                return true;
            } catch (RuntimeException nested) {
                return false;
            }
        } catch (RuntimeException error) {
            return false;
        }
    }

    private static void copyStreamAtomic(File source, File destination) throws IOException {
        File part = new File(destination.getParentFile(), destination.getName() + ".part");
        if (part.exists()) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
        }
        byte[] buffer = new byte[65536];
        try (FileInputStream in = new FileInputStream(source);
             FileOutputStream out = new FileOutputStream(part)) {
            int count;
            while ((count = in.read(buffer)) != -1) {
                out.write(buffer, 0, count);
            }
            out.getFD().sync();
        }
        if (destination.exists() && !destination.delete()) {
            throw new IOException("ERR_ANDROID_APK_STAGE: Failed to replace cached APK");
        }
        if (!part.renameTo(destination)) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            throw new IOException("ERR_ANDROID_APK_STAGE: Failed to finalize cached APK");
        }
    }

    private static void pruneOtherCachedApks(File cacheDir, File keepFile) {
        File[] children = cacheDir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (!child.equals(keepFile) && (child.getName().endsWith(".apk") || child.getName().endsWith(".part"))) {
                //noinspection ResultOfMethodCallIgnored
                child.delete();
            }
        }
    }

    public static String installApk(String sourcePath) {
        SuperLooiApplication app = SuperLooiApplication.appContext();
        if (app == null) {
            throw new IllegalStateException("ERR_ANDROID_INSTALL_CONTEXT: Application unavailable");
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !app.getPackageManager().canRequestPackageInstalls()) {
            return "{\"status\":\"permission_required\"}";
        }
        File source = new File(sourcePath);
        if (!source.isFile() || source.length() <= 0) {
            throw new IllegalStateException("ERR_ANDROID_APK_MISSING: Downloaded APK file is missing or empty");
        }
        String fileName = source.getName();
        if (!fileName.endsWith(".apk")) {
            throw new IllegalStateException("ERR_ANDROID_APK_INVALID: File must have .apk extension");
        }
        try {
            File cacheDir = UpdateApkProvider.updatesDirectory(app);
            File staged = new File(cacheDir, fileName);
            pruneOtherCachedApks(cacheDir, staged);
            copyStreamAtomic(source, staged);
            Uri uri = UpdateApkProvider.uriForFile(app, staged);

            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, APK_MIME);
            intent.setClipData(ClipData.newRawUri("Super LOOI Update", uri));
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            app.startActivity(intent);
            return "{\"status\":\"launched\"}";
        } catch (IOException error) {
            throw new IllegalStateException("ERR_ANDROID_INSTALL_IO: " + error.getMessage(), error);
        } catch (ActivityNotFoundException error) {
            throw new IllegalStateException("ERR_ANDROID_INSTALLER_NOT_FOUND: No package installer activity found", error);
        } catch (RuntimeException error) {
            throw new IllegalStateException("ERR_ANDROID_INSTALL_LAUNCH: " + error.getMessage(), error);
        }
    }
}
