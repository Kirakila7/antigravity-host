#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply>
@property NSWindow *window;
@property WKWebView *webView;
@property NSStatusItem *statusItem;
@property NSTask *hostTask;
@property NSInteger port;
@end

@implementation AppDelegate

- (NSString *)findNodeBinary {
    NSArray<NSString *> *candidates = @[
        @"/opt/homebrew/bin/node",
        @"/usr/local/bin/node",
        @"/usr/bin/node",
        [NSHomeDirectory() stringByAppendingPathComponent:@".volta/bin/node"]
    ];
    for (NSString *p in candidates) {
        if ([NSFileManager.defaultManager isExecutableFileAtPath:p]) return p;
    }
    return @"/usr/bin/env";
}

- (void)setupMainMenu {
    NSMenu *mainMenu = [[NSMenu alloc] initWithTitle:@""];

    NSMenuItem *appItem = [[NSMenuItem alloc] initWithTitle:@"AntigravityHost" action:nil keyEquivalent:@""];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"AntigravityHost"];
    [appMenu addItemWithTitle:@"刷新界面" action:@selector(reloadPage:) keyEquivalent:@"r"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"隐藏 AntigravityHost" action:@selector(hide:) keyEquivalent:@"h"];
    [appMenu addItemWithTitle:@"退出 AntigravityHost" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenuItem *editItem = [[NSMenuItem alloc] initWithTitle:@"编辑" action:nil keyEquivalent:@""];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"重做" action:@selector(redo:) keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];

    NSMenuItem *winItem = [[NSMenuItem alloc] initWithTitle:@"窗口" action:nil keyEquivalent:@""];
    NSMenu *winMenu = [[NSMenu alloc] initWithTitle:@"窗口"];
    [winMenu addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [winMenu addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    winItem.submenu = winMenu;
    [mainMenu addItem:winItem];

    NSApp.mainMenu = mainMenu;
}

- (void)setupStatusBar {
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    self.statusItem.button.title = @"✦ AGY";
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"AntigravityHost"];
    [menu addItemWithTitle:@"显示主窗口" action:@selector(showMain:) keyEquivalent:@""];
    [menu addItemWithTitle:@"在浏览器打开" action:@selector(openInBrowser:) keyEquivalent:@""];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItemWithTitle:@"退出 AntigravityHost" action:@selector(terminate:) keyEquivalent:@"q"];
    self.statusItem.menu = menu;
}

- (void)showMain:(id)sender {
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)reloadPage:(id)sender {
    [self.webView reload];
}

- (BOOL)isHostFrame:(WKFrameInfo *)frame {
    WKSecurityOrigin *origin = frame.securityOrigin;
    return frame.mainFrame && [origin.protocol isEqualToString:@"http"] &&
        [origin.host isEqualToString:@"127.0.0.1"] && origin.port == self.port;
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
 initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completionHandler {
    if (![self isHostFrame:frame]) {
        completionHandler(nil);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = NO;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        completionHandler(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (![self isHostFrame:message.frameInfo] || ![message.body isKindOfClass:NSDictionary.class]) {
        reply(nil, @"Invalid transcript request.");
        return;
    }
    NSString *name = message.body[@"filename"], *text = message.body[@"text"];
    if (![name isKindOfClass:NSString.class] || ![text isKindOfClass:NSString.class] ||
        ![@[@"md", @"json"] containsObject:name.pathExtension]) {
        reply(nil, @"Invalid transcript format.");
        return;
    }
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.nameFieldStringValue = name.lastPathComponent;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        NSError *error = nil;
        if (result == NSModalResponseOK) [text writeToURL:panel.URL atomically:YES encoding:NSUTF8StringEncoding error:&error];
        reply(error ? nil : @(result == NSModalResponseOK), error.localizedDescription);
    }];
}

- (void)openInBrowser:(id)sender {
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/", (long)self.port]];
    [NSWorkspace.sharedWorkspace openURL:url];
}

- (void)startHostDaemon {
    NSString *cliPath = [NSBundle.mainBundle pathForResource:@"cli" ofType:@"js" inDirectory:@"host/bin"];
    if (!cliPath.length) return;
    NSString *nodeBin = [self findNodeBinary];
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:nodeBin];
    if ([nodeBin isEqualToString:@"/usr/bin/env"]) {
        task.arguments = @[@"node", cliPath, @"--port", [NSString stringWithFormat:@"%ld", (long)self.port], @"--lan"];
    } else {
        task.arguments = @[cliPath, @"--port", [NSString stringWithFormat:@"%ld", (long)self.port], @"--lan"];
    }
    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    env[@"PATH"] = @"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
    task.environment = env;
    task.standardOutput = [NSFileHandle fileHandleWithNullDevice];
    task.standardError = [NSFileHandle fileHandleWithNullDevice];
    if ([task launchAndReturnError:nil]) {
        self.hostTask = task;
    }
}

- (void)loadWhenReadyAttempt:(NSInteger)attempt {
    NSURL *health = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/api/health", (long)self.port]];
    [[NSURLSession.sharedSession dataTaskWithURL:health completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)resp;
        if (!err && http.statusCode == 200) {
            dispatch_async(dispatch_get_main_queue(), ^{
                NSURL *appUrl = [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld/", (long)self.port]];
                [self.webView loadRequest:[NSURLRequest requestWithURL:appUrl]];
            });
            return;
        }
        if (attempt < 25) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                [self loadWhenReadyAttempt:attempt + 1];
            });
        }
    }] resume];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    self.port = 4173;
    [self setupMainMenu];
    [self setupStatusBar];
    [self startHostDaemon];

    NSRect screen = NSScreen.mainScreen.visibleFrame;
    CGFloat w = MIN(1260, screen.size.width - 60);
    CGFloat h = MIN(820, screen.size.height - 60);
    NSRect frame = NSMakeRect(NSMidX(screen) - w / 2.0, NSMidY(screen) - h / 2.0, w, h);

    self.window = [[NSWindow alloc] initWithContentRect:frame
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"AntigravityHost";
    self.window.delegate = self;
    self.window.minSize = NSMakeSize(420, 560);

    WKWebViewConfiguration *cfg = [WKWebViewConfiguration new];
    [cfg.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"saveTranscript"];
    cfg.websiteDataStore = WKWebsiteDataStore.defaultDataStore;
    self.webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, w, h) configuration:cfg];
    self.webView.UIDelegate = self;
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.window.contentView = self.webView;

    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self loadWhenReadyAttempt:0];
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    [sender orderOut:nil];
    return NO;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    [self showMain:nil];
    return YES;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    if (self.hostTask && self.hostTask.isRunning) {
        [self.hostTask terminate];
    }
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        AppDelegate *delegate = [AppDelegate new];
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
