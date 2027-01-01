#import <WebKit/WebKit.h>

static NSDictionary *wechatBusinessError(NSString *message) {
    return @{@"ok": @NO, @"error": message};
}

// Only this bundled module can be invoked. No page-supplied values enter the process.
static NSDictionary *scanWechatBusinessLocally(void) {
    NSString *resources = NSBundle.mainBundle.resourcePath;
    if (![NSBundle.mainBundle pathForResource:@"wechat-business-reader" ofType:@"mjs"])
        return wechatBusinessError(@"缺少微信读取组件，请更新工作台客户端。");

    NSString *node = nil;
    for (NSString *path in @[[resources stringByAppendingPathComponent:@"bin/node"],
                             @"/opt/homebrew/bin/node", @"/usr/local/bin/node"]) {
        if ([NSFileManager.defaultManager isExecutableFileAtPath:path]) {
            node = path;
            break;
        }
    }
    if (!node) return wechatBusinessError(@"本机缺少 Node.js，请安装后重试。");

    NSTask *task = NSTask.new;
    task.executableURL = [NSURL fileURLWithPath:node];
    task.currentDirectoryURL = [NSURL fileURLWithPath:resources];
    task.arguments = @[@"--input-type=module", @"--eval",
        (@"import {scanWechatBusiness} from './wechat-business-reader.mjs';"
         "try { process.stdout.write(JSON.stringify(await scanWechatBusiness())); }"
         "catch (error) {"
         "  if (error?.code !== 'WECHAT_READER_UNAVAILABLE') throw error;"
         "  process.stdout.write(JSON.stringify({unavailable:error.message}));"
         "}")];
    NSString *home = NSHomeDirectory();
    task.environment = @{
        @"HOME": home,
        @"CODEX_HOME": NSProcessInfo.processInfo.environment[@"CODEX_HOME"] ?: [home stringByAppendingPathComponent:@".codex"],
        @"PATH": [NSString stringWithFormat:@"%@:%@/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                  node.stringByDeletingLastPathComponent, home],
        @"LANG": @"zh_CN.UTF-8",
        @"TMPDIR": NSTemporaryDirectory()
    };
    NSPipe *output = NSPipe.pipe;
    task.standardOutput = output;
    task.standardInput = NSFileHandle.fileHandleWithNullDevice;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:NULL]) return wechatBusinessError(@"无法启动微信读取组件，请检查本机 Node.js。");

    __weak NSTask *pending = task;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 180 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSTask *running = pending;
        if (running.running) [running terminate];
    });
    NSData *data = [output.fileHandleForReading readDataToEndOfFileAndReturnError:NULL];
    [task waitUntilExit];
    if (task.terminationReason == NSTaskTerminationReasonUncaughtSignal)
        return wechatBusinessError(@"微信读取超时或已中断，请稍后重试。");
    NSDictionary *result = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
    // Only the reader's public, fixed Chinese diagnostics may reach the page.
    if (task.terminationStatus == 0 && [result isKindOfClass:NSDictionary.class] &&
        [result[@"unavailable"] isKindOfClass:NSString.class]) return wechatBusinessError(result[@"unavailable"]);
    if (task.terminationStatus != 0 || ![result isKindOfClass:NSDictionary.class] ||
        ![result[@"items"] isKindOfClass:NSArray.class] || ![result[@"warnings"] isKindOfClass:NSArray.class])
        return wechatBusinessError(@"无法读取微信，请检查本机微信登录状态和读取工具后重试。");
    return @{@"ok": @YES, @"items": result[@"items"], @"warnings": result[@"warnings"]};
}

@interface WechatBusinessReader : NSObject <WKScriptMessageHandlerWithReply, NSURLSessionTaskDelegate>
@property (strong) NSURL *origin;
@property (weak) WKWebView *webView;
@property BOOL busy;
@end

@implementation WechatBusinessReader

- (BOOL)isWorkbenchPage:(WKScriptMessage *)message {
    NSURL *page = self.webView.URL;
    WKSecurityOrigin *source = message.frameInfo.securityOrigin;
    NSString *scheme = self.origin.scheme.lowercaseString;
    NSString *host = self.origin.host.lowercaseString;
    NSInteger standard = [scheme isEqual:@"https"] ? 443 : [scheme isEqual:@"http"] ? 80 : 0;
    NSInteger port = self.origin.port ? self.origin.port.integerValue : standard;
    return standard && port > 0 && host.length && message.frameInfo.isMainFrame && message.webView == self.webView &&
        [source.protocol.lowercaseString isEqual:scheme] && [source.host.lowercaseString isEqual:host] &&
        (source.port ?: standard) == port && [page.scheme.lowercaseString isEqual:scheme] &&
        [page.host.lowercaseString isEqual:host] && (page.port ? page.port.integerValue : standard) == port;
}

