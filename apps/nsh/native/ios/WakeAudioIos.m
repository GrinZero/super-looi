#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#include <stdlib.h>
#include <string.h>

static char *DupJson(NSDictionary *dict) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:0 error:&err];
    if (!data) {
        return strdup("{\"ok\":false,\"doaAvailable\":false,\"degradeCode\":\"ERR_JSON_SERIALIZE\",\"degradeReason\":\"JSON encode failed\"}");
    }
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return strdup(str ? str.UTF8String : "{}");
}

static UIInterfaceOrientation ReadLandscapeOrientation(void) {
    __block UIInterfaceOrientation found = UIInterfaceOrientationLandscapeRight;
    void (^readBlock)(void) = ^{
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
    };
    if (NSThread.isMainThread) {
        readBlock();
    } else {
        dispatch_sync(dispatch_get_main_queue(), readBlock);
    }
    return found;
}

void looi_wake_audio_free_cstr(char *ptr) {
    if (ptr) free(ptr);
}

int32_t looi_wake_audio_orientation_sign(void) {
    @autoreleasepool {
        UIInterfaceOrientation io = ReadLandscapeOrientation();
        return io == UIInterfaceOrientationLandscapeRight ? -1 : 1;
    }
}

char *looi_wake_audio_configure_stereo(BOOL stereoPreferred) {
    @autoreleasepool {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        AVAudioSessionCategoryOptions opts = AVAudioSessionCategoryOptionDefaultToSpeaker;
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

            UIInterfaceOrientation io = ReadLandscapeOrientation();
            if (@available(iOS 14.0, *)) {
                AVAudioStereoOrientation stereoOrient = (io == UIInterfaceOrientationLandscapeLeft)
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

        UIInterfaceOrientation io = ReadLandscapeOrientation();
        return DupJson(@{
            @"ok": @YES,
            @"doaAvailable": @(doaAvailable),
            @"orientationSign": @(io == UIInterfaceOrientationLandscapeRight ? -1 : 1),
            @"route": routePort,
            @"degradeCode": degradeCode,
            @"degradeReason": degradeReason,
        });
    }
}
