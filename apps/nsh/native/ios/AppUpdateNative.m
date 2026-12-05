#import <Foundation/Foundation.h>
#include <stdlib.h>
#include <string.h>

char *looi_app_update_bundle_version_json(void) {
    @autoreleasepool {
        NSDictionary *info = [[NSBundle mainBundle] infoDictionary];
        NSString *version = [info objectForKey:@"CFBundleShortVersionString"];
        NSString *buildRaw = [info objectForKey:@"CFBundleVersion"];
        long long buildNum = [buildRaw longLongValue];
        if (buildNum < 1) {
            buildNum = 1;
        }
        NSDictionary *payload = @{
            @"version": [version isKindOfClass:[NSString class]] ? version : @"",
            @"build": @(buildNum)
        };
        NSError *error = nil;
        NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&error];
        if (!data || error) {
            return NULL;
        }
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (!json) {
            return NULL;
        }
        return strdup([json UTF8String]);
    }
}

void looi_app_update_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
