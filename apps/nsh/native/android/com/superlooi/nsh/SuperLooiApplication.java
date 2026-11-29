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
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.DisplayCutout;
import android.view.View;
import android.view.ViewTreeObserver;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;
import java.lang.ref.WeakReference;
import java.util.Locale;

/** App-owned lifecycle, secure-vault and explicit audio permission hooks. */
public final class SuperLooiApplication extends Application {
    private static native void registerVm();
    private static native void registerAudioVm();
    private static native void registerShellVm(String nativeLibraryDir);
    private static native void onSystemTtsProgress(String utteranceId, int charOffset, int charLength);
    private static native void onSystemTtsDone(
            String utteranceId, boolean cancelled, boolean stillSpeaking, String errorReason);
    private static SuperLooiApplication instance;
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
    private static final Object SYSTEM_TTS_LOCK = new Object();
    private static TextToSpeech systemTts;
    private static int systemTtsState;
    private static int systemTtsInitStatus;
    private static String activeUtteranceId;
    private static String pendingUtteranceId;
    private static String pendingText;
    private static String pendingLang;
    private static long systemTtsGeneration;
    private static volatile boolean permissionPending;
    private static volatile boolean permissionCancelled;
    private static View cutoutView;
    private static ViewTreeObserver.OnGlobalLayoutListener cutoutListener;

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        System.loadLibrary("onnxruntime");
        System.loadLibrary("sherpa-onnx-c-api");
        System.loadLibrary("nsh");
        registerVm();
        registerAudioVm();
        if (android.os.Process.is64Bit() && Build.SUPPORTED_ABIS[0].equals("arm64-v8a")) registerShellVm(getApplicationInfo().nativeLibraryDir);
        MiotLoginDialog.registerVm();
        LooiBleBridge.registerVm();
        CameraMedia.registerVm();
        DeviceCameraBridge.registerVm();
        ScheduleBridge.registerVm();
        registerActivityLifecycleCallbacks(new ActivityLifecycleCallbacks() {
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
                    synchronized (SuperLooiApplication.class) {
                        restoreVolumeControlStream(value);
                        activity.clear();
                        audioInterruption = "ACTIVITY_PAUSED";
                        if (!ownsStreams) endVoiceAudio();
                    }
                }
            }
            public void onActivityDestroyed(Activity value) { stopObservingDisplayCutout(); MiotLoginDialog.background(value); LooiBleBridge.background(); if (activity.get() == value) activity.clear(); }
            public void onActivityCreated(Activity value, Bundle state) {
                ScheduleBridge.captureIntent(value.getIntent());
                new Handler(Looper.getMainLooper()).post(() -> { CameraMedia.registerComponents(value); DeviceCameraBridge.registerComponents(value); });
            }
            public void onActivityStarted(Activity value) {}
            public void onActivityStopped(Activity value) {}
            public void onActivitySaveInstanceState(Activity value, Bundle state) {}
        });
    }

    public static void copyLinuxArchive(String destination) throws java.io.IOException {
        try (java.io.InputStream input = instance.getAssets().open("alpine-minirootfs.tar.gz");
             java.io.OutputStream output = new java.io.FileOutputStream(destination)) {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        }
    }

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
                // NSH uses getInsets(), which reports zero on this phone with its bar hidden.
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

    static SuperLooiApplication appContext() { return instance; }
    static Activity foregroundActivity() { return activity.get(); }

    public static String voicePermission() {
        if (instance == null) return "unavailable";
        if (Build.VERSION.SDK_INT < 23) return "granted";
        if (instance.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            final Activity owner = activity.get();
            return owner != null && owner.hasWindowFocus() ? "granted" : "undetermined";
        }
        if (permissionPending) return "undetermined";
        if (permissionCancelled) return "cancelled";
        return instance.getSharedPreferences("voice-permission", MODE_PRIVATE).getBoolean("asked", false) ? "denied" : "undetermined";
    }

    public static String requestVoicePermission() {
        final String state = voicePermission();
        if (instance != null && Build.VERSION.SDK_INT >= 23 && instance.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return state;
        if (!("undetermined".equals(state) || "cancelled".equals(state)) || permissionPending) return state;
        final Activity owner = activity.get();
        if (owner == null || Build.VERSION.SDK_INT < 23) return "unavailable";
        permissionCancelled = false;
        permissionPending = true;
        new Handler(Looper.getMainLooper()).post(() -> {
            if (activity.get() != owner || owner.isFinishing()) { permissionPending = false; return; }
            try {
                owner.getFragmentManager().beginTransaction().add(new VoicePermissionFragment(), "looi-voice-permission").commit();
            } catch (RuntimeException error) { permissionPending = false; }
        });
        return "undetermined";
    }

    /** Application has no permission-result callback; this fragment owns that one request. */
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
                if (!permissionCancelled)
                    instance.getSharedPreferences("voice-permission", MODE_PRIVATE).edit().putBoolean("asked", true).apply();
                permissionPending = false;
                getFragmentManager().beginTransaction().remove(this).commitAllowingStateLoss();
            }
        }
    }

    public static synchronized String beginVoiceAudio(boolean capture, boolean resumeFocus) {
        if (instance == null || activity.get() == null)
            return "ACTIVITY_NOT_RESUMED: Android audio requires a resumed Activity";
        if (resumeFocus && !"ready".equals(voiceWakeFocus())) {
            String code = "waiting".equals(voiceWakeFocus()) ? "AUDIO_FOCUS_NOT_READY" : audioInterruption;
            return code + ": Android focus changed before the audio stream could reopen";
        }
        if (!resumeFocus) endVoiceAudio();
        final long generation = audioGeneration;
        try {
            AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            if (!resumeFocus) {
                manager = (AudioManager) instance.getSystemService(AUDIO_SERVICE);
                if (manager == null) return "AUDIO_SERVICE_UNAVAILABLE: Android AudioManager is unavailable";
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attributes)
                    .setOnAudioFocusChangeListener(change -> {
                        synchronized (SuperLooiApplication.class) {
                            if (generation != audioGeneration) return;
                            focusChange = change;
                            if (change < 0) audioInterruption = focusCode(change);
                        }
                    }, new Handler(Looper.getMainLooper())).build();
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
            if (capture) manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            selectVoiceSpeaker();
            final Activity owner = activity.get();
            if (owner != null) owner.runOnUiThread(() -> {
                synchronized (SuperLooiApplication.class) {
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
            synchronized (SuperLooiApplication.class) {
                if (!ownsStreams) restoreVolumeControlStream(owner);
            }
        });
        if (ownsSpeakerRoute) {
            if (Build.VERSION.SDK_INT >= 31) manager.clearCommunicationDevice();
            else manager.setSpeakerphoneOn(false);
            ownsSpeakerRoute = false;
        }
        if (manager.getMode() == AudioManager.MODE_IN_COMMUNICATION) manager.setMode(previousMode);
    }

    public static synchronized String attachVoiceAec(int audioSessionId) {
        if (audioSessionId <= 0) return "AEC_INVALID_SESSION";
        releaseVoiceAec();
        if (!AcousticEchoCanceler.isAvailable()) return "AEC_UNAVAILABLE";
        try {
            AcousticEchoCanceler aec = AcousticEchoCanceler.create(audioSessionId);
            if (aec == null) return "AEC_CREATE_NULL";
            int rc = aec.setEnabled(true);
            if (rc != AudioEffect.SUCCESS) {
                aec.release();
                return "AEC_ENABLE_FAILED_" + rc;
            }
            voiceAec = aec;
            return "";
        } catch (RuntimeException error) {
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
        final SuperLooiApplication app = instance;
        if (app == null) {
            return "tts.system:ERR_BRIDGE_UNAVAILABLE:Application context is unavailable";
        }
        if (utteranceId == null || utteranceId.isEmpty()) {
            return "tts.system:ERR_INVALID_ID:Utterance id must not be empty";
        }
        if (text == null) {
            return "tts.system:ERR_INVALID_TEXT:TTS text must not be null";
        }
        if (text.isEmpty()) {
            final boolean stillSpeaking;
            synchronized (SYSTEM_TTS_LOCK) {
                stillSpeaking = activeUtteranceId != null || pendingUtteranceId != null;
            }
            onSystemTtsDone(utteranceId, false, stillSpeaking, "");
            return "";
        }
        int maxLen = TextToSpeech.getMaxSpeechInputLength();
        if (text.length() > maxLen) {
            return "tts.system:ERR_TEXT_TOO_LONG:Text exceeds TextToSpeech limit (" + maxLen + ")";
        }
        String supersededPending = null;
        long initGen = 0;
        String result = "";
        synchronized (SYSTEM_TTS_LOCK) {
            if (systemTtsState == 3) {
                int failedStatus = systemTtsInitStatus;
                systemTtsState = 0;
                return "tts.system:ERR_INIT_FAILED:TextToSpeech initialization failed (status=" + failedStatus + ")";
            }
            if (systemTtsState == 0) {
                systemTtsState = 1;
                pendingUtteranceId = utteranceId;
                pendingText = text;
                pendingLang = lang != null ? lang : "";
                initGen = ++systemTtsGeneration;
            } else if (systemTtsState == 1) {
                supersededPending = pendingUtteranceId;
                pendingUtteranceId = utteranceId;
                pendingText = text;
                pendingLang = lang != null ? lang : "";
            } else {
                result = speakWithReadyTtsLocked(utteranceId, text, lang);
            }
        }
        if (supersededPending != null) {
            onSystemTtsDone(supersededPending, true, true, "");
        }
        if (initGen != 0) {
            final long gen = initGen;
            new Handler(Looper.getMainLooper()).post(() -> initSystemTtsOnMain(app, gen));
        }
        return result;
    }

    public static void systemTtsStop() {
        String cancelledPending = null;
        String errReason = "";
        String cancelledActive = null;
        TextToSpeech ttsToStop = null;
        boolean hasActive = false;
        synchronized (SYSTEM_TTS_LOCK) {
            if (pendingUtteranceId != null) {
                cancelledPending = pendingUtteranceId;
                pendingUtteranceId = null;
                pendingText = null;
                pendingLang = null;
            }
            if (systemTts != null && systemTtsState == 2) {
                ttsToStop = systemTts;
                hasActive = activeUtteranceId != null;
            } else if (activeUtteranceId != null) {
                cancelledActive = activeUtteranceId;
                activeUtteranceId = null;
            }
        }
        if (ttsToStop != null) {
            int rc = TextToSpeech.ERROR;
            try {
                rc = ttsToStop.stop();
            } catch (RuntimeException error) {
                errReason = "tts.system:ERR_STOP_FAILED:" + error;
            }
            if (rc != TextToSpeech.SUCCESS) {
                synchronized (SYSTEM_TTS_LOCK) {
                    if (activeUtteranceId != null) {
                        cancelledActive = activeUtteranceId;
                        activeUtteranceId = null;
                    }
                    hasActive = false;
                }
                if (errReason.isEmpty()) {
                    errReason = "tts.system:ERR_STOP_FAILED:TextToSpeech.stop returned " + rc;
                }
            }
        }
        if (cancelledPending != null) {
            onSystemTtsDone(cancelledPending, true, hasActive, "");
        }
        if (cancelledActive != null) {
            onSystemTtsDone(cancelledActive, true, false, errReason);
        }
    }

    private static void initSystemTtsOnMain(Context app, long gen) {
        final TextToSpeech[] holder = new TextToSpeech[1];
        try {
            holder[0] = new TextToSpeech(app, status -> onSystemTtsInit(gen, holder[0], status));
        } catch (RuntimeException error) {
            String pendingUid = null;
            synchronized (SYSTEM_TTS_LOCK) {
                if (gen == systemTtsGeneration) {
                    systemTtsState = 3;
                    systemTtsInitStatus = TextToSpeech.ERROR;
                    pendingUid = pendingUtteranceId;
                    pendingUtteranceId = null;
                    pendingText = null;
                    pendingLang = null;
                }
            }
            if (pendingUid != null) {
                onSystemTtsDone(pendingUid, true, false, "tts.system:ERR_INIT_EXCEPTION:" + error);
            }
        }
    }

    private static void onSystemTtsInit(long gen, TextToSpeech created, int status) {
        String pendingUid = null;
        String speakErr = "";
        synchronized (SYSTEM_TTS_LOCK) {
            if (gen != systemTtsGeneration) {
                if (created != null) {
                    try { created.shutdown(); } catch (RuntimeException ignored) {}
                }
                return;
            }
            if (status != TextToSpeech.SUCCESS || created == null) {
                systemTtsState = 3;
                systemTtsInitStatus = status;
                systemTts = null;
                if (created != null) {
                    try { created.shutdown(); } catch (RuntimeException ignored) {}
                }
                pendingUid = pendingUtteranceId;
                pendingUtteranceId = null;
                pendingText = null;
                pendingLang = null;
                speakErr = "tts.system:ERR_INIT_FAILED:TextToSpeech initialization failed (status=" + status + ")";
            } else {
                created.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build());
                created.setOnUtteranceProgressListener(new SystemTtsListener());
                systemTts = created;
                systemTtsState = 2;
                if (pendingUtteranceId != null) {
                    pendingUid = pendingUtteranceId;
                    String text = pendingText != null ? pendingText : "";
                    String lang = pendingLang != null ? pendingLang : "";
                    pendingUtteranceId = null;
                    pendingText = null;
                    pendingLang = null;
                    speakErr = speakWithReadyTtsLocked(pendingUid, text, lang);
                }
            }
        }
        if (pendingUid != null && !speakErr.isEmpty()) {
            onSystemTtsDone(pendingUid, true, false, speakErr);
        }
    }

    private static String speakWithReadyTtsLocked(String utteranceId, String text, String lang) {
        if (systemTts == null || systemTtsState != 2) {
            return "tts.system:ERR_NOT_READY:TextToSpeech engine is not ready";
        }
        try {
            if (lang != null && !lang.trim().isEmpty()) {
                Locale locale = Locale.forLanguageTag(lang.trim());
                if (!locale.getLanguage().isEmpty()
                        && systemTts.isLanguageAvailable(locale) >= TextToSpeech.LANG_AVAILABLE) {
                    systemTts.setLanguage(locale);
                }
            }
            activeUtteranceId = utteranceId;
            int rc = systemTts.speak(text, TextToSpeech.QUEUE_FLUSH, new Bundle(), utteranceId);
            if (rc != TextToSpeech.SUCCESS) {
                if (utteranceId.equals(activeUtteranceId)) {
                    activeUtteranceId = null;
                }
                return "tts.system:ERR_SPEAK_FAILED:TextToSpeech.speak returned " + rc;
            }
            return "";
        } catch (RuntimeException error) {
            if (utteranceId.equals(activeUtteranceId)) {
                activeUtteranceId = null;
            }
            return "tts.system:ERR_SPEAK_EXCEPTION:" + error;
        }
    }

    private static String formatTtsError(int errorCode) {
        final String code;
        switch (errorCode) {
            case TextToSpeech.ERROR_SYNTHESIS: code = "ERR_SYNTHESIS"; break;
            case TextToSpeech.ERROR_SERVICE: code = "ERR_SERVICE"; break;
            case TextToSpeech.ERROR_OUTPUT: code = "ERR_OUTPUT"; break;
            case TextToSpeech.ERROR_NETWORK: code = "ERR_NETWORK"; break;
            case TextToSpeech.ERROR_NETWORK_TIMEOUT: code = "ERR_NETWORK_TIMEOUT"; break;
            case TextToSpeech.ERROR_INVALID_REQUEST: code = "ERR_INVALID_REQUEST"; break;
            case TextToSpeech.ERROR_NOT_INSTALLED_YET: code = "ERR_NOT_INSTALLED_YET"; break;
            default: code = "ERR_TTS_ERROR_" + errorCode; break;
        }
        return "tts.system:" + code + ":TextToSpeech failed (error=" + errorCode + ")";
    }

    private static final class SystemTtsListener extends UtteranceProgressListener {
        @Override public void onStart(String utteranceId) {}

        @Override public void onRangeStart(String utteranceId, int start, int end, int frame) {
            if (utteranceId == null) return;
            int offset = Math.max(0, start);
            int length = Math.max(0, end - offset);
            onSystemTtsProgress(utteranceId, offset, length);
        }

        @Override public void onDone(String utteranceId) {
            finish(utteranceId, false, "");
        }

        @Override public void onStop(String utteranceId, boolean interrupted) {
            finish(utteranceId, true, "");
        }

        @Override public void onError(String utteranceId) {
            finish(utteranceId, true, formatTtsError(TextToSpeech.ERROR));
        }

        @Override public void onError(String utteranceId, int errorCode) {
            finish(utteranceId, true, formatTtsError(errorCode));
        }

        private void finish(String utteranceId, boolean cancelled, String errorReason) {
            if (utteranceId == null) return;
            final boolean stillSpeaking;
            synchronized (SYSTEM_TTS_LOCK) {
                if (utteranceId.equals(activeUtteranceId)) {
                    activeUtteranceId = null;
                }
                stillSpeaking = activeUtteranceId != null || pendingUtteranceId != null;
            }
            onSystemTtsDone(utteranceId, cancelled, stillSpeaking, errorReason);
        }
    }
}
