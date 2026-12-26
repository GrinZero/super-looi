#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

static atomic_int g_cached_orientation_sign = -1;

static char *DupJson(NSDictionary *dict) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (!data) {
        return strdup("{\"ok\":false,\"doaAvailable\":false,\"degradeCode\":\"ERR_JSON_SERIALIZE\",\"degradeReason\":\"JSON encode failed\"}");
    }
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return strdup(str ? str.UTF8String : "{}");
}

static UIInterfaceOrientation ReadLandscapeOrientationOnMainThread(void) {
    UIInterfaceOrientation found = UIInterfaceOrientationLandscapeRight;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:UIWindowScene.class]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        UIInterfaceOrientation io;
        if (@available(iOS 26.0, *)) {
            io = ws.effectiveGeometry.interfaceOrientation;
        } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            io = ws.interfaceOrientation;
#pragma clang diagnostic pop
        }
        if (io == UIInterfaceOrientationLandscapeLeft || io == UIInterfaceOrientationLandscapeRight) {
            found = io;
            if (ws.activationState == UISceneActivationStateForegroundActive) break;
        }
    }
    return found;
}

static void UpdateCachedOrientationOnMainThread(void) {
    UIInterfaceOrientation io = ReadLandscapeOrientationOnMainThread();
    int sign = (io == UIInterfaceOrientationLandscapeRight) ? -1 : 1;
    atomic_store_explicit(&g_cached_orientation_sign, sign, memory_order_release);
}

static void EnsureOrientationObserversOnMainThread(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        [[UIDevice currentDevice] beginGeneratingDeviceOrientationNotifications];
        NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
        NSOperationQueue *mainQueue = [NSOperationQueue mainQueue];
        NSArray<NSNotificationName> *names = @[
            UIDeviceOrientationDidChangeNotification,
            UIApplicationDidBecomeActiveNotification,
            UISceneDidActivateNotification,
        ];
        for (NSNotificationName name in names) {
            [center addObserverForName:name
                                object:nil
                                 queue:mainQueue
                            usingBlock:^(__unused NSNotification *note) {
                                UpdateCachedOrientationOnMainThread();
                            }];
        }
    });
    UpdateCachedOrientationOnMainThread();
}

static void ScheduleOrientationCacheRefresh(void) {
    if (NSThread.isMainThread) {
        EnsureOrientationObserversOnMainThread();
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            EnsureOrientationObserversOnMainThread();
        });
    }
}

void looi_wake_audio_free_cstr(char *ptr) {
    if (ptr) free(ptr);
}

int32_t looi_wake_audio_orientation_sign(void) {
    return (int32_t)atomic_load_explicit(&g_cached_orientation_sign, memory_order_acquire);
}

void looi_wake_audio_reset_mono(void) {
    @autoreleasepool {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        [session setPreferredInputNumberOfChannels:1 error:nil];
        if (@available(iOS 14.0, *)) {
            [session setPreferredInputOrientation:AVAudioStereoOrientationNone error:nil];
        }
        for (AVAudioSessionPortDescription *port in session.availableInputs ?: @[]) {
            if ([port.portType isEqualToString:AVAudioSessionPortBuiltInMic]) {
                if (@available(iOS 14.0, *)) {
                    for (AVAudioSessionDataSourceDescription *ds in port.dataSources ?: @[]) {
                        [ds setPreferredPolarPattern:nil error:nil];
                    }
                }
                [port setPreferredDataSource:nil error:nil];
            }
        }
        [session setPreferredInput:nil error:nil];
    }
}

