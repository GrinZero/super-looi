package com.superlooi.nsh;

import android.app.Application;
import android.content.Context;
import android.media.AudioAttributes;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import java.util.Locale;

import static com.superlooi.nsh.SuperLooiApplication.onSystemTtsDone;
import static com.superlooi.nsh.SuperLooiApplication.onSystemTtsProgress;

final class SystemTtsBridge {
    private static final Object SYSTEM_TTS_LOCK = new Object();
    private static TextToSpeech systemTts;
    private static int systemTtsState;
    private static int systemTtsInitStatus;
    private static String activeUtteranceId;
    private static String pendingUtteranceId;
    private static String pendingText;
    private static String pendingLang;
    private static long systemTtsGeneration;
    public static String systemTtsSpeak(String utteranceId, String text, String lang) {
        final SuperLooiApplication app = SuperLooiApplication.appContext();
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
