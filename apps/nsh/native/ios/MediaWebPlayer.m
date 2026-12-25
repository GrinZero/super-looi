#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static NSString *const kLooiMediaHandlerName = @"looiMediaPlayer";
static const NSUInteger kLooiMaxQueuedEvents = 256;

@interface LooiWeakScriptMessageHandler : NSObject <WKScriptMessageHandler>
@property(nonatomic, weak) id<WKScriptMessageHandler> target;
@end

@implementation LooiWeakScriptMessageHandler
- (instancetype)initWithTarget:(id<WKScriptMessageHandler>)target {
    self = [super init];
    if (self) {
        _target = target;
    }
    return self;
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    [self.target userContentController:userContentController didReceiveScriptMessage:message];
}
@end

@interface LooiMediaLoginViewController : UIViewController <WKNavigationDelegate>
@property(nonatomic, strong) WKWebView *webView;
@property(nonatomic, copy) NSURL *initialURL;
@property(nonatomic, copy) void (^onDismissCallback)(void);
@end

@implementation LooiMediaLoginViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor systemBackgroundColor];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    config.allowsInlineMediaPlayback = YES;

    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:config];
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.navigationDelegate = self;
    [self.view addSubview:self.webView];

    self.navigationItem.rightBarButtonItem =
        [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemDone
                                                      target:self
                                                      action:@selector(handleDoneTap)];

    if (self.initialURL) {
        NSURLRequest *request = [NSURLRequest requestWithURL:self.initialURL];
        [self.webView loadRequest:request];
    }
}

- (void)handleDoneTap {
    void (^callback)(void) = self.onDismissCallback;
    self.onDismissCallback = nil;
    [self dismissViewControllerAnimated:YES
                             completion:^{
                                 if (callback) {
                                     callback();
                                 }
                             }];
}

@end

@interface LooiMediaWebPlayerManager
    : NSObject <WKScriptMessageHandler, WKNavigationDelegate, UIAdaptivePresentationControllerDelegate>
@property(nonatomic, strong) WKWebView *playerWebView;
@property(nonatomic, weak) UINavigationController *loginNavController;
@property(nonatomic, strong) NSLock *queueLock;
@property(nonatomic, strong) NSMutableArray<NSDictionary *> *eventQueue;
@end

@implementation LooiMediaWebPlayerManager

+ (instancetype)shared {
    static LooiMediaWebPlayerManager *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[LooiMediaWebPlayerManager alloc] init];
    });
    return instance;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _queueLock = [[NSLock alloc] init];
        _eventQueue = [NSMutableArray array];
    }
    return self;
}

- (void)enqueueEvent:(NSDictionary *)event {
    if (!event || ![NSJSONSerialization isValidJSONObject:event]) return;
    [self.queueLock lock];
    if (self.eventQueue.count >= kLooiMaxQueuedEvents) {
        [self.eventQueue removeObjectAtIndex:0];
    }
    [self.eventQueue addObject:event];
    [self.queueLock unlock];
}

- (NSString *)drainEventsJson {
    NSArray<NSDictionary *> *drained = nil;
    [self.queueLock lock];
    if (self.eventQueue.count > 0) {
        drained = [self.eventQueue copy];
        [self.eventQueue removeAllObjects];
    }
    [self.queueLock unlock];

    if (!drained || drained.count == 0) {
        return @"[]";
    }
    @try {
        NSError *err = nil;
        NSData *data = [NSJSONSerialization dataWithJSONObject:drained options:0 error:&err];
        if (!data || err) {
            return @"[]";
        }
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        return json ?: @"[]";
    } @catch (NSException *exception) {
        return @"[]";
    }
}

- (UIWindow *)activeKeyWindow {
    NSSet<UIScene *> *scenes = UIApplication.sharedApplication.connectedScenes;
    UIWindow *fallback = nil;
    for (UIScene *scene in scenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        for (UIWindow *window in windowScene.windows) {
            if (!fallback) fallback = window;
            if (window.isKeyWindow && windowScene.activationState == UISceneActivationStateForegroundActive) {
                return window;
            }
        }
    }
    return fallback;
}

- (UIViewController *)topMostViewController {
    UIWindow *window = [self activeKeyWindow];
    UIViewController *vc = window.rootViewController;
    while (vc.presentedViewController && !vc.presentedViewController.isBeingDismissed) {
        vc = vc.presentedViewController;
    }
    return vc;
}