char *looi_wake_audio_configure_stereo(BOOL stereoPreferred) {
    @autoreleasepool {
        ScheduleOrientationCacheRefresh();

        AVAudioSession *session = [AVAudioSession sharedInstance];
        AVAudioSessionCategoryOptions opts = AVAudioSessionCategoryOptionDefaultToSpeaker |
                                             AVAudioSessionCategoryOptionMixWithOthers;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        opts |= AVAudioSessionCategoryOptionAllowBluetooth;
#pragma clang diagnostic pop

        NSError *err = nil;
        if (![session setCategory:AVAudioSessionCategoryPlayAndRecord
                             mode:AVAudioSessionModeDefault
                          options:opts
                            error:&err]) {
            return DupJson(@{
                @"ok": @NO,
                @"doaAvailable": @NO,
                @"degradeCode": [NSString stringWithFormat:@"ERR_AVAUDIO_%ld", (long)err.code],
                @"degradeReason": err.localizedDescription ?: @"setCategory failed",
            });
        }
        [session setPreferredSampleRate:48000.0 error:nil];
        [session setPreferredInputNumberOfChannels:(stereoPreferred ? 2 : 1) error:nil];

        BOOL doaAvailable = stereoPreferred;
        NSString *degradeCode = @"";
        NSString *degradeReason = @"";

        if (stereoPreferred) {
            AVAudioSessionPortDescription *builtIn = nil;
            for (AVAudioSessionPortDescription *port in session.availableInputs ?: @[]) {
                if ([port.portType isEqualToString:AVAudioSessionPortBuiltInMic]) {
                    builtIn = port;
                    break;
                }
            }
            if (builtIn) {
                if (@available(iOS 14.0, *)) {
                    AVAudioSessionDataSourceDescription *stereoDs = nil;
                    for (AVAudioSessionDataSourceDescription *ds in builtIn.dataSources ?: @[]) {
                        if ([ds.supportedPolarPatterns containsObject:AVAudioSessionPolarPatternStereo]) {
                            stereoDs = ds;
                            break;
                        }
                    }
                    if (stereoDs) {
                        err = nil;
                        if (![stereoDs setPreferredPolarPattern:AVAudioSessionPolarPatternStereo error:&err]) {
                            doaAvailable = NO;
                            degradeCode = [NSString stringWithFormat:@"ERR_POLAR_SET_%ld", (long)err.code];
                            degradeReason = err.localizedDescription ?: @"Failed to set PolarPatternStereo";
                        } else if (![builtIn setPreferredDataSource:stereoDs error:&err]) {
                            doaAvailable = NO;
                            degradeCode = [NSString stringWithFormat:@"ERR_DATASOURCE_SET_%ld", (long)err.code];
                            degradeReason = err.localizedDescription ?: @"Failed to set stereo dataSource";
                        }
                    } else {
                        doaAvailable = NO;
                        degradeCode = @"ERR_STEREO_POLAR_UNSUPPORTED";
                        degradeReason = @"BuiltInMic lacks AVAudioSessionPolarPatternStereo";
                    }
                } else {
                    doaAvailable = NO;
                    degradeCode = @"ERR_IOS_TOO_OLD";
                    degradeReason = @"Stereo polar pattern requires iOS 14+";
                }
                [session setPreferredInput:builtIn error:nil];
            } else {
                doaAvailable = NO;
                degradeCode = @"ERR_BUILTIN_MIC_MISSING";
                degradeReason = @"AVAudioSessionPortBuiltInMic not available";
            }

            int32_t cachedSign = looi_wake_audio_orientation_sign();
            if (@available(iOS 14.0, *)) {
                AVAudioStereoOrientation stereoOrient = (cachedSign > 0)
                    ? AVAudioStereoOrientationLandscapeLeft
                    : AVAudioStereoOrientationLandscapeRight;
                err = nil;
                if (![session setPreferredInputOrientation:stereoOrient error:&err] && doaAvailable) {
                    doaAvailable = NO;
                    degradeCode = [NSString stringWithFormat:@"ERR_INPUT_ORIENT_%ld", (long)err.code];
                    degradeReason = err.localizedDescription ?: @"setPreferredInputOrientation failed";
                }
            }
        }

        err = nil;
        if (![session setActive:YES error:&err]) {
            return DupJson(@{
                @"ok": @NO,
                @"doaAvailable": @NO,
                @"degradeCode": [NSString stringWithFormat:@"ERR_AVAUDIO_%ld", (long)err.code],
                @"degradeReason": err.localizedDescription ?: @"setActive failed",
            });
        }

        AVAudioSessionPortDescription *activeIn = session.currentRoute.inputs.firstObject;
        NSString *routePort = activeIn ? (activeIn.portType ?: @"unknown") : @"none";
        if (doaAvailable && activeIn && ![activeIn.portType isEqualToString:AVAudioSessionPortBuiltInMic]) {
            doaAvailable = NO;
            degradeCode = @"ERR_NON_BUILTIN_INPUT_ROUTE";
            degradeReason = [NSString stringWithFormat:@"Active input route is %@ (%@)", routePort, activeIn.portName ?: @""];
        }

        int32_t finalSign = looi_wake_audio_orientation_sign();
        return DupJson(@{
            @"ok": @YES,
            @"doaAvailable": @(doaAvailable),
            @"orientationSign": @(finalSign),
            @"route": routePort,
            @"degradeCode": degradeCode,
            @"degradeReason": degradeReason,
        });
    }
}
