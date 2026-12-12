#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import <sys/socket.h>
#import <unistd.h>

@interface AppDelegate : NSObject <NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler>
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) NSTask *serverTask;
@property (strong) NSURL *targetURL;
@property (strong) NSDictionary<NSString *, NSString *> *bundledEnv;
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
    int port = self.targetURL.port ? self.targetURL.port.intValue : 4173;
    if (attempt < 25 && ![self isPortOpen:port] && ([self.targetURL.host isEqualToString:@"127.0.0.1"] || [self.targetURL.host isEqualToString:@"localhost"])) {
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
    [appMenu addItemWithTitle:@"刷新工作台" action:@selector(reloadPage) keyEquivalent:@"r"];
    [appMenu addItemWithTitle:@"检查更新…" action:@selector(checkForUpdatesManual) keyEquivalent:@""];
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
    [self.webView reload];
}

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

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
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
    self.window.minSize = NSMakeSize(960, 640);

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
    [config.userContentController addScriptMessageHandler:self name:@"notify"];
    [config.userContentController addScriptMessageHandler:self name:@"localCli"];
    self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.UIDelegate = self;
    self.webView.navigationDelegate = self;
    [self.window.contentView addSubview:self.webView];

    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self loadWorkbenchWithAttempt:0];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self checkForUpdatesInteractive:NO];
    });
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    [self.serverTask terminate];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    NSString *msg = error.localizedDescription ?: @"网络连接失败";
    NSString *urlStr = self.targetURL.absoluteString ?: @"";
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html><head><meta charset='utf-8'><style>"
        "body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#fafafa;color:#111}"
        ".box{max-width:420px;padding:28px;border:1px solid #e5e5e5;border-radius:12px;background:#fff;text-align:center}"
        "h3{margin:0 0 8px;font-size:16px}p{margin:0 0 14px;color:#666;font-size:13px;line-height:1.5}"
        "button{padding:8px 18px;border-radius:8px;border:0;background:#111;color:#fff;font-size:13px;cursor:pointer}"
        "</style></head><body><div class='box'><h3>暂时无法连接工作台</h3><p>%@<br><small style='color:#999'>%@</small></p>"
        "<p style='font-size:12px;color:#888'>如果开启了全局代理，请尝试切换为规则模式或将 118.196.95.140 加入直连。</p>"
        "<button onclick=\"location.href='%@'\">重新连接</button></div></body></html>",
        msg, urlStr, urlStr];
    [self.webView loadHTMLString:html baseURL:nil];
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
        NSString *home = NSHomeDirectory();
        BOOL isAgy = [provider isEqualToString:@"antigravity-cli"] || [provider isEqualToString:@"gemini-cli"];
        NSString *binPath = [home stringByAppendingPathComponent:(isAgy ? @".local/bin/agy" : @".local/bin/codex")];
        if (![fm isExecutableFileAtPath:binPath]) {
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": [NSString stringWithFormat:@"本机未安装 %@，请先在终端安装", isAgy ? @"Antigravity CLI (agy)" : @"Codex CLI (codex)"] }];
            return;
        }
        NSMutableDictionary<NSString *, NSString *> *env = [self localCliEnvironment];
        if ([op isEqualToString:@"check"]) {
            NSTask *t = [[NSTask alloc] init];
            t.executableURL = [NSURL fileURLWithPath:binPath];
            t.arguments = @[@"--version"];
            t.environment = env;
            NSPipe *outPipe = [NSPipe pipe];
            t.standardOutput = outPipe;
            t.standardError = [NSPipe pipe];
            NSError *err = nil;
            if (![t launchAndReturnError:&err]) {
                [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": err.localizedDescription ?: @"无法启动本机 CLI" }];
                return;
            }
            [t waitUntilExit];
            NSData *d = [[outPipe fileHandleForReading] readDataToEndOfFile];
            NSString *ver = [[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"ok";
            [self resolveLocalCliId:reqId payload:@{ @"ok": @YES, @"detail": [NSString stringWithFormat:@"本机 %@ CLI 已就绪（%@）", isAgy ? @"Antigravity" : @"Codex", ver] }];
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

        if (isAgy) {
            [args addObjectsFromArray:@[@"-p", fullPrompt, @"--output-format", @"text", @"--mode", @"plan", @"--disable-slash-commands"]];
            if (model.length && ![model isEqualToString:@"default"]) {
                [args addObjectsFromArray:@[@"--model", model]];
            }
        } else {
            [args addObjectsFromArray:@[@"exec", @"--skip-git-repo-check", @"--ephemeral", @"-s", @"read-only", @"-c", @"approval_policy=\"never\""]];
            if (model.length && ![model isEqualToString:@"default"]) {
                [args addObjectsFromArray:@[@"-m", model]];
            }
            [args addObjectsFromArray:@[@"-o", outFile, @"-"]];
        }
        t.arguments = args;

        NSError *launchErr = nil;
        if (![t launchAndReturnError:&launchErr]) {
            [fm removeItemAtPath:tmpDir error:nil];
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": launchErr.localizedDescription ?: @"启动本机 CLI 失败" }];
            return;
        }
        if (!isAgy) {
            NSData *inData = [fullPrompt dataUsingEncoding:NSUTF8StringEncoding];
            if (inData) [[inPipe fileHandleForWriting] writeData:inData];
        }
        [[inPipe fileHandleForWriting] closeFile];
        NSData *stdoutData = [[outPipe fileHandleForReading] readDataToEndOfFile];
        NSData *stderrData = [[errPipe fileHandleForReading] readDataToEndOfFile];
        [t waitUntilExit];

        NSString *reply = @"";
        if (!isAgy && [fm fileExistsAtPath:outFile]) {
            reply = [[NSString stringWithContentsOfFile:outFile encoding:NSUTF8StringEncoding error:nil] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        } else {
            reply = [[[NSString alloc] initWithData:stdoutData encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        }
        NSString *errText = [[[NSString alloc] initWithData:stderrData encoding:NSUTF8StringEncoding] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] ?: @"";
        [fm removeItemAtPath:tmpDir error:nil];

        if (t.terminationStatus == 0 && reply.length) {
            [self resolveLocalCliId:reqId payload:@{ @"ok": @YES, @"reply": reply }];
        } else {
            NSString *msg = errText.length ? errText : (reply.length ? reply : @"本机 CLI 未返回有效内容，请检查代理或登录态");
            if (msg.length > 300) msg = [msg substringFromIndex:msg.length - 300];
            [self resolveLocalCliId:reqId payload:@{ @"ok": @NO, @"error": msg }];
        }
    });
}

- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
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
