#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import <sys/socket.h>
#import <unistd.h>
#import "FavoriteReader.h"
#import "InstagramReader.h"
#import "CoverCodex.h"
#import "StatusBar.h"
#import "LocalSkills.h"
#import "WechatBusinessReader.h"
#ifdef WORKBENCH_SPARKLE
#import <Sparkle/Sparkle.h>
#endif

@interface AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply>
@property BOOL coverBusy;
#ifdef WORKBENCH_SPARKLE
@property (strong) SPUStandardUpdaterController *updaterController;
#endif
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) id uploadActivity;
@property (strong) WKPreferences *webPreferences;
@property NSInteger idlePolicy;
@property (strong) NSTask *serverTask;
@property (copy) NSString *favoriteAccount;
@property (strong) NSURL *targetURL;
@property (copy) NSString *bundledUI;
@property (strong) NSDictionary<NSString *, NSString *> *bundledEnv;
@property (strong) WorkbenchStatusBarController *statusBar;
@end

@implementation AppDelegate

- (NSDictionary<NSString *, NSString *> *)loadBundledEnv {
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    NSString *envPath = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app/.workbench.env"];
    NSString *content = [NSString stringWithContentsOfFile:envPath encoding:NSUTF8StringEncoding error:nil];
    if (!content) return result;
    for (NSString *rawLine in [content componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]]) {
        NSString *line = [rawLine stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (line.length == 0 || [line hasPrefix:@"#"]) continue;
        NSRange eq = [line rangeOfString:@"="];
        if (eq.location == NSNotFound || eq.location == 0) continue;
        NSString *key = [[line substringToIndex:eq.location] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        NSString *val = [[line substringFromIndex:eq.location + 1] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        if (key.length > 0 && val.length > 0) result[key] = val;
    }
    return result;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        self.bundledEnv = [self loadBundledEnv];
        NSString *envURL = NSProcessInfo.processInfo.environment[@"WORKBENCH_APP_URL"]
            ?: self.bundledEnv[@"WORKBENCH_APP_URL"]
            ?: @"http://127.0.0.1:4173";
        self.targetURL = [NSURL URLWithString:envURL] ?: [NSURL URLWithString:@"http://127.0.0.1:4173"];
        NSString *uiPath = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app/index.html"];
        self.bundledUI = [NSString stringWithContentsOfFile:uiPath encoding:NSUTF8StringEncoding error:nil];
    }
    return self;
}

- (BOOL)isPortOpen:(int)port {
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = inet_addr("127.0.0.1");
    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock < 0) return NO;
    int res = connect(sock, (struct sockaddr *)&addr, sizeof(addr));
    close(sock);
    return res == 0;
}

- (NSString *)detectSystemProxy {
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/scutil"];
    task.arguments = @[@"--proxy"];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    if (![task launchAndReturnError:nil]) return nil;
    [task waitUntilExit];
    NSData *data = [[pipe fileHandleForReading] readDataToEndOfFile];
    NSString *out = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!out) return nil;
    NSRegularExpression *enRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSEnable\\s*:\\s*1" options:0 error:nil];
    if ([enRe numberOfMatchesInString:out options:0 range:NSMakeRange(0, out.length)] == 0) return nil;
    NSRegularExpression *hostRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSProxy\\s*:\\s*(\\S+)" options:0 error:nil];
    NSRegularExpression *portRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSPort\\s*:\\s*(\\d+)" options:0 error:nil];
    NSTextCheckingResult *hm = [hostRe firstMatchInString:out options:0 range:NSMakeRange(0, out.length)];
    NSTextCheckingResult *pm = [portRe firstMatchInString:out options:0 range:NSMakeRange(0, out.length)];
    if (!hm || !pm) return nil;
    NSString *host = [out substringWithRange:[hm rangeAtIndex:1]];
    NSString *port = [out substringWithRange:[pm rangeAtIndex:1]];
    return [NSString stringWithFormat:@"http://%@:%@", host, port];
}

