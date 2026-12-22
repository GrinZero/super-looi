#import <EventKit/EventKit.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static int32_t LooiCalendarMapAuthStatus(EKAuthorizationStatus status);

static NSRecursiveLock *LooiCalendarLock(void) {
    static NSRecursiveLock *lock = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        lock = [NSRecursiveLock new];
    });
    return lock;
}

static EKEventStore *gLooiCalendarStore = nil;
static int32_t gLooiCalendarLastResetStatus = -1;
static id gLooiCalendarStoreObserver = nil;
static BOOL gLooiCalendarObservingDesired = NO;
static uint64_t gLooiCalendarChangeCount = 0;
static int64_t gLooiCalendarLastSelfWriteMs = 0;
static const int64_t kLooiCalendarSelfWriteIgnoreMs = 1200;

static int64_t LooiCalendarMonotonicNowMs(void) {
    return (int64_t)(NSProcessInfo.processInfo.systemUptime * 1000.0);
}

static void LooiCalendarMarkSelfWriteLocked(void) {
    gLooiCalendarLastSelfWriteMs = LooiCalendarMonotonicNowMs();
}

static void LooiCalendarRemoveObserverLocked(void) {
    if (gLooiCalendarStoreObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:gLooiCalendarStoreObserver];
        gLooiCalendarStoreObserver = nil;
    }
}

static void LooiCalendarAttachObserverLocked(EKEventStore *store) {
    if (!gLooiCalendarObservingDesired || !store || gLooiCalendarStoreObserver) return;
    int32_t status = LooiCalendarMapAuthStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
    if (status != 1) return;
    gLooiCalendarStoreObserver = [NSNotificationCenter.defaultCenter
        addObserverForName:EKEventStoreChangedNotification
        object:store
        queue:nil
        usingBlock:^(NSNotification * _Nonnull note) {
            (void)note;
            NSRecursiveLock *lock = LooiCalendarLock();
            [lock lock];
            @try {
                if (!gLooiCalendarObservingDesired) return;
                int64_t nowMs = LooiCalendarMonotonicNowMs();
                if (gLooiCalendarLastSelfWriteMs > 0 && nowMs - gLooiCalendarLastSelfWriteMs < kLooiCalendarSelfWriteIgnoreMs) {
                    return;
                }
                gLooiCalendarChangeCount += 1;
            } @finally {
                [lock unlock];
            }
        }];
}

static EKEventStore *LooiCalendarStore(void) {
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        if (!gLooiCalendarStore) {
            gLooiCalendarStore = [EKEventStore new];
            gLooiCalendarLastResetStatus = LooiCalendarMapAuthStatus(
                [EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]
            );
        }
        LooiCalendarAttachObserverLocked(gLooiCalendarStore);
        return gLooiCalendarStore;
    } @finally {
        [lock unlock];
    }
}

static void LooiCalendarSyncStoreResetLocked(EKEventStore *store, int32_t status) {
    if (!store) return;
    if ((status == 1 || status == 2) && gLooiCalendarLastResetStatus != status) {
        [store reset];
        gLooiCalendarLastResetStatus = status;
    } else if (status != 1 && status != 2) {
        gLooiCalendarLastResetStatus = status;
    }
    if (status == 1) {
        LooiCalendarAttachObserverLocked(store);
    } else {
        LooiCalendarRemoveObserverLocked();
    }
}

static char *LooiCalendarDupCString(NSString *text) {
    const char *utf8 = text ? text.UTF8String : "";
    if (!utf8) utf8 = "";
    size_t len = strlen(utf8);
    char *copy = (char *)malloc(len + 1);
    if (copy) memcpy(copy, utf8, len + 1);
    return copy;
}

static void LooiCalendarSetError(char **errorOut, NSString *code, NSError *error, NSString *fallback) {
    if (!errorOut) return;
    NSString *msg = error
        ? [NSString stringWithFormat:@"%@: code=%ld %@", code, (long)error.code, error.localizedDescription ?: fallback]
        : [NSString stringWithFormat:@"%@: %@", code, fallback];
    *errorOut = LooiCalendarDupCString(msg);
}

static char *LooiCalendarSerializeJson(id obj, char **errorOut) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
    if (!data || err) {
        LooiCalendarSetError(errorOut, @"ERR_IOS_CALENDAR_SERIALIZE", err, @"Failed to serialize JSON");
        return NULL;
    }
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return LooiCalendarDupCString(str ?: @"null");
}

