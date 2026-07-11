#import <Cocoa/Cocoa.h>
#import <fcntl.h>
#import <float.h>
#import <math.h>
#import <sys/file.h>
#import <sys/stat.h>
#import <unistd.h>

static int CARMenuLockFD = -1;

static NSDictionary *CARQuotaWindow(NSDictionary *account, BOOL weekly) {
  NSArray *windows = [account[@"windows"] isKindOfClass:NSArray.class] ? account[@"windows"] : @[];
  NSDictionary *best = nil;
  double bestDistance = DBL_MAX;
  double targetMinutes = weekly ? 10080.0 : 300.0;
  for (id value in windows) {
    if (![value isKindOfClass:NSDictionary.class]) continue;
    NSDictionary *window = value;
    id durationValue = window[@"windowDurationMins"];
    if (![durationValue isKindOfClass:NSNumber.class]) continue;
    double duration = [durationValue doubleValue];
    BOOL matches = weekly ? (duration >= 6.0 * 24.0 * 60.0 && duration <= 8.0 * 24.0 * 60.0)
                          : (duration >= 4.0 * 60.0 && duration <= 6.0 * 60.0);
    double distance = fabs(duration - targetMinutes);
    if (matches && distance < bestDistance) {
      best = window;
      bestDistance = distance;
    }
  }
  return best;
}

static NSDate *CARResetDate(id resetsAt) {
  if (![resetsAt isKindOfClass:NSNumber.class]) return nil;
  double timestamp = [resetsAt doubleValue];
  if (!isfinite(timestamp) || timestamp <= 0.0) return nil;
  if (timestamp >= 100000000000.0) timestamp /= 1000.0;
  return [NSDate dateWithTimeIntervalSince1970:timestamp];
}

static NSString *CARResetText(id resetsAt, BOOL compact, NSDate *now) {
  NSDate *date = CARResetDate(resetsAt);
  if (!date) return @"未知";
  NSCalendar *calendar = NSCalendar.currentCalendar;
  NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
  formatter.locale = [NSLocale localeWithLocaleIdentifier:@"zh_CN"];
  if ([calendar isDate:date inSameDayAsDate:now]) {
    formatter.dateFormat = compact ? @"HH:mm" : @"今天 HH:mm";
  } else if ([calendar isDate:date
                 inSameDayAsDate:[calendar dateByAddingUnit:NSCalendarUnitDay
                                                      value:1
                                                     toDate:now
                                                    options:0]]) {
    formatter.dateFormat = compact ? @"明天HH:mm" : @"明天 HH:mm";
  } else {
    formatter.dateFormat = compact ? @"M/d HH:mm" : @"M月d日 HH:mm";
  }
  return [formatter stringFromDate:date];
}

static NSString *CARRemainingText(NSDictionary *window) {
  id remaining = window[@"remainingPercent"];
  return [remaining isKindOfClass:NSNumber.class]
      ? [NSString stringWithFormat:@"%@%%", remaining]
      : @"未知";
}

static NSString *CARStatusTitle(NSDictionary *account, NSDate *now) {
  if (!account) return @"⇄ --";
  NSDictionary *shortWindow = CARQuotaWindow(account, NO);
  NSDictionary *weeklyWindow = CARQuotaWindow(account, YES);
  NSString *shortRemaining = shortWindow ? CARRemainingText(shortWindow) : @"--";
  NSString *reset = CARResetText(shortWindow[@"resetsAt"], YES, now);
  NSString *weeklyRemaining = weeklyWindow ? CARRemainingText(weeklyWindow) : @"未知";
  return [NSString stringWithFormat:@"⇄ 5h%@ ↻%@ · 周%@",
                                    shortRemaining, reset, weeklyRemaining];
}

static NSString *CARQuotaDetailTitle(NSString *label, NSDictionary *window, NSDate *now) {
  if (!window) return [NSString stringWithFormat:@"    %@：未知", label];
  return [NSString stringWithFormat:@"    %@：%@ · 重置 %@",
                                    label,
                                    CARRemainingText(window),
                                    CARResetText(window[@"resetsAt"], NO, now)];
}

