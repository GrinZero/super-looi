#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef void (*LooiSystemTtsProgressCallback)(
    void *ctx,
    const char *utterance_id,
    uint32_t char_offset,
    uint32_t char_length);

typedef void (*LooiSystemTtsDoneCallback)(
    void *ctx,
    const char *utterance_id,
    uint8_t cancelled);

@interface LooiSpeechUtterance : AVSpeechUtterance
@property (nonatomic, copy) NSString *looiUtteranceId;
@end

@implementation LooiSpeechUtterance
@end

@interface LooiSystemTtsSession : NSObject <AVSpeechSynthesizerDelegate>
@property (nonatomic, strong) AVSpeechSynthesizer *synthesizer;
@property (nonatomic, strong) NSObject *lockToken;
@property (nonatomic, assign) BOOL active;
@property (nonatomic, assign) void *ctx;
@property (nonatomic, assign) LooiSystemTtsProgressCallback onProgress;
@property (nonatomic, assign) LooiSystemTtsDoneCallback onDone;
@end

@implementation LooiSystemTtsSession

- (AVSpeechSynthesizer *)ensureSynthesizer {
    if (!self.synthesizer) {
        AVSpeechSynthesizer *synth = [AVSpeechSynthesizer new];
        if ([synth respondsToSelector:@selector(setUsesApplicationAudioSession:)]) {
            synth.usesApplicationAudioSession = YES;
        }
        synth.delegate = self;
        self.synthesizer = synth;
    }
    return self.synthesizer;
}

- (void)speechSynthesizer:(AVSpeechSynthesizer *)synthesizer
    willSpeakRangeOfSpeechString:(NSRange)characterRange
                       utterance:(AVSpeechUtterance *)utterance {
    (void)synthesizer;
    if (![utterance isKindOfClass:[LooiSpeechUtterance class]]) return;
    NSString *uid = ((LooiSpeechUtterance *)utterance).looiUtteranceId ?: @"";
    @synchronized(self.lockToken) {
        if (!self.active || !self.onProgress) return;
        self.onProgress(
            self.ctx,
            uid.UTF8String ?: "",
            (uint32_t)characterRange.location,
            (uint32_t)characterRange.length);
    }
}

- (void)speechSynthesizer:(AVSpeechSynthesizer *)synthesizer
    didFinishSpeechUtterance:(AVSpeechUtterance *)utterance {
    (void)synthesizer;
    if (![utterance isKindOfClass:[LooiSpeechUtterance class]]) return;
    NSString *uid = ((LooiSpeechUtterance *)utterance).looiUtteranceId ?: @"";
    @synchronized(self.lockToken) {
        if (!self.active || !self.onDone) return;
        self.onDone(self.ctx, uid.UTF8String ?: "", 0);
    }
}

- (void)speechSynthesizer:(AVSpeechSynthesizer *)synthesizer
    didCancelSpeechUtterance:(AVSpeechUtterance *)utterance {
    (void)synthesizer;
    if (![utterance isKindOfClass:[LooiSpeechUtterance class]]) return;
    NSString *uid = ((LooiSpeechUtterance *)utterance).looiUtteranceId ?: @"";
    @synchronized(self.lockToken) {
        if (!self.active || !self.onDone) return;
        self.onDone(self.ctx, uid.UTF8String ?: "", 1);
    }
}

@end

static void looi_run_on_main(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_async(dispatch_get_main_queue(), block);
    }
}

void *looi_system_tts_create(
    void *ctx,
    LooiSystemTtsProgressCallback on_progress,
    LooiSystemTtsDoneCallback on_done) {
    @autoreleasepool {
        LooiSystemTtsSession *session = [LooiSystemTtsSession new];
        session.lockToken = [NSObject new];
        session.active = YES;
        session.ctx = ctx;
        session.onProgress = on_progress;
        session.onDone = on_done;
        looi_run_on_main(^{
            @synchronized(session.lockToken) {
                if (session.active) {
                    [session ensureSynthesizer];
                }
            }
        });
        return (__bridge_retained void *)session;
    }
}