static NSDictionary *LooiCalendarParseJsonObject(const char *jsonStr, char **errorOut) {
    if (!jsonStr) {
        LooiCalendarSetError(errorOut, @"ERR_IOS_CALENDAR_JSON", nil, @"Empty JSON input");
        return nil;
    }
    NSString *raw = [NSString stringWithUTF8String:jsonStr];
    NSData *data = raw ? [raw dataUsingEncoding:NSUTF8StringEncoding] : nil;
    if (!data) {
        LooiCalendarSetError(errorOut, @"ERR_IOS_CALENDAR_JSON", nil, @"Invalid UTF-8 JSON input");
        return nil;
    }
    NSError *err = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
    if (![parsed isKindOfClass:[NSDictionary class]] || err) {
        LooiCalendarSetError(errorOut, @"ERR_IOS_CALENDAR_JSON", err, @"Expected JSON object");
        return nil;
    }
    return (NSDictionary *)parsed;
}

static int32_t LooiCalendarMapAuthStatus(EKAuthorizationStatus status) {
    if (@available(iOS 17.0, *)) {
        switch (status) {
            case EKAuthorizationStatusFullAccess: return 1;
            case EKAuthorizationStatusWriteOnly: return 2;
            case EKAuthorizationStatusDenied:
            case EKAuthorizationStatusRestricted: return 3;
            case EKAuthorizationStatusNotDetermined: return 0;
        }
    }
    switch (status) {
        case EKAuthorizationStatusAuthorized: return 1;
        case EKAuthorizationStatusDenied:
        case EKAuthorizationStatusRestricted: return 3;
        case EKAuthorizationStatusNotDetermined:
        default: return 0;
    }
}

static NSString *LooiCalendarHexFromCGColor(CGColorRef cgColor) {
    if (!cgColor) return nil;
    UIColor *color = [UIColor colorWithCGColor:cgColor];
    CGFloat r = 0, g = 0, b = 0, a = 0;
    if (![color getRed:&r green:&g blue:&b alpha:&a]) return nil;
    return [NSString stringWithFormat:@"#%02X%02X%02X",
        (int)llround(r * 255.0), (int)llround(g * 255.0), (int)llround(b * 255.0)];
}

static NSString *LooiCalendarMapAttendeeStatus(EKParticipantStatus status) {
    switch (status) {
        case EKParticipantStatusAccepted: return @"accepted";
        case EKParticipantStatusDeclined: return @"declined";
        case EKParticipantStatusTentative: return @"tentative";
        default: return @"needs_action";
    }
}

static NSDictionary *LooiCalendarEventDict(EKEvent *ev) {
    NSMutableDictionary *dict = [NSMutableDictionary new];
    dict[@"id"] = ev.eventIdentifier ?: @"";
    dict[@"calendarId"] = ev.calendar.calendarIdentifier ?: @"";
    dict[@"title"] = ev.title ?: @"(无标题)";
    if (ev.notes.length > 0) dict[@"description"] = ev.notes;
    if (ev.location.length > 0) dict[@"location"] = ev.location;
    dict[@"startMs"] = @((int64_t)llround(ev.startDate.timeIntervalSince1970 * 1000.0));
    dict[@"endMs"] = @((int64_t)llround(ev.endDate.timeIntervalSince1970 * 1000.0));
    dict[@"allDay"] = @(ev.allDay);
    if (ev.timeZone.name.length > 0) dict[@"timeZone"] = ev.timeZone.name;
    if (ev.URL.absoluteString.length > 0) dict[@"url"] = ev.URL.absoluteString;
    if (ev.occurrenceDate) {
        dict[@"occurrenceStartMs"] = @((int64_t)llround(ev.occurrenceDate.timeIntervalSince1970 * 1000.0));
    }
    if (ev.status == EKEventStatusTentative) dict[@"status"] = @"tentative";
    else if (ev.status == EKEventStatusCanceled) dict[@"status"] = @"cancelled";
    else dict[@"status"] = @"confirmed";
    if (ev.organizer.name.length > 0) dict[@"organizer"] = ev.organizer.name;
    if (ev.attendees.count > 0) {
        NSMutableArray *list = [NSMutableArray arrayWithCapacity:ev.attendees.count];
        for (EKParticipant *p in ev.attendees) {
            NSMutableDictionary *item = [NSMutableDictionary new];
            if (p.name.length > 0) item[@"name"] = p.name;
            NSString *rawUrl = p.URL.absoluteString ?: @"";
            if ([rawUrl.lowercaseString hasPrefix:@"mailto:"]) {
                item[@"email"] = [rawUrl substringFromIndex:7];
            }
            item[@"status"] = LooiCalendarMapAttendeeStatus(p.participantStatus);
            if (p.isCurrentUser) {
                item[@"isSelf"] = @YES;
                dict[@"myRsvp"] = item[@"status"];
            }
            [list addObject:item];
        }
        dict[@"attendees"] = list;
    }
    return dict;
}