static BOOL CARAcquireSingleInstanceLock(void) {
  NSString *directory = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/CodexAccountRouter"];
  [NSFileManager.defaultManager createDirectoryAtPath:directory
                          withIntermediateDirectories:YES
                                           attributes:@{NSFilePosixPermissions: @0700}
                                                error:nil];
  NSString *lockPath = [directory stringByAppendingPathComponent:@"menu.lock"];
  CARMenuLockFD = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR, 0600);
  if (CARMenuLockFD < 0) return NO;
  fchmod(CARMenuLockFD, 0600);
  if (flock(CARMenuLockFD, LOCK_EX | LOCK_NB) != 0) {
    close(CARMenuLockFD);
    CARMenuLockFD = -1;
    return NO;
  }
  return YES;
}

@interface CARAppDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSTimer *timer;
@property(nonatomic, assign) BOOL taskRunning;
@property(nonatomic, assign) BOOL refreshPending;
@end

@implementation CARAppDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
  self.statusItem.button.title = @"⇄ --";
  [self rebuildMenu];
  self.timer = [NSTimer scheduledTimerWithTimeInterval:15.0
                                                target:self
                                              selector:@selector(refreshInBackground)
                                              userInfo:nil
                                               repeats:YES];
  [self refreshInBackground];
}

- (NSString *)runtimeRoot {
  NSString *override = NSProcessInfo.processInfo.environment[@"CAR_RUNTIME_DIR"];
  if (override.length > 0) return override.stringByExpandingTildeInPath;
  return [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/CodexAccountRouter"];
}

- (NSString *)routerctlPath {
  NSString *override = NSProcessInfo.processInfo.environment[@"CAR_ROUTERCTL_PATH"];
  if (override.length > 0) {
    NSString *expanded = override.stringByExpandingTildeInPath;
    if ([NSFileManager.defaultManager fileExistsAtPath:expanded]) return expanded;
  }
  NSString *bundled = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"router/bin/routerctl.mjs"];
  if ([NSFileManager.defaultManager fileExistsAtPath:bundled]) return bundled;
  return nil;
}

- (NSString *)nodePath {
  NSArray<NSString *> *candidates = @[@"/opt/homebrew/bin/node", @"/usr/local/bin/node", @"/usr/bin/node"];
  for (NSString *candidate in candidates) {
    if ([NSFileManager.defaultManager isExecutableFileAtPath:candidate]) return candidate;
  }
  return nil;
}

- (NSDictionary *)readState {
  NSString *path = [[self runtimeRoot] stringByAppendingPathComponent:@"state.json"];
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (!data) return nil;
  id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [object isKindOfClass:NSDictionary.class] ? object : nil;
}

- (void)refreshInBackground {
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"refresh", @"--json"] showFailure:NO completion:^(BOOL success) {
    [weakSelf rebuildMenu];
  }];
}