- (void)ensurePlayerWebViewOnMainThread {
    UIWindow *window = [self activeKeyWindow];
    if (!self.playerWebView) {
        WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
        config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
        config.allowsInlineMediaPlayback = YES;
        config.allowsPictureInPictureMediaPlayback = NO;
        config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
        if (@available(iOS 14.0, *)) {
            config.defaultWebpagePreferences.allowsContentJavaScript = YES;
        }

        WKUserContentController *ucc = [[WKUserContentController alloc] init];
        LooiWeakScriptMessageHandler *weakHandler =
            [[LooiWeakScriptMessageHandler alloc] initWithTarget:self];
        [ucc addScriptMessageHandler:weakHandler name:kLooiMediaHandlerName];
        config.userContentController = ucc;

        // YouTube IFrame Player requires >= 200x200 viewport and non-hidden opacity.
        // Placing at index 0 behind rootViewController.view keeps it invisible to users
        // while remaining fully active in WebKit's media pipeline.
        WKWebView *webView = [[WKWebView alloc] initWithFrame:CGRectMake(0, 0, 320, 200)
                                                configuration:config];
        webView.alpha = 1.0;
        webView.opaque = NO;
        webView.backgroundColor = [UIColor clearColor];
        webView.userInteractionEnabled = NO;
        webView.scrollView.scrollEnabled = NO;
        webView.navigationDelegate = self;
        self.playerWebView = webView;
    }

    if (window && self.playerWebView.superview != window) {
        [self.playerWebView removeFromSuperview];
        self.playerWebView.frame = CGRectMake(0, 0, 320, 200);
        [window insertSubview:self.playerWebView atIndex:0];
    }
}

- (void)loadHtml:(NSString *)html baseUrl:(NSString *)baseUrlString {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self ensurePlayerWebViewOnMainThread];
        NSURL *baseURL = baseUrlString.length > 0 ? [NSURL URLWithString:baseUrlString] : nil;
        [self.playerWebView loadHTMLString:html baseURL:baseURL];
    });
}

- (void)evalJs:(NSString *)script {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.playerWebView) return;
        WKWebView *webView = self.playerWebView;
        [webView evaluateJavaScript:script
                             completionHandler:^(id _Nullable result, NSError *_Nullable error) {
                                 if (error && webView == self.playerWebView) {
                                     [self enqueueEvent:@{
                                         @"kind" : @"error",
                                         @"code" : @"ERR_MEDIA_WEB_PLAYER_JS_EVAL",
                                         @"message" : error.localizedDescription ?: @"JavaScript evaluation failed",
                                     }];
                                 }
                             }];
    });
}

- (void)stopPlayer {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!self.playerWebView) return;
        [self.playerWebView removeFromSuperview];
        self.playerWebView = nil;
        [self.queueLock lock];
        NSIndexSet *obsolete = [self.eventQueue indexesOfObjectsPassingTest:
            ^BOOL(NSDictionary *event, NSUInteger index, BOOL *stop) {
                return [event[@"kind"] isEqualToString:@"message"];
            }];
        [self.eventQueue removeObjectsAtIndexes:obsolete];
        [self.queueLock unlock];
    });
}

- (void)openLoginWithUrl:(NSString *)urlString title:(NSString *)title {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.loginNavController) {
            return;
        }
        UIViewController *presenter = [self topMostViewController];
        if (!presenter) {
            [self enqueueEvent:@{
                @"kind" : @"error",
                @"code" : @"ERR_MEDIA_WEB_PLAYER_NO_VIEW_CONTROLLER",
                @"message" : @"No active iOS view controller to present login sheet",
            }];
            return;
        }
        NSURL *url = [NSURL URLWithString:urlString];
        if (![url.scheme.lowercaseString isEqualToString:@"https"] || !url.host.length) {
            [self enqueueEvent:@{
                @"kind" : @"error",
                @"code" : @"ERR_MEDIA_WEB_PLAYER_INVALID_URL",
                @"message" : @"Invalid login URL",
            }];
            return;
        }

        LooiMediaLoginViewController *loginVC = [[LooiMediaLoginViewController alloc] init];
        loginVC.initialURL = url;
        loginVC.title = title.length > 0 ? title : @"Sign In";
        __weak typeof(self) weakSelf = self;
        loginVC.onDismissCallback = ^{
            weakSelf.loginNavController = nil;
            [weakSelf enqueueEvent:@{@"kind" : @"login_closed"}];
        };

        UINavigationController *nav =
            [[UINavigationController alloc] initWithRootViewController:loginVC];
        nav.modalPresentationStyle = UIModalPresentationPageSheet;
        nav.presentationController.delegate = self;
        self.loginNavController = nav;
        [presenter presentViewController:nav
                                animated:YES
                              completion:^{
                                  [weakSelf enqueueEvent:@{@"kind" : @"login_opened"}];
                              }];
    });
}