- (void)startLocalServerIfNeeded {
    NSString *host = self.targetURL.host;
    if (![host isEqualToString:@"127.0.0.1"] && ![host isEqualToString:@"localhost"]) return;
    int port = self.targetURL.port ? self.targetURL.port.intValue : 4173;
    if ([self isPortOpen:port]) return;

    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *bundledAppDir = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app"];
    NSString *bundledServer = [bundledAppDir stringByAppendingPathComponent:@"server.mjs"];
    NSString *bundledNode = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"bin/node"];
    NSString *devProjectDir = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"WorkbenchProjectDir"];

    BOOL isStandalone = [fm fileExistsAtPath:bundledServer];
    NSString *workDir = isStandalone ? bundledAppDir : devProjectDir;
    if (!workDir || ![fm fileExistsAtPath:workDir]) return;

    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    env[@"PATH"] = [NSString stringWithFormat:@"%@:%@/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"bin"],
        NSHomeDirectory()];
    env[@"NODE_USE_ENV_PROXY"] = @"1";
    env[@"PORT"] = [NSString stringWithFormat:@"%d", port];

    if (isStandalone && !env[@"WORKBENCH_DATA"]) {
        NSString *supportDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/VectorForestWorkbench"];
        [fm createDirectoryAtPath:supportDir withIntermediateDirectories:YES attributes:nil error:nil];
        env[@"WORKBENCH_DATA"] = supportDir;
    }

    for (NSString *key in self.bundledEnv) {
        if (!env[key]) env[key] = self.bundledEnv[key];
    }

    if (!env[@"HTTPS_PROXY"] && !env[@"https_proxy"]) {
        NSString *proxy = [self detectSystemProxy];
        if (proxy) {
            env[@"HTTPS_PROXY"] = proxy;
            env[@"HTTP_PROXY"] = proxy;
        }
    }

    NSTask *task = [[NSTask alloc] init];
    task.currentDirectoryURL = [NSURL fileURLWithPath:workDir];
    if (isStandalone && [fm isExecutableFileAtPath:bundledNode]) {
        task.executableURL = [NSURL fileURLWithPath:bundledNode];
        task.arguments = @[@"server.mjs"];
    } else {
        task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/env"];
        task.arguments = @[@"node", @"server.mjs"];
    }
    task.environment = env;
    [task launchAndReturnError:nil];
    self.serverTask = task;
}

- (void)loadWorkbenchWithAttempt:(int)attempt {
    if (self.bundledUI.length) {
        // Preserve the team's origin for session cookies, media URLs and review links.
        // Only the page itself comes from the signed application bundle.
        NSURLComponents *url = [NSURLComponents componentsWithURL:self.targetURL resolvingAgainstBaseURL:YES];
        if (self.webView.URL.fragment.length) {
            url.percentEncodedFragment = [NSURLComponents componentsWithURL:self.webView.URL resolvingAgainstBaseURL:YES].percentEncodedFragment;
        }
        [self.webView loadSimulatedRequest:[NSURLRequest requestWithURL:url.URL] responseHTMLString:self.bundledUI];
        return;
    }
    int port = self.targetURL.port ? self.targetURL.port.intValue : 4173;
    if (attempt < 25 && ([self.targetURL.host isEqualToString:@"127.0.0.1"] || [self.targetURL.host isEqualToString:@"localhost"]) && ![self isPortOpen:port]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [self loadWorkbenchWithAttempt:attempt + 1];
        });
        return;
    }
    [self.webView loadRequest:[NSURLRequest requestWithURL:self.targetURL]];
}

- (void)setupMenus {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"向量森林工作台"];
    [appMenu addItemWithTitle:@"设置…" action:@selector(openSettingsFromMenu:) keyEquivalent:@","];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"刷新工作台" action:@selector(reloadPage) keyEquivalent:@"r"];
#ifdef WORKBENCH_SPARKLE
    NSMenuItem *check = [appMenu addItemWithTitle:@"检查更新…" action:@selector(checkForUpdates:) keyEquivalent:@""];
    check.target = self.updaterController;
#else
    [appMenu addItemWithTitle:@"检查更新…" action:@selector(checkForUpdatesManual) keyEquivalent:@""];
#endif
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"退出向量森林工作台" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"重做" action:NSSelectorFromString(@"redo:") keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];

    NSApp.mainMenu = mainMenu;
}

- (void)reloadPage {
    if (self.bundledUI.length) [self loadWorkbenchWithAttempt:0];
    else [self.webView reload];
}

- (void)openSettingsFromMenu:(id)sender {
    [self.statusBar openSettings:sender];
}

#ifndef WORKBENCH_SPARKLE
- (void)checkForUpdatesManual {
    [self checkForUpdatesInteractive:YES];
}