- (void)rebuildMenu {
  NSDictionary *state = [self readState];
  NSMenu *menu = [[NSMenu alloc] init];
  if (state) {
    NSArray *accounts = state[@"accounts"] ?: @[];
    NSDictionary *desktop = state[@"desktop"] ?: @{};
    NSString *currentId = desktop[@"currentAccountId"];
    NSDictionary *current = nil;
    for (NSDictionary *account in accounts) {
      if ([account[@"id"] isEqual:currentId]) current = account;
    }
    self.statusItem.button.title = CARStatusTitle(current, NSDate.date);
    NSDictionary *currentShortWindow = CARQuotaWindow(current, NO);
    NSDictionary *currentWeeklyWindow = CARQuotaWindow(current, YES);
    self.statusItem.button.toolTip = [NSString stringWithFormat:@"Codex 账号路由器\n%@\n%@",
        CARQuotaDetailTitle(@"5 小时额度", currentShortWindow, NSDate.date),
        CARQuotaDetailTitle(@"周额度", currentWeeklyWindow, NSDate.date)];

    for (NSDictionary *account in accounts) {
      NSString *accountId = account[@"id"] ?: @"";
      NSString *label = account[@"label"] ?: accountId;
      id remaining = account[@"effectiveRemainingPercent"];
      BOOL loggedIn = [account[@"loggedIn"] boolValue];
      NSMutableArray<NSString *> *badges = [NSMutableArray array];
      if ([accountId isEqual:currentId]) [badges addObject:@"当前"];
      if ([account[@"reportAccount"] boolValue]) [badges addObject:@"日报"];
      NSString *remainingText = loggedIn
          ? ([remaining isKindOfClass:NSNumber.class] ? [NSString stringWithFormat:@"%@%%", remaining] : @"额度未知")
          : @"未登录";
      NSString *badgeText = badges.count ? [NSString stringWithFormat:@" · %@", [badges componentsJoinedByString:@" · "]] : @"";
      NSString *title = [NSString stringWithFormat:@"%@  %@%@", label, remainingText, badgeText];
      NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title
                                                   action:(loggedIn ? @selector(switchAccount:) : @selector(loginAccount:))
                                            keyEquivalent:@""];
      item.target = self;
      item.representedObject = accountId;
      item.enabled = !self.taskRunning && (!loggedIn || ![accountId isEqual:currentId]);
      [menu addItem:item];
      if (loggedIn) {
        NSDate *now = NSDate.date;
        NSMenuItem *shortQuota = [[NSMenuItem alloc]
            initWithTitle:CARQuotaDetailTitle(@"5 小时额度", CARQuotaWindow(account, NO), now)
                   action:nil
            keyEquivalent:@""];
        shortQuota.enabled = NO;
        [menu addItem:shortQuota];
        NSMenuItem *weeklyQuota = [[NSMenuItem alloc]
            initWithTitle:CARQuotaDetailTitle(@"周额度", CARQuotaWindow(account, YES), now)
                   action:nil
            keyEquivalent:@""];
        weeklyQuota.enabled = NO;
        [menu addItem:weeklyQuota];
      }
    }

    if (![currentId isKindOfClass:NSString.class] || currentId.length == 0) {
      [menu addItem:NSMenuItem.separatorItem];
      NSMenuItem *heading = [[NSMenuItem alloc] initWithTitle:@"首次设置：当前桌面是…" action:nil keyEquivalent:@""];
      heading.enabled = NO;
      [menu addItem:heading];
      for (NSDictionary *account in accounts) {
        NSString *label = account[@"label"] ?: account[@"id"];
        NSString *suffix = [account[@"reportAccount"] boolValue] ? @"（日报账号）" : @"";
        NSMenuItem *adopt = [[NSMenuItem alloc]
            initWithTitle:[NSString stringWithFormat:@"%@%@", label, suffix]
                   action:@selector(bindCurrentAccount:)
            keyEquivalent:@""];
        adopt.target = self;
        adopt.representedObject = account[@"id"];
        adopt.enabled = !self.taskRunning;
        [menu addItem:adopt];
      }
    }

    NSString *prepared = desktop[@"preparedSwitchTarget"];
    if ([prepared isKindOfClass:NSString.class] && prepared.length > 0) {
      [menu addItem:NSMenuItem.separatorItem];
      NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:@"执行已准备的安全切换…"
                                                   action:@selector(switchPrepared)
                                            keyEquivalent:@""];
      item.target = self;
      item.enabled = !self.taskRunning;
      [menu addItem:item];
    }

    [menu addItem:NSMenuItem.separatorItem];
    BOOL paused = [state[@"paused"] boolValue];
    NSString *automationStatus = state[@"automationStatus"];
    NSString *automationText = [automationStatus isEqual:@"disabled"]
        ? @"自动路由：自动关闭"
        : [automationStatus isEqual:@"enabled_paused"]
            ? @"自动路由：已启用但暂停"
            : [automationStatus isEqual:@"enabled_ready"]
                ? @"自动路由：已启用并就绪"
                : @"自动路由：状态未知";
    NSMenuItem *routeStatus = [[NSMenuItem alloc] initWithTitle:automationText
                                                         action:nil
                                                  keyEquivalent:@""];
    routeStatus.enabled = NO;
    [menu addItem:routeStatus];
    NSMenuItem *pause = [[NSMenuItem alloc] initWithTitle:(paused ? @"恢复自动路由" : @"暂停自动路由")
                                                   action:@selector(togglePause:)
                                            keyEquivalent:@""];
    pause.target = self;
    pause.representedObject = @(paused);
    pause.enabled = !self.taskRunning && ![automationStatus isEqual:@"disabled"];
    [menu addItem:pause];

    NSDictionary *compatibility = state[@"compatibility"] ?: @{};
    NSDictionary *installed = compatibility[@"installed"] ?: @{};
    NSString *build = [installed[@"routerBuild"] isKindOfClass:NSString.class]
        ? installed[@"routerBuild"]
        : @"unknown";
    NSString *compatibilityText = [NSString stringWithFormat:@"兼容性：%@ · %@ · %@",
        [compatibility[@"approved"] boolValue] ? @"已批准" : @"未批准",
        compatibility[@"reasonCode"] ?: @"unknown",
        build];
    NSMenuItem *compatibilityItem = [[NSMenuItem alloc] initWithTitle:compatibilityText
                                                              action:nil
                                                       keyEquivalent:@""];
    compatibilityItem.enabled = NO;
    [menu addItem:compatibilityItem];

    if (self.taskRunning) {
      NSMenuItem *busy = [[NSMenuItem alloc] initWithTitle:@"操作执行中…" action:nil keyEquivalent:@""];
      busy.enabled = NO;
      [menu addItem:busy];
    }
  } else {
    self.statusItem.button.title = @"⇄ --";
    NSMenuItem *waiting = [[NSMenuItem alloc] initWithTitle:@"尚未初始化" action:nil keyEquivalent:@""];
    waiting.enabled = NO;
    [menu addItem:waiting];
    NSMenuItem *initialize = [[NSMenuItem alloc] initWithTitle:@"初始化路由器"
                                                       action:@selector(initializeRouter)
                                                keyEquivalent:@""];
    initialize.target = self;
    initialize.enabled = !self.taskRunning;
    [menu addItem:initialize];
  }

  [menu addItem:NSMenuItem.separatorItem];
  NSMenuItem *refresh = [[NSMenuItem alloc] initWithTitle:@"读取最新额度" action:@selector(refreshNow) keyEquivalent:@"r"];
  refresh.target = self;
  refresh.enabled = !self.taskRunning;
  [menu addItem:refresh];
  NSMenuItem *open = [[NSMenuItem alloc] initWithTitle:@"打开 ChatGPT" action:@selector(openChatGPT) keyEquivalent:@"o"];
  open.target = self;
  [menu addItem:open];
  NSMenuItem *quit = [[NSMenuItem alloc] initWithTitle:@"退出账号路由器" action:@selector(quitMenu) keyEquivalent:@"q"];
  quit.target = self;
  [menu addItem:quit];
  self.statusItem.menu = menu;
}