- (void)closeLogin {
    dispatch_async(dispatch_get_main_queue(), ^{
        UINavigationController *nav = self.loginNavController;
        if (!nav) {
            return;
        }
        __weak typeof(self) weakSelf = self;
        [nav dismissViewControllerAnimated:YES
                                completion:^{
                                    weakSelf.loginNavController = nil;
                                    [weakSelf enqueueEvent:@{@"kind" : @"login_closed"}];
                                }];
    });
}

#pragma mark - UIAdaptivePresentationControllerDelegate

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    self.loginNavController = nil;
    [self enqueueEvent:@{@"kind" : @"login_closed"}];
}

#pragma mark - WKScriptMessageHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (message.webView != self.playerWebView || !message.frameInfo.isMainFrame) return;
    if (![message.name isEqualToString:kLooiMediaHandlerName]) return;
    id body = message.body;
    if ([body isKindOfClass:[NSDictionary class]]) {
        [self enqueueEvent:@{
            @"kind" : @"message",
            @"payload" : (NSDictionary *)body,
        }];
    } else if ([body isKindOfClass:[NSString class]]) {
        NSData *data = [(NSString *)body dataUsingEncoding:NSUTF8StringEncoding];
        id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
        if ([parsed isKindOfClass:[NSDictionary class]]) {
            [self enqueueEvent:@{
                @"kind" : @"message",
                @"payload" : (NSDictionary *)parsed,
            }];
        } else {
            [self enqueueEvent:@{
                @"kind" : @"message",
                @"payload" : @{@"raw" : (NSString *)body},
            }];
        }
    }
}

#pragma mark - WKNavigationDelegate

- (void)webView:(WKWebView *)webView
    didFailNavigation:(WKNavigation *)navigation
            withError:(NSError *)error {
    if (webView != self.playerWebView || error.code == NSURLErrorCancelled) return;
    [self enqueueEvent:@{
        @"kind" : @"error",
        @"code" : @"ERR_MEDIA_WEB_PLAYER_NAVIGATION",
        @"message" : error.localizedDescription ?: @"WebView navigation failed",
    }];
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
    if (webView != self.playerWebView || error.code == NSURLErrorCancelled) return;
    [self enqueueEvent:@{
        @"kind" : @"error",
        @"code" : @"ERR_MEDIA_WEB_PLAYER_NAVIGATION",
        @"message" : error.localizedDescription ?: @"WebView provisional navigation failed",
    }];
}

@end

// --- C FFI ---

void looi_media_web_player_load_html(const char *html_utf8, const char *base_url_utf8) {
    @autoreleasepool {
        NSString *html = html_utf8 ? [NSString stringWithUTF8String:html_utf8] : @"";
        NSString *baseUrl = base_url_utf8 ? [NSString stringWithUTF8String:base_url_utf8] : @"";
        [[LooiMediaWebPlayerManager shared] loadHtml:html baseUrl:baseUrl];
    }
}

void looi_media_web_player_eval_js(const char *script_utf8) {
    @autoreleasepool {
        if (!script_utf8) return;
        NSString *script = [NSString stringWithUTF8String:script_utf8];
        if (!script) return;
        [[LooiMediaWebPlayerManager shared] evalJs:script];
    }
}

void looi_media_web_player_stop(void) {
    @autoreleasepool {
        [[LooiMediaWebPlayerManager shared] stopPlayer];
    }
}

void looi_media_web_player_open_login(const char *url_utf8, const char *title_utf8) {
    @autoreleasepool {
        NSString *url = url_utf8 ? [NSString stringWithUTF8String:url_utf8] : @"";
        NSString *title = title_utf8 ? [NSString stringWithUTF8String:title_utf8] : @"";
        [[LooiMediaWebPlayerManager shared] openLoginWithUrl:url title:title];
    }
}

void looi_media_web_player_close_login(void) {
    @autoreleasepool {
        [[LooiMediaWebPlayerManager shared] closeLogin];
    }
}

char *looi_media_web_player_drain_events_json(void) {
    @autoreleasepool {
        NSString *json = [[LooiMediaWebPlayerManager shared] drainEventsJson];
        const char *utf8 = [json UTF8String];
        return strdup(utf8 ? utf8 : "[]");
    }
}

void looi_media_web_player_free_string(char *ptr) {
    if (ptr) {
        free(ptr);
    }
}