- (void)checkForUpdatesInteractive:(BOOL)interactive {
    if (!self.targetURL) return;
    NSURL *releaseURL = [NSURL URLWithString:@"/api/app-release" relativeToURL:self.targetURL];
    if (!releaseURL) return;
    NSURLRequest *req = [NSURLRequest requestWithURL:releaseURL cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:8.0];
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        if (err || !data) {
            if (interactive) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSAlert *alert = [[NSAlert alloc] init];
                    alert.messageText = @"暂时无法检查更新";
                    alert.informativeText = @"请检查网络连接后重试。";
                    [alert addButtonWithTitle:@"好的"];
                    [alert beginSheetModalForWindow:self.window completionHandler:nil];
                });
            }
            return;
        }
        NSDictionary *json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![json isKindOfClass:[NSDictionary class]]) return;
        NSString *latest = [json[@"version"] isKindOfClass:[NSString class]] ? json[@"version"] : @"";
        NSString *download = [json[@"downloadUrl"] isKindOfClass:[NSString class]] ? json[@"downloadUrl"] : @"";
        NSString *notes = [json[@"notes"] isKindOfClass:[NSString class]] ? json[@"notes"] : @"";
        NSString *current = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"0.0.0";
        BOOL hasNewer = latest.length > 0 && ([latest compare:current options:NSNumericSearch] == NSOrderedDescending);
        if (!hasNewer) {
            if (interactive) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSAlert *alert = [[NSAlert alloc] init];
                    alert.messageText = [NSString stringWithFormat:@"当前已是最新版本（v%@）", current];
                    [alert addButtonWithTitle:@"好的"];
                    [alert beginSheetModalForWindow:self.window completionHandler:nil];
                });
            }
            return;
        }
        NSURL *dlURL = [NSURL URLWithString:download];
        BOOL validDownload = dlURL && ([dlURL.scheme isEqualToString:@"https"] || [dlURL.scheme isEqualToString:@"http"]);
        if (!validDownload && !interactive) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSAlert *alert = [[NSAlert alloc] init];
            alert.messageText = [NSString stringWithFormat:@"发现新版本 v%@（当前 v%@）", latest, current];
            alert.informativeText = notes.length ? notes : @"已发布新版本，点击立即下载安装更新。";
            if (validDownload) {
                [alert addButtonWithTitle:@"立即下载更新"];
                [alert addButtonWithTitle:@"稍后提醒"];
            } else {
                [alert addButtonWithTitle:@"知道了"];
            }
            [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
                if (validDownload && returnCode == NSAlertFirstButtonReturn) {
                    [[NSWorkspace sharedWorkspace] openURL:dlURL];
                }
            }];
        });
    }] resume];
}

#endif

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
#ifdef WORKBENCH_SPARKLE
    self.updaterController = [[SPUStandardUpdaterController alloc] initWithUpdaterDelegate:nil userDriverDelegate:nil];
    SPUUpdater *updater = self.updaterController.updater;
    if (updater.automaticallyChecksForUpdates) [updater checkForUpdatesInBackground];
#endif
    [self setupMenus];
    [self startLocalServerIfNeeded];

    NSRect visible = NSScreen.mainScreen ? NSScreen.mainScreen.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat width = MIN(1440, visible.size.width * 0.9);
    CGFloat height = MIN(920, visible.size.height * 0.9);
    NSRect frame = NSMakeRect(NSMidX(visible) - width / 2, NSMidY(visible) - height / 2, width, height);

    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.title = @"向量森林 · 团队工作台";
    self.window.delegate = self;
    self.window.releasedWhenClosed = NO;
    self.window.minSize = NSMakeSize(960, 640);

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    self.webPreferences = config.preferences;
    if (@available(macOS 14.0, *)) self.idlePolicy = config.preferences.inactiveSchedulingPolicy;
    [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
    InstagramReader *instagram = [InstagramReader new];
    instagram.origin = self.targetURL;
    [config.userContentController addScriptMessageHandlerWithReply:instagram contentWorld:WKContentWorld.pageWorld name:@"instagramPost"];
    [config.userContentController addScriptMessageHandlerWithReply:instagram contentWorld:WKContentWorld.pageWorld name:@"topicPlayback"];
    FavoriteReader *reader = [FavoriteReader new];
    reader.origin = self.targetURL;
    [config.userContentController addScriptMessageHandler:reader name:@"favoriteReader"];
    [config.userContentController addScriptMessageHandler:self name:@"notify"];
    [config.userContentController addScriptMessageHandler:self name:@"reviewUpload"];
    [config.userContentController addScriptMessageHandler:self name:@"localCli"];
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"coverCodex"];
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"localSkills"];
    WechatBusinessReader *wechat = [WechatBusinessReader new];
    wechat.origin = self.targetURL;
    [config.userContentController addScriptMessageHandlerWithReply:wechat contentWorld:WKContentWorld.pageWorld name:@"wechatBusiness"];
    self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
    wechat.webView = self.webView;
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.UIDelegate = self;
    self.webView.navigationDelegate = self;
    [self.window.contentView addSubview:self.webView];

    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self loadWorkbenchWithAttempt:0];
    self.statusBar = [[WorkbenchStatusBarController alloc] initWithWindow:self.window
                                                                  webView:self.webView
                                                             reloadTarget:self
                                                             reloadAction:@selector(reloadPage)
#ifdef WORKBENCH_SPARKLE
                                                             updateTarget:self.updaterController
                                                             updateAction:@selector(checkForUpdates:)
#else
                                                             updateTarget:self
                                                             updateAction:@selector(checkForUpdatesManual)
#endif
    ];
#ifndef WORKBENCH_SPARKLE
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self checkForUpdatesInteractive:NO];
    });
#endif
}

- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    NSURL *url = urls.firstObject;
    if (![url.scheme isEqual:@"vfworkbench"] || ![url.host isEqual:@"favorites"]) return;
    NSUUID *account = [[NSUUID alloc] initWithUUIDString:url.lastPathComponent];
    if (!account) return;
    self.favoriteAccount = account.UUIDString.lowercaseString;
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    if (self.webView.URL && !self.webView.loading) [self showFavorites];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (self.favoriteAccount) [self showFavorites];
}