// Never forward a login cookie to a redirect target, even on the same host.
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completionHandler {
    completionHandler(nil);
}

- (void)loginCookie:(void (^)(NSString *))completion {
    WKHTTPCookieStore *store = self.webView.configuration.websiteDataStore.httpCookieStore;
    if (!store) { completion(nil); return; }
    [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        for (NSHTTPCookie *cookie in cookies) {
            if (![cookie.name isEqual:@"workbench_account"] || !cookie.HTTPOnly || !cookie.value.length ||
                ![cookie.domain.lowercaseString isEqual:self.origin.host.lowercaseString] || ![cookie.path isEqual:@"/"] ||
                (cookie.secure && ![self.origin.scheme.lowercaseString isEqual:@"https"]) ||
                (cookie.expiresDate && cookie.expiresDate.timeIntervalSinceNow <= 0)) continue;
            completion([NSHTTPCookie requestHeaderFieldsWithCookies:@[cookie]][@"Cookie"]);
            return;
        }
        completion(nil);
    }];
}

- (void)authorize:(WKScriptMessage *)message actorId:(NSString *)actorId completion:(void (^)(BOOL))completion {
    if (![self isWorkbenchPage:message]) { completion(NO); return; }
    [self loginCookie:^(NSString *cookie) {
        if (!cookie.length) { completion(NO); return; }
        NSURL *url = [NSURL URLWithString:@"/api/workbench" relativeToURL:self.origin].absoluteURL;
        NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
        request.HTTPMethod = @"POST";
        [request setValue:cookie forHTTPHeaderField:@"Cookie"];
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        request.HTTPBody = [@"{\"action\":\"wechat.authorize\",\"input\":{}}" dataUsingEncoding:NSUTF8StringEncoding];

        NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        config.HTTPShouldSetCookies = NO;
        config.HTTPCookieStorage = nil;
        config.URLCredentialStorage = nil;
        config.URLCache = nil;
        config.timeoutIntervalForResource = 15;
        NSURLSession *session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:NSOperationQueue.mainQueue];
        [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
            [session finishTasksAndInvalidate];
            if (error || ![response isKindOfClass:NSHTTPURLResponse.class] || ![response.URL isEqual:url] ||
                ((NSHTTPURLResponse *)response).statusCode != 200 || !data.length) { completion(NO); return; }
            NSDictionary *body = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
            if (![body isKindOfClass:NSDictionary.class] || body[@"ok"] != (__bridge id)kCFBooleanTrue ||
                ![body[@"actorId"] isEqual:actorId]) { completion(NO); return; }
            // A logout or account switch may also happen while the POST is in flight.
            [self loginCookie:^(NSString *current) {
                completion([cookie isEqual:current] && [self isWorkbenchPage:message]);
            }];
        }] resume];
    }];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    NSDictionary *input = message.body;
    if (![self isWorkbenchPage:message] || ![input isKindOfClass:NSDictionary.class] || input.count != 1 ||
        ![input[@"actorId"] isKindOfClass:NSString.class] || ![input[@"actorId"] length]) {
        reply(wechatBusinessError(@"请求无效，请从工作台重新发起。"), nil);
        return;
    }
    if (self.busy) { reply(wechatBusinessError(@"正在读取微信，请稍后再试。"), nil); return; }
    self.busy = YES;
    NSString *actorId = input[@"actorId"];
    NSDictionary *denied = wechatBusinessError(@"无法确认超级管理员权限，请检查网络和登录账号后重试。");
    [self authorize:message actorId:actorId completion:^(BOOL allowed) {
        if (!allowed) { self.busy = NO; reply(denied, nil); return; }
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSDictionary *result = scanWechatBusinessLocally();
            dispatch_async(dispatch_get_main_queue(), ^{
                [self authorize:message actorId:actorId completion:^(BOOL stillAllowed) {
                    self.busy = NO;
                    reply(stillAllowed ? result : denied, nil);
                }];
            });
        });
    }];
}
@end
