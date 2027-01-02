#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// The macOS client uses WKWebView. Run the same engine without its account or CLI bridge.
@interface NavigationTest : NSObject <WKNavigationDelegate>
@property (copy) NSString *script;
@property BOOL loaded;
@end

@implementation NavigationTest
- (void)webView:(WKWebView *)web didFinishNavigation:(WKNavigation *)navigation {
    if (self.loaded) { fprintf(stderr, "Unexpected reload\n"); exit(1); }
    self.loaded = YES;
    [web callAsyncJavaScript:[self.script stringByAppendingString:@"\nreturn JSON.stringify(window.navigationIssues)"] arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
            if (error) { NSLog(@"%@", error.userInfo); exit(1); }
            puts([[result description] UTF8String]);
            exit(0);
        }];
}
- (void)webView:(WKWebView *)web didFailProvisionalNavigation:(WKNavigation *)nav withError:(NSError *)error {
    NSLog(@"%@", error);
    exit(1);
}
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NavigationTest *test = [NavigationTest new];
        test.script = [NSString stringWithContentsOfFile:@(argv[2]) encoding:NSUTF8StringEncoding error:nil];
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(10, 20, atoi(argv[3]), 710)
            styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        // The test window stays behind the user's work. Keep timers running while it is occluded.
        if (@available(macOS 14.0, *)) config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
        config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:config];
        [window.contentView addSubview:web];
        web.navigationDelegate = test;
        [window orderBack:nil];
        [web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@(argv[1])]]];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 25 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            NSLog(@"Navigation test timed out %@", test.script ? web.URL : @"missing script");
            exit(1);
        });
        [app run];
    }
}