- (void)showFavorites {
    if (![self.webView.URL.host isEqual:self.targetURL.host]) return;
    [self.webView callAsyncJavaScript:@"location.hash='topics/sync/'+account" arguments:@{@"account":self.favoriteAccount}
                             inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
    self.favoriteAccount = nil;
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    // Keep the same web view, including file handles, drafts and network requests.
    [sender orderOut:nil];
    return NO;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)visible {
    if (self.window.miniaturized) [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    return NO;
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return NO;
}

- (void)setReviewUploading:(BOOL)uploading {
    if (uploading == (self.uploadActivity != nil)) return;
    if (@available(macOS 14.0, *)) {
        self.webPreferences.inactiveSchedulingPolicy = uploading ? WKInactiveSchedulingPolicyNone : self.idlePolicy;
    }
    if (uploading) {
        self.uploadActivity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiated
            reason:@"正在上传审片原片"];
    } else {
        [NSProcessInfo.processInfo endActivity:self.uploadActivity];
        self.uploadActivity = nil;
    }
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    [self setReviewUploading:NO];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [self setReviewUploading:NO];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    [self setReviewUploading:NO];
    [self.serverTask terminate];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == 102) return;
    NSString *msg = error.localizedDescription ?: @"网络连接失败";
    NSString *urlStr = self.targetURL.absoluteString ?: @"";
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html><head><meta charset='utf-8'><style>"
        "body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#fafafa;color:#111}"
        ".box{max-width:420px;padding:28px;border:1px solid #e5e5e5;border-radius:12px;background:#fff;text-align:center}"
        "h3{margin:0 0 8px;font-size:16px}p{margin:0 0 14px;color:#666;font-size:13px;line-height:1.5}"
        "button{padding:8px 18px;border-radius:8px;border:0;background:#111;color:#fff;font-size:13px;cursor:pointer}"
        "</style></head><body><div class='box'><h3>暂时无法连接工作台</h3><p>%@<br><small style='color:#999'>%@</small></p>"
        "<p style='font-size:12px;color:#888'>请检查网络，确保应用可以连接团队服务器。</p>"
        "<button onclick=\"location.href='%@'\">重新连接</button></div></body></html>",
        msg, urlStr, urlStr];
    [self.webView loadHTMLString:html baseURL:nil];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    if (navigationAction.shouldPerformDownload) {
        decisionHandler(WKNavigationActionPolicyDownload);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    if (!navigationResponse.canShowMIMEType) {
        decisionHandler(WKNavigationResponsePolicyDownload);
        return;
    }
    if ([navigationResponse.response isKindOfClass:NSHTTPURLResponse.class]) {
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)navigationResponse.response;
        NSString *disp = http.allHeaderFields[@"Content-Disposition"] ?: http.allHeaderFields[@"content-disposition"] ?: @"";
        if ([disp.lowercaseString hasPrefix:@"attachment"]) {
            decisionHandler(WKNavigationResponsePolicyDownload);
            return;
        }
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView navigationAction:(WKNavigationAction *)navigationAction didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)webView:(WKWebView *)webView navigationResponse:(WKNavigationResponse *)navigationResponse didBecomeDownload:(WKDownload *)download {
    download.delegate = self;
}

- (void)download:(WKDownload *)download decideDestinationUsingResponse:(NSURLResponse *)response suggestedFilename:(NSString *)suggestedFilename completionHandler:(void (^)(NSURL * _Nullable))completionHandler {
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = suggestedFilename.length ? suggestedFilename : @"skill.zip";
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (result == NSModalResponseOK && panel.URL) {
            [NSFileManager.defaultManager removeItemAtURL:panel.URL error:nil];
            completionHandler(panel.URL);
        } else {
            completionHandler(nil);
        }
    }];
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> * _Nullable))completionHandler {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = YES;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        completionHandler(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler(returnCode == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"好的"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler();
    }];
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
    if (navigationAction.request.URL) {
        [[NSWorkspace sharedWorkspace] openURL:navigationAction.request.URL];
    }
    return nil;
}