void looi_calendar_free_string(char *ptr) {
    if (ptr) free(ptr);
}

void looi_calendar_set_observing(int32_t enabled) {
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        gLooiCalendarObservingDesired = enabled != 0;
        if (!gLooiCalendarObservingDesired) {
            LooiCalendarRemoveObserverLocked();
            gLooiCalendarChangeCount = 0;
            return;
        }
        if (!NSBundle.mainBundle.bundleIdentifier.length) return;
        int32_t status = LooiCalendarMapAuthStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
        if (status == 1) {
            EKEventStore *store = LooiCalendarStore();
            LooiCalendarAttachObserverLocked(store);
        }
    } @finally {
        [lock unlock];
    }
}

uint64_t looi_calendar_take_change_count(void) {
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        uint64_t count = gLooiCalendarChangeCount;
        gLooiCalendarChangeCount = 0;
        return count;
    } @finally {
        [lock unlock];
    }
}

int32_t looi_calendar_permission_status(void) {
    if (!NSBundle.mainBundle.bundleIdentifier.length) return 4;
    int32_t status = LooiCalendarMapAuthStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        if (gLooiCalendarStore) {
            LooiCalendarSyncStoreResetLocked(gLooiCalendarStore, status);
        }
    } @finally {
        [lock unlock];
    }
    return status;
}

int32_t looi_calendar_request_permission(char **error_out) {
    if (!NSBundle.mainBundle.bundleIdentifier.length) return 4;
    int32_t current = looi_calendar_permission_status();
    if (current == 1 || current == 3) return current;

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSError *authError = nil;
    EKEventStore *store = LooiCalendarStore();
    if (@available(iOS 17.0, *)) {
        [store requestFullAccessToEventsWithCompletion:^(BOOL granted, NSError * _Nullable error) {
            (void)granted;
            authError = error;
            dispatch_semaphore_signal(sem);
        }];
    } else {
        [store requestAccessToEntityType:EKEntityTypeEvent completion:^(BOOL granted, NSError * _Nullable error) {
            (void)granted;
            authError = error;
            dispatch_semaphore_signal(sem);
        }];
    }
    if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)) != 0) {
        LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_TIMEOUT", nil, @"Calendar authorization timed out");
        return -1;
    }
    if (authError) {
        LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_PERMISSION", authError, @"Calendar authorization failed");
        return -1;
    }
    int32_t nextStatus = looi_calendar_permission_status();
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        LooiCalendarSyncStoreResetLocked(store, nextStatus);
    } @finally {
        [lock unlock];
    }
    return nextStatus;
}

int32_t looi_calendar_open_settings(void) {
    if (!NSBundle.mainBundle.bundleIdentifier.length) return 0;
    NSURL *url = [NSURL URLWithString:UIApplicationOpenSettingsURLString];
    if (!url) return 0;
    dispatch_block_t openBlock = ^{
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
    };
    if (NSThread.isMainThread) {
        openBlock();
    } else {
        dispatch_async(dispatch_get_main_queue(), openBlock);
    }
    return 1;
}

static BOOL LooiCalendarEnsureReadPermissionLocked(EKEventStore *store, char **errorOut) {
    int32_t status = LooiCalendarMapAuthStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
    LooiCalendarSyncStoreResetLocked(store, status);
    if (status == 1) return YES;
    LooiCalendarSetError(errorOut, @"ERR_SYSTEM_CALENDAR_PERMISSION_DENIED", nil, @"System calendar full access is not granted");
    return NO;
}