int32_t looi_system_tts_speak(
    void *handle,
    const char *utterance_id,
    const char *text,
    const char *lang) {
    if (!handle || !utterance_id || !text) return -1;
    @autoreleasepool {
        LooiSystemTtsSession *session = (__bridge LooiSystemTtsSession *)handle;
        NSString *uid = [NSString stringWithUTF8String:utterance_id] ?: @"";
        NSString *body = [NSString stringWithUTF8String:text] ?: @"";
        NSString *langStr = lang ? ([NSString stringWithUTF8String:lang] ?: @"") : @"";
        NSString *trimmed = [body stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (trimmed.length == 0) {
            @synchronized(session.lockToken) {
                if (session.active && session.onDone) {
                    session.onDone(session.ctx, uid.UTF8String ?: "", 0);
                }
            }
            return 0;
        }
        @synchronized(session.lockToken) {
            if (!session.active) return -2;
        }
        LooiSpeechUtterance *utterance = [[LooiSpeechUtterance alloc] initWithString:body];
        utterance.looiUtteranceId = uid;
        if (langStr.length > 0) {
            AVSpeechSynthesisVoice *voice = [AVSpeechSynthesisVoice voiceWithLanguage:langStr];
            if (voice) {
                utterance.voice = voice;
            }
        }
        looi_run_on_main(^{
            @synchronized(session.lockToken) {
                if (!session.active) return;
                AVSpeechSynthesizer *synth = [session ensureSynthesizer];
                if (synth.isSpeaking) {
                    [synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
                }
                [synth speakUtterance:utterance];
            }
        });
        return 0;
    }
}

void looi_system_tts_stop(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        LooiSystemTtsSession *session = (__bridge LooiSystemTtsSession *)handle;
        looi_run_on_main(^{
            @synchronized(session.lockToken) {
                if (!session.active || !session.synthesizer) return;
                [session.synthesizer stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
            }
        });
    }
}

void looi_system_tts_destroy(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        LooiSystemTtsSession *session = CFBridgingRelease(handle);
        @synchronized(session.lockToken) {
            session.active = NO;
            session.onProgress = NULL;
            session.onDone = NULL;
            session.ctx = NULL;
        }
        looi_run_on_main(^{
            AVSpeechSynthesizer *synth = session.synthesizer;
            if (synth) {
                if (synth.isSpeaking) {
                    [synth stopSpeakingAtBoundary:AVSpeechBoundaryImmediate];
                }
                synth.delegate = nil;
                session.synthesizer = nil;
            }
        });
    }
}

static const void *kLooiGainGenKey = &kLooiGainGenKey;
static dispatch_queue_t looi_gain_queue(void) {
    static dispatch_queue_t queue = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        queue = dispatch_queue_create("com.superlooi.nsh.gain-ramp", DISPATCH_QUEUE_SERIAL);
    });
    return queue;
}

void looi_player_set_gain(void *player_ptr, float target_gain, uint32_t ramp_ms) {
    if (!player_ptr) return;
    @autoreleasepool {
        AVAudioPlayerNode *player = (__bridge AVAudioPlayerNode *)player_ptr;
        float clamped = fmaxf(0.0f, fminf(2.0f, target_gain));
        uint64_t next_gen = 0;
        @synchronized(player) {
            NSNumber *prev = objc_getAssociatedObject(player, kLooiGainGenKey);
            next_gen = prev.unsignedLongLongValue + 1ULL;
            objc_setAssociatedObject(player, kLooiGainGenKey, @(next_gen), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        float start = player.volume;
        if (ramp_ms == 0 || fabsf(clamped - start) < 1e-4f) {
            player.volume = clamped;
            return;
        }
        uint32_t steps = ramp_ms < 5 ? 1 : (ramp_ms / 5);
        __weak AVAudioPlayerNode *weakPlayer = player;
        __block dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, looi_gain_queue());
        dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 5 * NSEC_PER_MSEC, 1 * NSEC_PER_MSEC);
        __block uint32_t step = 0;
        dispatch_source_set_event_handler(timer, ^{
            AVAudioPlayerNode *strong = weakPlayer;
            if (!strong) {
                dispatch_source_cancel(timer);
                timer = nil;
                return;
            }
            @synchronized(strong) {
                NSNumber *cur = objc_getAssociatedObject(strong, kLooiGainGenKey);
                if (cur.unsignedLongLongValue != next_gen) {
                    dispatch_source_cancel(timer);
                    timer = nil;
                    return;
                }
                step += 1;
                float t = step >= steps ? 1.0f : ((float)step / (float)steps);
                strong.volume = start + (clamped - start) * t;
                if (step >= steps) {
                    dispatch_source_cancel(timer);
                    timer = nil;
                }
            }
        });
        dispatch_resume(timer);
    }
}