- (NSMutableDictionary<NSString *, NSString *> *)localCliEnvironment {
    NSMutableDictionary<NSString *, NSString *> *env = [NSProcessInfo.processInfo.environment mutableCopy];
    NSString *home = NSHomeDirectory();
    NSString *existingPath = env[@"PATH"] ?: @"/usr/bin:/bin";
    env[@"PATH"] = [NSString stringWithFormat:@"%@/.local/bin:%@/.libtv:/opt/homebrew/bin:/usr/local/bin:%@", home, home, existingPath];
    env[@"HOME"] = home;
    if (!env[@"HTTPS_PROXY"] && !env[@"https_proxy"]) {
        NSTask *sc = [[NSTask alloc] init];
        sc.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/scutil"];
        sc.arguments = @[@"--proxy"];
        NSPipe *outPipe = [NSPipe pipe];
        sc.standardOutput = outPipe;
        if ([sc launchAndReturnError:nil]) {
            [sc waitUntilExit];
            NSData *outData = [[outPipe fileHandleForReading] readDataToEndOfFile];
            NSString *outStr = [[NSString alloc] initWithData:outData encoding:NSUTF8StringEncoding] ?: @"";
            if ([outStr containsString:@"HTTPSEnable : 1"]) {
                NSRegularExpression *hostRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSProxy\\s*:\\s*(\\S+)" options:0 error:nil];
                NSRegularExpression *portRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSPort\\s*:\\s*(\\d+)" options:0 error:nil];
                NSTextCheckingResult *hm = [hostRe firstMatchInString:outStr options:0 range:NSMakeRange(0, outStr.length)];
                NSTextCheckingResult *pm = [portRe firstMatchInString:outStr options:0 range:NSMakeRange(0, outStr.length)];
                if (hm && pm) {
                    NSString *proxy = [NSString stringWithFormat:@"http://%@:%@", [outStr substringWithRange:[hm rangeAtIndex:1]], [outStr substringWithRange:[pm rangeAtIndex:1]]];
                    env[@"HTTPS_PROXY"] = proxy;
                    env[@"HTTP_PROXY"] = proxy;
                }
            }
        }
    }
    return env;
}

- (void)resolveLocalCliId:(NSString *)reqId payload:(NSDictionary *)payload {
    NSData *jsonData = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    NSString *b64 = [jsonData base64EncodedStringWithOptions:0] ?: @"";
    NSString *js = [NSString stringWithFormat:@"window.__workbenchLocalCliResolve && window.__workbenchLocalCliResolve('%@', '%@');", reqId, b64];
    dispatch_async(dispatch_get_main_queue(), ^{
        [self.webView evaluateJavaScript:js completionHandler:nil];
    });
}

- (NSString *)resolveCliBinary:(BOOL)isAgy {
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *home = NSHomeDirectory();
    NSString *name = isAgy ? @"agy" : @"codex";
    NSArray<NSString *> *candidates = @[
        [home stringByAppendingPathComponent:[NSString stringWithFormat:@".local/bin/%@", name]],
        [NSString stringWithFormat:@"/opt/homebrew/bin/%@", name],
        [NSString stringWithFormat:@"/usr/local/bin/%@", name],
    ];
    for (NSString *path in candidates) {
        if ([fm isExecutableFileAtPath:path]) return path;
    }
    return candidates.firstObject;
}