char *looi_calendar_list_calendars(char **error_out) {
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        EKEventStore *store = LooiCalendarStore();
        if (!LooiCalendarEnsureReadPermissionLocked(store, error_out)) return NULL;
        EKCalendar *defaultCal = store.defaultCalendarForNewEvents;
        NSArray<EKCalendar *> *cals = [store calendarsForEntityType:EKEntityTypeEvent];
        NSMutableArray *result = [NSMutableArray arrayWithCapacity:cals.count];
        for (EKCalendar *cal in cals) {
            NSMutableDictionary *item = [NSMutableDictionary new];
            item[@"id"] = cal.calendarIdentifier ?: @"";
            item[@"title"] = cal.title ?: @"Calendar";
            if (cal.source.title.length > 0) item[@"accountName"] = cal.source.title;
            item[@"accountType"] = @(cal.source.sourceType).stringValue;
            NSString *hex = LooiCalendarHexFromCGColor(cal.CGColor);
            if (hex) item[@"color"] = hex;
            item[@"readOnly"] = @(!cal.allowsContentModifications);
            if (defaultCal && [cal.calendarIdentifier isEqualToString:defaultCal.calendarIdentifier]) {
                item[@"isPrimary"] = @YES;
            }
            [result addObject:item];
        }
        return LooiCalendarSerializeJson(result, error_out);
    } @finally {
        [lock unlock];
    }
}

char *looi_calendar_list_events(const char *query_json, char **error_out) {
    NSDictionary *query = LooiCalendarParseJsonObject(query_json, error_out);
    if (!query) return NULL;
    double startMs = [query[@"startMs"] doubleValue];
    double endMs = [query[@"endMs"] doubleValue];
    NSDate *startDate = [NSDate dateWithTimeIntervalSince1970:startMs / 1000.0];
    NSDate *endDate = [NSDate dateWithTimeIntervalSince1970:endMs / 1000.0];

    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        EKEventStore *store = LooiCalendarStore();
        if (!LooiCalendarEnsureReadPermissionLocked(store, error_out)) return NULL;
        NSArray *calIds = [query[@"calendarIds"] isKindOfClass:[NSArray class]] ? query[@"calendarIds"] : nil;
        NSArray<EKCalendar *> *calendars = nil;
        if (calIds != nil) {
            if (calIds.count == 0) return LooiCalendarDupCString(@"[]");
            NSSet *wanted = [NSSet setWithArray:calIds];
            NSMutableArray *filtered = [NSMutableArray new];
            for (EKCalendar *cal in [store calendarsForEntityType:EKEntityTypeEvent]) {
                if ([wanted containsObject:cal.calendarIdentifier]) [filtered addObject:cal];
            }
            if (filtered.count == 0) return LooiCalendarDupCString(@"[]");
            calendars = filtered;
        }

        NSPredicate *predicate = [store predicateForEventsWithStartDate:startDate endDate:endDate calendars:calendars];
        NSArray<EKEvent *> *events = [store eventsMatchingPredicate:predicate];
        NSMutableArray *result = [NSMutableArray arrayWithCapacity:events.count];
        for (EKEvent *ev in events) {
            [result addObject:LooiCalendarEventDict(ev)];
        }
        return LooiCalendarSerializeJson(result, error_out);
    } @finally {
        [lock unlock];
    }
}

static BOOL LooiCalendarApplyFields(EKEvent *ev, NSDictionary *input, EKEventStore *store, char **errorOut) {
    if ([input[@"calendarId"] isKindOfClass:[NSString class]]) {
        NSString *calId = input[@"calendarId"];
        if (calId.length > 0) {
            EKCalendar *target = [store calendarWithIdentifier:calId];
            if (!target) {
                LooiCalendarSetError(errorOut, @"ERR_IOS_CALENDAR_NOT_FOUND", nil, @"Target system calendar not found");
                return NO;
            }
            ev.calendar = target;
        }
    }
    if (!ev.calendar) ev.calendar = store.defaultCalendarForNewEvents;
    if ([input[@"title"] isKindOfClass:[NSString class]]) ev.title = input[@"title"];
    if ([input[@"description"] isKindOfClass:[NSString class]]) ev.notes = input[@"description"];
    if ([input[@"location"] isKindOfClass:[NSString class]]) ev.location = input[@"location"];
    if ([input[@"allDay"] isKindOfClass:[NSNumber class]]) ev.allDay = [input[@"allDay"] boolValue];
    if ([input[@"startMs"] isKindOfClass:[NSNumber class]]) {
        ev.startDate = [NSDate dateWithTimeIntervalSince1970:[input[@"startMs"] doubleValue] / 1000.0];
    }
    if ([input[@"endMs"] isKindOfClass:[NSNumber class]]) {
        ev.endDate = [NSDate dateWithTimeIntervalSince1970:[input[@"endMs"] doubleValue] / 1000.0];
    }
    if ([input[@"timeZone"] isKindOfClass:[NSString class]]) {
        NSTimeZone *tz = [NSTimeZone timeZoneWithName:input[@"timeZone"]];
        if (tz) ev.timeZone = tz;
    }
    if ([input[@"url"] isKindOfClass:[NSString class]]) {
        NSURL *u = [NSURL URLWithString:input[@"url"]];
        if (u) ev.URL = u;
    }
    return YES;
}

