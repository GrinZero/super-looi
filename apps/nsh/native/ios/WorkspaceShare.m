#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#include <string.h>

typedef void (*LooiShareCallback)(void *ctx, int status, const char *detail);

// UIKit may still be preparing the sheet when presentViewController: returns.
// The activity handler owns the Rust snapshot until it completes or is discarded.
@interface LooiShareCompletion : NSObject
@property(nonatomic, assign) void *context;
@property(nonatomic, assign) LooiShareCallback callback;
- (void)finish:(int)status detail:(const char *)detail;
@end

@implementation LooiShareCompletion
- (void)finish:(int)status detail:(const char *)detail {
  LooiShareCallback callback = _callback;
  if (!callback) return;
  _callback = NULL;
  callback(_context, status, detail);
}

- (void)dealloc {
  if (_callback) _callback(_context, -3, "UIKit released share sheet without a result");
}
@end

int looi_ios_documents_dir(char *buf, size_t cap) {
  if (!buf || cap == 0) return -1;
  @autoreleasepool {
    NSArray<NSString *> *paths =
        NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
    NSString *docs = paths.firstObject;
    if (!docs || docs.length == 0) return -1;
    const char *utf8 = docs.UTF8String;
    if (!utf8) return -1;
    size_t len = strlen(utf8);
    if (len + 1 > cap) return -2;
    memcpy(buf, utf8, len + 1);
    return (int)len;
  }
}

static UIViewController *looi_top_view_controller(void) {
  UIApplication *app = [UIApplication sharedApplication];
  UIWindow *keyWindow = nil;
  for (UIScene *scene in app.connectedScenes) {
    if (![scene isKindOfClass:[UIWindowScene class]]) continue;
    UIWindowScene *ws = (UIWindowScene *)scene;
    if (ws.activationState != UISceneActivationStateForegroundActive &&
        ws.activationState != UISceneActivationStateForegroundInactive) {
      continue;
    }
    for (UIWindow *w in ws.windows) {
      if (w.isKeyWindow) {
        keyWindow = w;
        break;
      }
      if (!keyWindow && !w.hidden) {
        keyWindow = w;
      }
    }
    if (keyWindow) break;
  }
  UIViewController *vc = keyWindow.rootViewController;
  while (vc.presentedViewController && !vc.presentedViewController.isBeingDismissed) {
    vc = vc.presentedViewController;
  }
  return vc;
}

void looi_ios_share_file(const char *path_cstr, void *ctx, LooiShareCallback cb) {
  if (!path_cstr || !cb) {
    if (cb) cb(ctx, -1, "Missing file path");
    return;
  }
  NSString *path = nil;
  @autoreleasepool {
    path = [NSString stringWithUTF8String:path_cstr];
  }
  if (!path || path.length == 0) {
    cb(ctx, -1, "Invalid UTF-8 file path");
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    @autoreleasepool {
      if (![[NSFileManager defaultManager] fileExistsAtPath:path]) {
        cb(ctx, -2, "File does not exist at path");
        return;
      }
      UIViewController *presenter = looi_top_view_controller();
      if (!presenter || !presenter.view.window ||
          presenter.presentedViewController != nil || presenter.isBeingDismissed) {
        cb(ctx, -3, "No active UIViewController ready to present share sheet");
        return;
      }
      NSURL *fileUrl = [NSURL fileURLWithPath:path];
      UIActivityViewController *activity =
          [[UIActivityViewController alloc] initWithActivityItems:@[ fileUrl ]
                                            applicationActivities:nil];
      UIPopoverPresentationController *popover = activity.popoverPresentationController;
      if (popover) {
        popover.sourceView = presenter.view;
        CGRect bounds = presenter.view.bounds;
        popover.sourceRect =
            CGRectMake(CGRectGetMidX(bounds), CGRectGetMidY(bounds), 1.0, 1.0);
        popover.permittedArrowDirections = 0;
      }
      LooiShareCompletion *result = [LooiShareCompletion new];
      result.context = ctx;
      result.callback = cb;
      activity.completionWithItemsHandler =
          ^(UIActivityType _Nullable activityType, BOOL completed,
            NSArray *_Nullable returnedItems, NSError *_Nullable activityError) {
            (void)returnedItems;
            if (activityError) {
              NSString *msg = [NSString
                  stringWithFormat:@"%@ (%ld): %@", activityError.domain ?: @"UIActivity",
                                   (long)activityError.code,
                                   activityError.localizedDescription ?: @"Share failed"];
              [result finish:-4 detail:msg.UTF8String ?: "Share failed"];
            } else if (completed) {
              [result finish:0 detail:activityType ? activityType.UTF8String : ""];
            } else {
              [result finish:1 detail:""];
            }
          };
      [presenter presentViewController:activity animated:YES completion:nil];
    }
  });
}