- (void)handleLocalCliMessage:(NSDictionary *)req {
    NSString *reqId = [req[@"id"] isKindOfClass:[NSString class]] ? req[@"id"] : @"";
    NSString *op = [req[@"op"] isKindOfClass:[NSString class]] ? req[@"op"] : @"chat";
    NSString *provider = [req[@"provider"] isKindOfClass:[NSString class]] ? req[@"provider"] : @"codex-cli";
    NSString *systemText = [req[@"system"] isKindOfClass:[NSString class]] ? req[@"system"] : @"";
    NSString *promptText = [req[@"prompt"] isKindOfClass:[NSString class]] ? req[@"prompt"] : @"";
    NSString *model = [req[@"model"] isKindOfClass:[NSString class]] ? req[@"model"] : @"";
    if (!reqId.length) return;

    dispatch_async(dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0), ^{
        NSFileManager *fm = [NSFileManager defaultManager];
        BOOL isAgy = [provider isEqualToString:@"antigravity-cli"] || [provider isEqualToString:@"gemini-cli"];
        NSString *binPath = [self resolveCliBinary:isAgy];
        if (![fm isExecutableFileAtPath:binPath]) {
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": [NSString stringWithFormat:@"本机未安装 %@，请先在终端安装", isAgy ? @"Antigravity CLI (agy)" : @"Codex CLI (codex)"] }];
            return;
        }
        NSMutableDictionary<NSString *, NSString *> *env = [self localCliEnvironment];
        if ([op isEqualToString:@"check"]) {
            NSTask *t = [[NSTask alloc] init];
            t.executableURL = [NSURL fileURLWithPath:binPath];
            t.arguments = isAgy ? @[@"login", @"--status"] : @[@"login", @"status"];
            t.environment = env;
            NSPipe *outPipe = [NSPipe pipe];
            t.standardOutput = outPipe;
            t.standardError = outPipe;
            NSError *err = nil;
            if (![t launchAndReturnError:&err]) {
                [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": err.localizedDescription ?: @"无法启动本机 CLI" }];
                return;
            }
            NSData *d = [[outPipe fileHandleForReading] readDataToEndOfFile];
            [t waitUntilExit];
            NSString *statusOut = [[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
            if (t.terminationStatus != 0) {
                NSString *errMsg = isAgy
                    ? (statusOut.length ? [NSString stringWithFormat:@"Antigravity CLI 未登录（%@），请在终端运行 agy login", statusOut] : @"Antigravity CLI 未登录，请在终端运行 agy login")
                    : @"Codex 登录检查失败，请在终端运行 codex login status";
                [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": errMsg }];
                return;
            }
            if (!isAgy) {
                [self resolveLocalCliId:reqId payload:@{ @"ok": @YES, @"detail": @"本机 Codex CLI 已登录" }];
                return;
            }
            NSString *ver = @"";
            NSTask *vt = [[NSTask alloc] init];
            vt.executableURL = [NSURL fileURLWithPath:binPath];
            vt.arguments = @[@"--version"];
            vt.environment = env;
            NSPipe *vp = [NSPipe pipe];
            vt.standardOutput = vp;
            if ([vt launchAndReturnError:nil]) {
                NSData *vd = [[vp fileHandleForReading] readDataToEndOfFile];
                [vt waitUntilExit];
                ver = [[[NSString alloc] initWithData:vd encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
            }
            NSString *detail = [NSString stringWithFormat:@"本机 Antigravity CLI 已就绪（%@%@%@）",
                ver.length ? [NSString stringWithFormat:@"v%@", ver] : @"已登录",
                (ver.length && statusOut.length) ? @" · " : @"",
                statusOut];
            [self resolveLocalCliId:reqId payload:@{ @"ok": @YES, @"detail": detail }];
            return;
        }

        NSString *fullPrompt = systemText.length ? [NSString stringWithFormat:@"%@\n\n---\n\n%@", systemText, promptText] : promptText;
        NSString *tmpDir = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"wb-cli-%@", [[NSUUID UUID] UUIDString]]];
        [fm createDirectoryAtPath:tmpDir withIntermediateDirectories:YES attributes:nil error:nil];
        NSString *outFile = [tmpDir stringByAppendingPathComponent:@"reply.txt"];

        NSTask *t = [[NSTask alloc] init];
        t.executableURL = [NSURL fileURLWithPath:binPath];
        t.currentDirectoryURL = [NSURL fileURLWithPath:tmpDir];
        t.environment = env;
        NSMutableArray<NSString *> *args = [NSMutableArray array];
        NSPipe *inPipe = [NSPipe pipe];
        NSPipe *outPipe = [NSPipe pipe];
        NSPipe *errPipe = [NSPipe pipe];
        t.standardInput = inPipe;
        t.standardOutput = outPipe;
        t.standardError = errPipe;

        NSData *stdinPayload = nil;
        if (isAgy) {
            [args addObjectsFromArray:@[
                @"--input-format", @"stream-json",
                @"--output-format", @"stream-json",
                @"--disable-slash-commands",
                @"--sandbox",
                @"--settings", @"{\"agentMode\":\"auto\"}",
                @"--print-timeout", @"140s"
            ]];
            if (model.length && ![model isEqualToString:@"default"]) {
                [args addObjectsFromArray:@[@"--model", model]];
            }
            NSDictionary *userEvent = @{ @"event": @"user", @"message": @{ @"content": fullPrompt ?: @"" } };
            NSData *jsonLine = [NSJSONSerialization dataWithJSONObject:userEvent options:0 error:nil];
            if (jsonLine) {
                NSMutableData *buf = [jsonLine mutableCopy];
                [buf appendBytes:"\n" length:1];
                stdinPayload = buf;
            }
        } else {
            [args addObjectsFromArray:@[@"exec", @"--skip-git-repo-check", @"--ephemeral", @"-s", @"read-only", @"-c", @"approval_policy=\"never\""]];
            if (model.length && ![model isEqualToString:@"default"]) {
                [args addObjectsFromArray:@[@"-m", model]];
            }
            [args addObjectsFromArray:@[@"-o", outFile, @"-"]];
            stdinPayload = [fullPrompt dataUsingEncoding:NSUTF8StringEncoding];
        }
        t.arguments = args;

        NSError *launchErr = nil;
        if (![t launchAndReturnError:&launchErr]) {
            [fm removeItemAtPath:tmpDir error:nil];
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": launchErr.localizedDescription ?: @"启动本机 CLI 失败" }];
            return;
        }
        // 输入和两路输出同时处理，避免长日志或大响应导致任一管道写满阻塞。
        dispatch_group_t streams = dispatch_group_create();
        __block NSData *stdoutData, *stderrData;
        dispatch_queue_t ioQueue = dispatch_get_global_queue(QOS_CLASS_UTILITY, 0);
        dispatch_group_async(streams, ioQueue, ^{
            stdoutData = [outPipe.fileHandleForReading readDataToEndOfFile];
        });
        dispatch_group_async(streams, ioQueue, ^{
            stderrData = [errPipe.fileHandleForReading readDataToEndOfFile];
        });
        if (stdinPayload.length) {
            [inPipe.fileHandleForWriting writeData:stdinPayload error:nil];
        }
        [[inPipe fileHandleForWriting] closeFile];
        dispatch_group_wait(streams, DISPATCH_TIME_FOREVER);
        [t waitUntilExit];

        NSString *reply = @"";
        NSString *agyStreamError = @"";
        if (isAgy) {
            NSString *rawOut = [[NSString alloc] initWithData:stdoutData encoding:NSUTF8StringEncoding] ?: @"";
            NSMutableString *deltaText = [NSMutableString string];
            for (NSString *rawLine in [rawOut componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]]) {
                NSString *line = [rawLine stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                if (![line hasPrefix:@"{"]) continue;
                NSDictionary *evt = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
                if (![evt isKindOfClass:[NSDictionary class]]) continue;
                NSString *type = evt[@"event"];
                if ([type isEqualToString:@"step_update"] && [evt[@"step_update"] isKindOfClass:[NSDictionary class]]) {
                    NSString *delta = evt[@"step_update"][@"text_delta"];
                    if ([delta isKindOfClass:[NSString class]]) [deltaText appendString:delta];
                } else if ([type isEqualToString:@"result"] && [evt[@"result"] isKindOfClass:[NSDictionary class]]) {
                    NSDictionary *resObj = evt[@"result"];
                    NSString *resp = resObj[@"response"];
                    if ([resp isKindOfClass:[NSString class]] && resp.length) reply = resp;
                    NSString *errStr = resObj[@"error"];
                    if ([errStr isKindOfClass:[NSString class]] && errStr.length) agyStreamError = errStr;
                }
            }
            if (!reply.length && deltaText.length) reply = deltaText;
            reply = [reply stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        } else if ([fm fileExistsAtPath:outFile]) {
            reply = [[NSString stringWithContentsOfFile:outFile encoding:NSUTF8StringEncoding error:nil] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        } else {
            reply = [[[NSString alloc] initWithData:stdoutData encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        }
        NSString *errText = [[[NSString alloc] initWithData:stderrData encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        [fm removeItemAtPath:tmpDir error:nil];

        if (t.terminationStatus == 0 && reply.length && !agyStreamError.length) {
            [self resolveLocalCliId:reqId payload:@{ @"ok": @YES, @"reply": reply }];
        } else {
            NSString *msg = agyStreamError.length ? agyStreamError : (errText.length ? errText : (reply.length ? reply : @"本机 CLI 未返回有效内容，请检查代理或登录态"));
            if (msg.length > 320) msg = [msg substringFromIndex:msg.length - 320];
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": msg }];
        }
    });
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
    NSDictionary *req = message.body;
    BOOL sameOrigin = message.frameInfo.isMainFrame &&
        [origin.protocol isEqual:self.targetURL.scheme] &&
        [origin.host isEqual:self.targetURL.host] &&
        origin.port == self.targetURL.port.integerValue &&
        [req isKindOfClass:NSDictionary.class];

    if ([message.name isEqualToString:@"localSkills"]) {
        if (!sameOrigin) {
            reply(@{ @"ok": @NO, @"error": @"请求来源无效" }, nil);
            return;
        }
        NSString *op = [req[@"op"] isKindOfClass:NSString.class] ? req[@"op"] : @"list";
        if ([op isEqualToString:@"saveZip"]) {
            NSString *b64 = [req[@"zipBase64"] isKindOfClass:NSString.class] ? req[@"zipBase64"] : @"";
            NSString *fname = [req[@"filename"] isKindOfClass:NSString.class] && [req[@"filename"] length] ? req[@"filename"] : @"skill.zip";
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
            if (!bytes.length) { reply(@{ @"ok": @NO, @"error": @"安装包内容为空" }, nil); return; }
            NSSavePanel *panel = [NSSavePanel savePanel];
            panel.nameFieldStringValue = [fname lastPathComponent];
            [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse answer) {
                if (answer != NSModalResponseOK || !panel.URL) {
                    reply(@{ @"ok": @NO, @"cancelled": @YES }, nil);
                    return;
                }
                BOOL ok = [bytes writeToURL:panel.URL options:NSDataWritingAtomic error:NULL];
                reply(ok ? @{ @"ok": @YES } : @{ @"ok": @NO, @"error": @"无法写入所选位置" }, nil);
            }];
            return;
        }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSDictionary *res = nil;
            if ([op isEqualToString:@"list"]) {
                res = vfListLocalSkills([req[@"slug"] isKindOfClass:NSString.class] ? req[@"slug"] : nil);
            } else if ([op isEqualToString:@"sync"]) {
                NSString *slug = [req[@"slug"] isKindOfClass:NSString.class] ? req[@"slug"] : @"";
                NSString *vhash = [req[@"versionHash"] isKindOfClass:NSString.class] ? req[@"versionHash"] : @"";
                NSString *b64 = [req[@"zipBase64"] isKindOfClass:NSString.class] ? req[@"zipBase64"] : @"";
                res = vfSyncLocalSkill(slug, vhash, b64, req);
            } else if ([op isEqualToString:@"packLocal"]) {
                NSString *slug = [req[@"slug"] isKindOfClass:NSString.class] ? req[@"slug"] : @"";
                res = vfPackLocalSkill(slug);
            } else {
                res = @{ @"ok": @NO, @"error": @"不支持的本地操作" };
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                reply(res ?: @{ @"ok": @NO, @"error": @"操作失败" }, nil);
            });
        });
        return;
    }

    if (!sameOrigin || ![req[@"prompt"] isKindOfClass:NSString.class] ||
        ![req[@"prompt"] length] || [req[@"prompt"] length] > 32000 ||
        ![req[@"face"] isKindOfClass:NSString.class] || [req[@"face"] length] > 17*1024*1024 ||
        ([req[@"face"] length] && ![req[@"face"] hasPrefix:@"data:image/"])) {
        reply(coverError(@"blocked"), nil);
        return;
    }
    if ([req[@"op"] isEqual:@"export"]) {
        NSString *image = req[@"face"];
        BOOL png = [image hasPrefix:@"data:image/png;base64,"];
        if (!png && ![image hasPrefix:@"data:image/jpeg;base64,"]) { reply(coverError(@"invalid"), nil); return; }
        NSString *encoded = [image substringFromIndex:[image rangeOfString:@","].location+1];
        NSData *bytes = [[NSData alloc] initWithBase64EncodedString:encoded options:0];
        if (!bytes.length || ![NSBitmapImageRep imageRepWithData:bytes]) { reply(coverError(@"invalid"), nil); return; }
        NSSavePanel *panel = NSSavePanel.savePanel;
        panel.nameFieldStringValue = png ? @"封面.png" : @"封面.jpg";
        [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse answer) {
            if (answer != NSModalResponseOK) { reply(coverError(@"cancel"), nil); return; }
            reply([bytes writeToURL:panel.URL options:NSDataWritingAtomic error:NULL] ? @{@"ok":@YES} : coverError(@"write"), nil);
        }];
        return;
    }
    if (self.coverBusy) { reply(coverError(@"busy"), nil); return; }
    self.coverBusy = YES;
    NSAlert *alert = NSAlert.new;
    alert.messageText = @"用本机 Codex 生成 1 张封面？";
    alert.informativeText = [NSString stringWithFormat:@"将本次设计要求%@交给 Codex，使用当前登录账号额度。生成的图片会保存到团队工作台。", [req[@"face"] length] ? @"和所选参考图" : @""];
    [alert addButtonWithTitle:@"生成 1 张"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse answer) {
        if (answer != NSAlertFirstButtonReturn) { self.coverBusy = NO; reply(coverError(@"cancel"), nil); return; }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
            NSString *binary = [self resolveCliBinary:NO];
            NSDictionary *result = runCoverCodex(binary, [self localCliEnvironment], req);
            // Only startup can be retried. Once turn/start was attempted, never re-submit.
            if ([result[@"code"] isEqual:@"startup"]) {
                NSMutableDictionary *next = [runCoverCodex(binary, [self localCliEnvironment], req) mutableCopy];
                next[@"restarted"] = @YES;
                result = next;
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                self.coverBusy = NO;
                reply(result, nil);
            });
        });
    }];
}

- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
    if ([message.name isEqual:@"reviewUpload"]) {
        NSURL *url = message.webView.URL;
        if (message.frameInfo.isMainFrame && [url.scheme isEqual:self.targetURL.scheme] &&
            [url.host isEqual:self.targetURL.host] && url.port.integerValue == self.targetURL.port.integerValue &&
            [message.body isKindOfClass:NSNumber.class]) {
            [self setReviewUploading:[message.body boolValue]];
        }
        return;
    }
    if ([message.name isEqualToString:@"localCli"]) {
        if ([message.body isKindOfClass:[NSDictionary class]]) {
            [self handleLocalCliMessage:(NSDictionary *)message.body];
        }
        return;
    }
    if (![message.name isEqualToString:@"notify"]) return;
    [NSApp requestUserAttention:NSInformationalRequest];
    NSDictionary *payload = [message.body isKindOfClass:[NSDictionary class]] ? message.body : @{};
    NSString *title = [payload[@"title"] isKindOfClass:[NSString class]] ? payload[@"title"] : @"有一条视频待审";
    NSString *body = [payload[@"body"] isKindOfClass:[NSString class]] ? payload[@"body"] : @"";
    NSString *script = [NSString stringWithFormat:@"display notification \"%@\" with title \"%@\"",
        [body stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""],
        [title stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""]];
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/osascript"];
    task.arguments = @[@"-e", script];
    [task launchAndReturnError:nil];
}

@end

int main(int argc, const char * argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        AppDelegate *delegate = [[AppDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