static BOOL LooiCalendarEnsureWritePermissionLocked(EKEventStore *store, char **errorOut) {
    int32_t perm = LooiCalendarMapAuthStatus([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]);
    LooiCalendarSyncStoreResetLocked(store, perm);
    if (perm == 1 || perm == 2) return YES;
    LooiCalendarSetError(errorOut, @"ERR_SYSTEM_CALENDAR_PERMISSION_DENIED", nil, @"System calendar write permission is not granted");
    return NO;
}

char *looi_calendar_create_event(const char *input_json, char **error_out) {
    NSDictionary *input = LooiCalendarParseJsonObject(input_json, error_out);
    if (!input) return NULL;
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        EKEventStore *store = LooiCalendarStore();
        if (!LooiCalendarEnsureWritePermissionLocked(store, error_out)) return NULL;
        EKEvent *ev = [EKEvent eventWithEventStore:store];
        if (!LooiCalendarApplyFields(ev, input, store, error_out)) return NULL;
        if (!ev.calendar) {
            LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_NOT_FOUND", nil, @"No writable default system calendar available");
            return NULL;
        }
        NSError *err = nil;
        LooiCalendarMarkSelfWriteLocked();
        if (![store saveEvent:ev span:EKSpanThisEvent commit:YES error:&err]) {
            LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_CREATE", err, @"Failed to save calendar event");
            return NULL;
        }
        return LooiCalendarSerializeJson(LooiCalendarEventDict(ev), error_out);
    } @finally {
        [lock unlock];
    }
}

char *looi_calendar_update_event(const char *event_id, const char *patch_json, char **error_out) {
    NSDictionary *patch = LooiCalendarParseJsonObject(patch_json, error_out);
    if (!patch) return NULL;
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        EKEventStore *store = LooiCalendarStore();
        if (!LooiCalendarEnsureWritePermissionLocked(store, error_out)) return NULL;
        NSString *ident = event_id ? [NSString stringWithUTF8String:event_id] : @"";
        EKEvent *ev = [store eventWithIdentifier:ident];
        if (!ev) {
            LooiCalendarSetError(error_out, @"ERR_CALENDAR_EVENT_NOT_FOUND", nil, @"System calendar event not found");
            return NULL;
        }
        if (!LooiCalendarApplyFields(ev, patch, store, error_out)) return NULL;
        NSError *err = nil;
        LooiCalendarMarkSelfWriteLocked();
        if (![store saveEvent:ev span:EKSpanThisEvent commit:YES error:&err]) {
            LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_UPDATE", err, @"Failed to update calendar event");
            return NULL;
        }
        return LooiCalendarSerializeJson(LooiCalendarEventDict(ev), error_out);
    } @finally {
        [lock unlock];
    }
}

int32_t looi_calendar_delete_event(const char *event_id, const char *calendar_id, char **error_out) {
    NSRecursiveLock *lock = LooiCalendarLock();
    [lock lock];
    @try {
        EKEventStore *store = LooiCalendarStore();
        if (!LooiCalendarEnsureWritePermissionLocked(store, error_out)) return 0;
        NSString *ident = event_id ? [NSString stringWithUTF8String:event_id] : @"";
        EKEvent *ev = [store eventWithIdentifier:ident];
        NSString *expectedCal = calendar_id ? [NSString stringWithUTF8String:calendar_id] : @"";
        if (!ev || (expectedCal.length > 0 && ![ev.calendar.calendarIdentifier isEqualToString:expectedCal])) {
            LooiCalendarSetError(error_out, @"ERR_CALENDAR_EVENT_NOT_FOUND", nil, @"System calendar event not found");
            return 0;
        }
        NSError *err = nil;
        LooiCalendarMarkSelfWriteLocked();
        if (![store removeEvent:ev span:EKSpanThisEvent commit:YES error:&err]) {
            LooiCalendarSetError(error_out, @"ERR_IOS_CALENDAR_DELETE", err, @"Failed to delete calendar event");
            return 0;
        }
        return 1;
    } @finally {
        [lock unlock];
    }
}