- (void)initializeRouter {
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"init"] showFailure:YES completion:^(BOOL success) {
    [weakSelf refreshInBackground];
  }];
}

- (void)refreshNow { [self refreshInBackground]; }

- (void)switchPrepared {
  NSString *target = [self readState][@"desktop"][@"preparedSwitchTarget"];
  if (target.length > 0) [self confirmAndSwitch:target];
}

- (void)switchAccount:(NSMenuItem *)sender {
  NSString *accountId = sender.representedObject;
  if (accountId.length > 0) [self confirmAndSwitch:accountId];
}

- (void)loginAccount:(NSMenuItem *)sender {
  NSString *accountId = sender.representedObject;
  if (accountId.length == 0) return;
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = @"登录这个 Codex 账号？";
  alert.informativeText = @"将打开 OpenAI 官方 OAuth 页面。认证由 Codex App Server 保存，路由器不读取 token。";
  [alert addButtonWithTitle:@"登录"];
  [alert addButtonWithTitle:@"取消"];
  [NSApp activateIgnoringOtherApps:YES];
  if ([alert runModal] != NSAlertFirstButtonReturn) return;
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"login", accountId]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshInBackground]; }];
}

- (void)bindCurrentAccount:(NSMenuItem *)sender {
  NSString *accountId = sender.representedObject;
  if (accountId.length == 0) return;
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = @"确认当前桌面账号？";
  alert.informativeText = @"将通过官方 App Server 只读比较当前桌面与账号槽位；只保存本地槽位 ID，不记录邮箱或 token，也不会退出 ChatGPT。";
  [alert addButtonWithTitle:@"校验并绑定"];
  [alert addButtonWithTitle:@"取消"];
  [NSApp activateIgnoringOtherApps:YES];
  if ([alert runModal] != NSAlertFirstButtonReturn) return;
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"bind-current", accountId]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshInBackground]; }];
}

