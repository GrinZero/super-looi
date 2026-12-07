package com.superlooi.nsh;

import android.Manifest;
import android.app.Activity;
import android.app.Application;
import android.app.Fragment;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.AudioEffect;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.DisplayCutout;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;
import java.lang.ref.WeakReference;

/** App-owned lifecycle, Linux archive/library lookup, and voice audio/permission host helpers. */
public final class SuperLooiHost {
    static native void onSystemTtsProgress(String utteranceId, int charOffset, int charLength);
    static native void onSystemTtsDone(
            String utteranceId, boolean cancelled, boolean stillSpeaking, String errorReason);

    private static volatile Context appContext;
    private static boolean initialized;
    private static volatile WeakReference<Activity> activity = new WeakReference<>(null);
    private static int focusChange;
    private static String audioInterruption = "";
    private static AudioManager manager;
    private static AudioFocusRequest focusRequest;
    private static int previousMode;
    private static int previousVolumeStream = AudioManager.USE_DEFAULT_STREAM_TYPE;
    private static WeakReference<Activity> voiceVolumeActivity = new WeakReference<>(null);
    private static boolean ownsStreams;
    private static boolean ownsSpeakerRoute;
    private static long audioGeneration;
    private static AcousticEchoCanceler voiceAec;
    private static volatile boolean permissionPending;
    private static volatile boolean permissionCancelled;
    private static View cutoutView;
    private static ViewTreeObserver.OnGlobalLayoutListener cutoutListener;

    private SuperLooiHost() {}

