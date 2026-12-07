package com.superlooi.nsh;

import android.app.Activity;
import android.content.Context;
import android.media.AudioManager;
import android.media.MicrophoneInfo;
import android.os.Build;
import android.view.Surface;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Reads Android microphone baseline geometry and landscape display rotation for DoA. */
public final class WakeAudioMetadata {
    private static final double DEFAULT_BASELINE_M = 0.150;

    private WakeAudioMetadata() {}

    /** Returns +1 for landscape_left (ROTATION_90), -1 for landscape_right (ROTATION_270). */
    public static int displayOrientationSign() {
        Activity owner = SuperLooiHost.foregroundActivity();
        if (owner == null) return 1;
        int rot = owner.getWindowManager().getDefaultDisplay().getRotation();
        return rot == Surface.ROTATION_270 ? -1 : 1;
    }

    /** Returns "<baselineM>|<orientationSign>|<source>" using 3-tier resolution. */
    public static String micGeometrySpec() {
        int sign = displayOrientationSign();
        Context app = SuperLooiHost.appContext();
        if (app != null && Build.VERSION.SDK_INT >= 28) {
            try {
                AudioManager am = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    Double fromInfo = resolveFromMicrophones(am.getMicrophones());
                    if (fromInfo != null) {
                        return String.format(Locale.US, "%.4f|%d|android_mic_info", fromInfo, sign);
                    }
                }
            } catch (Throwable ignored) {}
        }
        Double fromProfile = resolveFromDeviceProfile();
        if (fromProfile != null) {
            return String.format(Locale.US, "%.4f|%d|device_profile", fromProfile, sign);
        }
        return String.format(Locale.US, "%.4f|%d|default_landscape", DEFAULT_BASELINE_M, sign);
    }

    private static boolean isKnownCoord(MicrophoneInfo.Coordinate3F c) {
        if (Build.VERSION.SDK_INT < 28 || c == null) return false;
        return Float.isFinite(c.x)
                && Float.isFinite(c.y)
                && Float.isFinite(c.z)
                && c.x > -1e30f
                && c.y > -1e30f
                && c.z > -1e30f;
    }

    private static Double resolveFromMicrophones(List<MicrophoneInfo> mics) {
        if (Build.VERSION.SDK_INT < 28 || mics == null || mics.size() < 2) return null;
        List<MicrophoneInfo> knownMain = new ArrayList<>();
        for (MicrophoneInfo m : mics) {
            if (m.getLocation() == MicrophoneInfo.LOCATION_MAINBODY && isKnownCoord(m.getPosition())) {
                knownMain.add(m);
            }
        }
        if (knownMain.size() < 2) return null;

        MicrophoneInfo bottom = null;
        MicrophoneInfo secondary = null;
        for (MicrophoneInfo m : knownMain) {
            String addr = m.getAddress() != null ? m.getAddress().toLowerCase(Locale.ROOT) : "";
            if (bottom == null && addr.contains("bottom")) {
                bottom = m;
            } else if (secondary == null && (addr.contains("top") || addr.contains("back"))) {
                secondary = m;
            }
        }
        if (bottom == null || secondary == null) {
            bottom = knownMain.get(0);
            double bestDist = 0.0;
            for (int i = 1; i < knownMain.size(); i++) {
                MicrophoneInfo cand = knownMain.get(i);
                double d = distance(bottom.getPosition(), cand.getPosition());
                if (d > bestDist) {
                    bestDist = d;
                    secondary = cand;
                }
            }
        }
        if (bottom == null || secondary == null) return null;
        double dist = distance(bottom.getPosition(), secondary.getPosition());
        return (dist >= 0.05 && dist <= 0.28) ? dist : null;
    }

    private static double distance(MicrophoneInfo.Coordinate3F a, MicrophoneInfo.Coordinate3F b) {
        double dx = a.x - b.x;
        double dy = a.y - b.y;
        double dz = a.z - b.z;
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    private static Double resolveFromDeviceProfile() {
        String brand = Build.BRAND != null ? Build.BRAND.toLowerCase(Locale.ROOT) : "";
        String model = Build.MODEL != null ? Build.MODEL.toLowerCase(Locale.ROOT) : "";
        if (brand.contains("meizu") && model.contains("20 pro")) {
            return 0.1426;
        }
        if (brand.contains("meizu") && model.contains("20")) {
            return 0.1400;
        }
        return null;
    }
}