- (void)confirmAndSwitch:(NSString *)accountId {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = @"安全切换账号？";
  alert.informativeText = @"ChatGPT 将正常退出，认证文件原子切换后重新打开。若应用不能安全退出，本次切换会停止。";
  [alert addButtonWithTitle:@"切换"];
  [alert addButtonWithTitle:@"取消"];
  [NSApp activateIgnoringOtherApps:YES];
  if ([alert runModal] != NSAlertFirstButtonReturn) return;
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"switch", accountId, @"--quit-app", @"--reopen"]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshInBackground]; }];
}

- (void)togglePause:(NSMenuItem *)sender {
  BOOL paused = [sender.representedObject boolValue];
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[paused ? @"resume" : @"pause"]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshInBackground]; }];
}

- (void)openChatGPT {
  [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:@"/Applications/ChatGPT.app"]];
}

- (void)quitMenu { [NSApp terminate:nil]; }

- (void)runRouter:(NSArray<NSString *> *)arguments
      showFailure:(BOOL)showFailure
       completion:(void (^)(BOOL success))completion {
  if (self.taskRunning) {
    if ([arguments.firstObject isEqual:@"refresh"]) self.refreshPending = YES;
    return;
  }
  NSString *node = [self nodePath];
  NSString *routerctl = [self routerctlPath];
  if (!node || !routerctl) {
    if (showFailure) [self showAlert:@"路由器组件不可用。"];
    completion(NO);
    return;
  }
  self.taskRunning = YES;
  [self rebuildMenu];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:node];
    task.arguments = [@[routerctl] arrayByAddingObjectsFromArray:arguments];
    task.environment = NSProcessInfo.processInfo.environment;
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    task.standardError = pipe;
    NSError *error = nil;
    BOOL started = [task launchAndReturnError:&error];
    if (started) [task waitUntilExit];
    NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
    NSString *message = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    BOOL success = started && task.terminationStatus == 0;
    dispatch_async(dispatch_get_main_queue(), ^{
      self.taskRunning = NO;
      BOOL shouldRefresh = self.refreshPending;
      self.refreshPending = NO;
      if (!success && showFailure) {
        NSString *clean = [message stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        [self showAlert:clean.length ? clean : @"操作未完成。"];
      }
      completion(success);
      if (shouldRefresh && !self.taskRunning) [self refreshInBackground];
    });
  });
}

- (void)showAlert:(NSString *)message {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = @"Codex 账号路由器";
  alert.informativeText = message;
  [alert addButtonWithTitle:@"知道了"];
  [NSApp activateIgnoringOtherApps:YES];
  [alert runModal];
}

@end

#ifndef CAR_MENU_TESTING
int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (!CARAcquireSingleInstanceLock()) return 0;
    NSApplication *application = NSApplication.sharedApplication;
    CARAppDelegate *delegate = [[CARAppDelegate alloc] init];
    application.delegate = delegate;
    [application setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [application run];
  }
  return 0;
}
#endif