    static synchronized void initialize(Context context) {
        if (initialized || context == null) return;
        Context app = context.getApplicationContext();
        if (app == null) app = context;
        appContext = app;
        System.loadLibrary("onnxruntime");
        System.loadLibrary("sherpa-onnx-c-api");
        System.loadLibrary("nsh");
        if (app instanceof Application) {
            ((Application) app).registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
                public void onActivityResumed(Activity value) {
                    CameraMedia.foreground(true);
                    DeviceCameraBridge.foreground(true);
                    ScheduleBridge.foreground(true);
                    ScheduleBridge.captureIntent(value.getIntent());
                    value.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    activity = new WeakReference<>(value);
                    observeDisplayCutout(value);
                }

                public void onActivityPaused(Activity value) {
                    CameraMedia.foreground(false);
                    DeviceCameraBridge.foreground(false);
                    ScheduleBridge.foreground(false);
                    value.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    stopObservingDisplayCutout();
                    MiotLoginDialog.background(value);
                    LooiBleBridge.background();
                    if (activity.get() == value) {
                        synchronized (SuperLooiHost.class) {
                            restoreVolumeControlStream(value);
                            activity.clear();
                            audioInterruption = "ACTIVITY_PAUSED";
                            if (!ownsStreams) endVoiceAudio();
                        }
                    }
                }

                public void onActivityDestroyed(Activity value) {
                    stopObservingDisplayCutout();
                    MiotLoginDialog.background(value);
                    LooiBleBridge.background();
                    if (activity.get() == value) activity.clear();
                }

                public void onActivityCreated(Activity value, Bundle state) {
                    ScheduleBridge.captureIntent(value.getIntent());
                    new Handler(Looper.getMainLooper()).post(() -> {
                        CameraMedia.registerComponents(value);
                        DeviceCameraBridge.registerComponents(value);
                    });
                }

                public void onActivityStarted(Activity value) {}
                public void onActivityStopped(Activity value) {}
                public void onActivitySaveInstanceState(Activity value, Bundle state) {}
            });
        }
        initialized = true;
    }

    public static String linuxNativeLibraryDir() {
        Context app = appContext;
        if (app == null || !android.os.Process.is64Bit()
                || Build.SUPPORTED_ABIS.length == 0
                || !"arm64-v8a".equals(Build.SUPPORTED_ABIS[0])) {
            return "";
        }
        String dir = app.getApplicationInfo().nativeLibraryDir;
        return dir != null ? dir : "";
    }

    public static void copyLinuxArchive(String destination) throws java.io.IOException {
        Context app = appContext;
        if (app == null) {
            throw new java.io.IOException("Application context is unavailable");
        }
        try (java.io.InputStream input = app.getAssets().open("debian-13.8-arm64.tar.gz");
             java.io.OutputStream output = new java.io.FileOutputStream(destination)) {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        }
    }

    // Keep until super-looi upgrades NSH past #4634 (09b048f0) display cutout safe-inset fix.
    private static void observeDisplayCutout(Activity owner) {
        stopObservingDisplayCutout();
        FrameLayout content = owner.findViewById(android.R.id.content);
        if (content == null || content.getChildCount() == 0) return;
        View view = content.getChildAt(0);
        if (!"com.longbridge.nsh.NshView".equals(view.getClass().getName())) return;
        cutoutView = view;
        cutoutListener = () -> {
            WindowInsets insets = view.getRootWindowInsets();
            if (insets == null) return;
            DisplayCutout cutout = insets.getDisplayCutout();
            float left = 0, right = 0;
            if (cutout != null) {
                // NSH v0.8.1 uses getInsets(), which reports zero on some phones with system bars hidden.
                int reportedLeft, reportedRight;
                if (Build.VERSION.SDK_INT >= 30) {
                    android.graphics.Insets reported = insets.getInsets(
                            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    reportedLeft = reported.left;
                    reportedRight = reported.right;
                } else {
                    reportedLeft = insets.getSystemWindowInsetLeft();
                    reportedRight = insets.getSystemWindowInsetRight();
                }
                float density = view.getResources().getDisplayMetrics().density;
                left = Math.max(0, cutout.getSafeInsetLeft() - reportedLeft) / density;
                right = Math.max(0, cutout.getSafeInsetRight() - reportedRight) / density;
            }
            java.util.HashMap<String, Float> payload = new java.util.HashMap<>();
            payload.put("left", left);
            payload.put("right", right);
            try {
                view.getClass().getMethod("send", String.class, Object.class)
                        .invoke(view, "super-looi/display-cutout", payload);
            } catch (ReflectiveOperationException error) {
                throw new IllegalStateException("Cannot send display cutout insets", error);
            }
        };
        view.getViewTreeObserver().addOnGlobalLayoutListener(cutoutListener);
        view.post(cutoutListener::onGlobalLayout);
    }

    private static void stopObservingDisplayCutout() {
        if (cutoutView != null && cutoutListener != null) {
            ViewTreeObserver observer = cutoutView.getViewTreeObserver();
            if (observer.isAlive()) observer.removeOnGlobalLayoutListener(cutoutListener);
        }
        cutoutView = null;
        cutoutListener = null;
    }

    static Context appContext() { return appContext; }
    static Activity foregroundActivity() { return activity.get(); }

    public static String voicePermission() {
        Context app = appContext;
        if (app == null) return "unavailable";
        if (Build.VERSION.SDK_INT < 23) return "granted";
        if (app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            final Activity owner = activity.get();
            return owner != null && owner.hasWindowFocus() ? "granted" : "undetermined";
        }
        if (permissionPending) return "undetermined";
        if (permissionCancelled) return "cancelled";
        return app.getSharedPreferences("voice-permission", Context.MODE_PRIVATE).getBoolean("asked", false)
                ? "denied"
                : "undetermined";
    }

    public static String requestVoicePermission() {
        final String state = voicePermission();
        Context app = appContext;
        if (app != null && Build.VERSION.SDK_INT >= 23
                && app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            return state;
        }
        if (!("undetermined".equals(state) || "cancelled".equals(state)) || permissionPending) return state;
        final Activity owner = activity.get();
        if (owner == null || Build.VERSION.SDK_INT < 23) return "unavailable";
        permissionCancelled = false;
        permissionPending = true;
        new Handler(Looper.getMainLooper()).post(() -> {
            if (activity.get() != owner || owner.isFinishing()) {
                permissionPending = false;
                return;
            }
            try {
                owner.getFragmentManager()
                        .beginTransaction()
                        .add(new VoicePermissionFragment(), "looi-voice-permission")
                        .commit();
            } catch (RuntimeException error) {
                permissionPending = false;
            }
        });
        return "undetermined";
    }

    /** Host has no permission-result callback; this fragment owns that one request. */
    public static final class VoicePermissionFragment extends Fragment {
        private boolean requested;

        @Override public void onResume() {
            super.onResume();
            if (!requested) {
                requested = true;
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 7401);
            }
        }

        @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
            if (code == 7401) {
                permissionCancelled = results.length == 0;
                Context app = appContext;
                if (!permissionCancelled && app != null) {
                    app.getSharedPreferences("voice-permission", Context.MODE_PRIVATE)
                            .edit()
                            .putBoolean("asked", true)
                            .apply();
                }
                permissionPending = false;
                getFragmentManager().beginTransaction().remove(this).commitAllowingStateLoss();
            }
        }
    }

    public static synchronized String beginVoiceAudio(boolean capture, boolean resumeFocus) {
        return beginVoiceAudio(capture, resumeFocus, false);
    }

    public static synchronized String beginVoiceAudio(
            boolean capture, boolean resumeFocus, boolean normalModeForStereo) {
        Context app = appContext;
        if (app == null || activity.get() == null)
            return "ACTIVITY_NOT_RESUMED: Android audio requires a resumed Activity";
        if (resumeFocus && !"ready".equals(voiceWakeFocus())) {
            String code = "waiting".equals(voiceWakeFocus()) ? "AUDIO_FOCUS_NOT_READY" : audioInterruption;
            return code + ": Android focus changed before the audio stream could reopen";
        }
        if (!resumeFocus) endVoiceAudio();
        final long generation = audioGeneration;
        try {
            AudioAttributes attributes = new AudioAttributes.Builder()
                    .setUsage(normalModeForStereo
                            ? AudioAttributes.USAGE_MEDIA
                            : AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
            if (!resumeFocus) {
                manager = (AudioManager) app.getSystemService(Context.AUDIO_SERVICE);
                if (manager == null) return "AUDIO_SERVICE_UNAVAILABLE: Android AudioManager is unavailable";
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                        .setAudioAttributes(attributes)
                        .setOnAudioFocusChangeListener(change -> {
                            synchronized (SuperLooiHost.class) {
                                if (generation != audioGeneration) return;
                                focusChange = change;
                                if (change < 0) audioInterruption = focusCode(change);
                            }
                        }, new Handler(Looper.getMainLooper()))
                        .build();
                int result = manager.requestAudioFocus(focusRequest);
                if (result != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
                    endVoiceAudio();
                    return "AUDIOFOCUS_REQUEST_FAILED: requestAudioFocus returned " + result;
                }
                focusChange = AudioManager.AUDIOFOCUS_GAIN;
            }
            audioInterruption = "";
            previousMode = manager.getMode();
            ownsStreams = true;
            if (capture) {
                manager.setMode(normalModeForStereo
                        ? AudioManager.MODE_NORMAL
                        : AudioManager.MODE_IN_COMMUNICATION);
            }
            if (!normalModeForStereo) {
                selectVoiceSpeaker();
            }
            final Activity owner = activity.get();
            if (owner != null) owner.runOnUiThread(() -> {
                synchronized (SuperLooiHost.class) {
                    if (generation != audioGeneration || !ownsStreams || activity.get() != owner) return;
                    if (voiceVolumeActivity.get() != owner) {
                        previousVolumeStream = owner.getVolumeControlStream();
                        voiceVolumeActivity = new WeakReference<>(owner);
                    }
                    owner.setVolumeControlStream(attributes.getVolumeControlStream());
                }
            });
            return "";
        } catch (RuntimeException error) {
            endVoiceAudio();
            return "AUDIO_FOCUS_SETUP_FAILED: " + error;
        }
    }

    public static synchronized void endVoiceStreams() {
        closeVoiceRoute();
        if (voiceWakeFocus().isEmpty()) endVoiceAudio();
    }

    public static synchronized void endVoiceAudio() {
        ++audioGeneration;
        systemTtsStop();
        closeVoiceRoute();
        if (manager != null && focusRequest != null) manager.abandonAudioFocusRequest(focusRequest);
        focusChange = 0;
        focusRequest = null;
        manager = null;
    }

    private static void closeVoiceRoute() {
        releaseVoiceAec();
        if (!ownsStreams) return;
        ownsStreams = false;
        final Activity owner = voiceVolumeActivity.get();
        if (owner != null) owner.runOnUiThread(() -> {
            synchronized (SuperLooiHost.class) {
                if (!ownsStreams) restoreVolumeControlStream(owner);
            }
        });
        if (ownsSpeakerRoute) {
            if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice();
            else manager.setSpeakerphoneOn(false);
            ownsSpeakerRoute = false;
        }
        if (manager.getMode() != previousMode) manager.setMode(previousMode);
    }

    public static synchronized String attachVoiceAec(int audioSessionId) {
        if (audioSessionId <= 0) return "AEC_INVALID_SESSION";
        releaseVoiceAec();
        try {
            if (!AcousticEchoCanceler.isAvailable()) return "AEC_UNAVAILABLE";
            AcousticEchoCanceler aec = AcousticEchoCanceler.create(audioSessionId);
            if (aec == null) return "AEC_CREATE_NULL";
            voiceAec = aec;
            int rc = aec.setEnabled(true);
            if (rc != AudioEffect.SUCCESS) {
                releaseVoiceAec();
                return "AEC_ENABLE_FAILED_" + rc;
            }
            if (!aec.getEnabled()) {
                releaseVoiceAec();
                return "AEC_GET_ENABLED_FALSE";
            }
            return "OK:enabled=true";
        } catch (RuntimeException error) {
            releaseVoiceAec();
            return "AEC_ERROR:" + error;
        }
    }

    private static synchronized void releaseVoiceAec() {
        if (voiceAec != null) {
            try { voiceAec.release(); } catch (RuntimeException ignored) {}
            voiceAec = null;
        }
    }

    private static String focusCode(int change) {
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS: return "AUDIOFOCUS_LOSS";
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT: return "AUDIOFOCUS_LOSS_TRANSIENT";
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK: return "AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK";
            default: return "AUDIOFOCUS_CHANGE_" + change;
        }
    }

    public static synchronized String voiceWakeFocus() {
        if (focusRequest == null || activity.get() == null
                || !(audioInterruption.equals("AUDIOFOCUS_LOSS_TRANSIENT")
                    || audioInterruption.equals("AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK"))) return "";
        return focusChange == AudioManager.AUDIOFOCUS_GAIN ? "ready" : "waiting";
    }

    /** Use the loudspeaker for hands-free voice; retain an active headset route. */
    private static void selectVoiceSpeaker() {
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo current = manager.getCommunicationDevice();
            if (current != null && current.getType() != AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
                    && current.getType() != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return;
            for (AudioDeviceInfo device : manager.getAvailableCommunicationDevices()) {
                if (device.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    ownsSpeakerRoute = manager.setCommunicationDevice(device);
                    return;
                }
            }
        } else if (!manager.isSpeakerphoneOn() && !manager.isBluetoothScoOn() && !manager.isWiredHeadsetOn()) {
            manager.setSpeakerphoneOn(true);
            ownsSpeakerRoute = true;
        }
    }

    private static void restoreVolumeControlStream(Activity owner) {
        if (voiceVolumeActivity.get() != owner) return;
        owner.setVolumeControlStream(previousVolumeStream);
        voiceVolumeActivity.clear();
    }

    public static synchronized String voiceAudioInterruption() { return audioInterruption; }

    public static String systemTtsSpeak(String utteranceId, String text, String lang) {
        return SystemTtsBridge.systemTtsSpeak(utteranceId, text, lang);
    }

    public static void systemTtsStop() { SystemTtsBridge.systemTtsStop(); }
}
