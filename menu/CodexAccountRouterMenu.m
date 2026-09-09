#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>
#import <fcntl.h>
#import <float.h>
#import <math.h>
#import <sys/file.h>
#import <sys/stat.h>
#import <unistd.h>

static int CARMenuLockFD = -1;
static NSString *const CARLowQuotaCategory = @"CAR_LOW_QUOTA";
static NSString *const CARSafeSwitchAction = @"CAR_SAFE_SWITCH";

static double CARComparableRemaining(NSDictionary *window) {
  id value = window[@"remainingPercent"];
  if (![value isKindOfClass:NSNumber.class]) return DBL_MAX;
  double remaining = [value doubleValue];
  return isfinite(remaining) && remaining >= 0.0 && remaining <= 100.0
      ? remaining
      : DBL_MAX;
}

static double CARComparableReset(NSDictionary *window) {
  id value = window[@"resetsAt"];
  if (![value isKindOfClass:NSNumber.class]) return DBL_MAX;
  double reset = [value doubleValue];
  if (!isfinite(reset) || reset <= 0.0) return DBL_MAX;
  return reset >= 100000000000.0 ? reset / 1000.0 : reset;
}

static NSDictionary *CARQuotaWindow(NSDictionary *account, BOOL weekly) {
  NSArray *windows = [account[@"windows"] isKindOfClass:NSArray.class] ? account[@"windows"] : @[];
  BOOL hasPrimaryCodexBucket = NO;
  for (id value in windows) {
    if ([value isKindOfClass:NSDictionary.class] && [value[@"limitId"] isEqual:@"codex"]) {
      hasPrimaryCodexBucket = YES;
      break;
    }
  }
  NSDictionary *best = nil;
  double bestDistance = DBL_MAX;
  double targetMinutes = weekly ? 10080.0 : 300.0;
  for (id value in windows) {
    if (![value isKindOfClass:NSDictionary.class]) continue;
    NSDictionary *window = value;
    if (hasPrimaryCodexBucket && ![window[@"limitId"] isEqual:@"codex"]) continue;
    id durationValue = window[@"windowDurationMins"];
    if (![durationValue isKindOfClass:NSNumber.class]) continue;
    double duration = [durationValue doubleValue];
    BOOL matches = weekly ? (duration >= 6.0 * 24.0 * 60.0 && duration <= 8.0 * 24.0 * 60.0)
                          : (duration >= 4.0 * 60.0 && duration <= 6.0 * 60.0);
    double distance = fabs(duration - targetMinutes);
    if (!matches) continue;
    BOOL closer = distance < bestDistance;
    BOOL sameDuration = fabs(distance - bestDistance) < 0.000001;
    BOOL moreBlocking = sameDuration &&
        CARComparableRemaining(window) < CARComparableRemaining(best);
    BOOL sameRemaining = sameDuration &&
        CARComparableRemaining(window) == CARComparableRemaining(best);
    BOOL resetsEarlier = sameRemaining &&
        CARComparableReset(window) < CARComparableReset(best);
    if (!best || closer || moreBlocking || resetsEarlier) {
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

static NSString *CARAccountSummaryText(NSDictionary *account) {
  NSDictionary *shortWindow = CARQuotaWindow(account, NO);
  return shortWindow
      ? [NSString stringWithFormat:@"5h %@", CARRemainingText(shortWindow)]
      : @"5h 额度未知";
}

static NSString *CARAccountAvailabilityText(NSDictionary *account) {
  NSString *errorCode = [account[@"errorCode"] isKindOfClass:NSString.class]
      ? account[@"errorCode"]
      : nil;
  if ([errorCode isEqual:@"reauthentication_required"]) return @"需重新登录";
  return [account[@"loggedIn"] boolValue] ? CARAccountSummaryText(account) : @"未登录";
}

static NSString *CARSlotNumber(NSString *slot) {
  NSRange dash = [slot rangeOfString:@"-" options:NSBackwardsSearch];
  return dash.location == NSNotFound ? slot : [slot substringFromIndex:dash.location + 1];
}

static NSDictionary *CARQuotaSnapshotForSlot(NSDictionary *quotaDisplay, NSString *slot) {
  NSArray *snapshots = [quotaDisplay[@"accounts"] isKindOfClass:NSArray.class]
      ? quotaDisplay[@"accounts"] : @[];
  for (id value in snapshots) {
    if ([value isKindOfClass:NSDictionary.class] && [value[@"accountSlot"] isEqual:slot]) return value;
  }
  return nil;
}

static NSString *CARStatusTitle(NSDictionary *quotaDisplay, BOOL refreshing, NSDate *now) {
  if (refreshing) return @"↻ 两账号读取中…";
  NSString *currentSlot = [quotaDisplay[@"currentAccountStatus"] isEqual:@"confirmed"]
      ? quotaDisplay[@"currentAccountSlot"] : nil;
  if (!currentSlot) return @"⚠ 当前账号未知";
  NSDictionary *snapshot = CARQuotaSnapshotForSlot(quotaDisplay, currentSlot);
  NSString *prefix = [snapshot[@"status"] isEqual:@"error"] ? @"⚠" : @"●";
  NSDictionary *shortWindow = CARQuotaWindow(snapshot, NO);
  NSDictionary *weeklyWindow = CARQuotaWindow(snapshot, YES);
  return [NSString stringWithFormat:@"%@%@ 5h%@ · 周%@", prefix, CARSlotNumber(currentSlot),
      shortWindow ? CARRemainingText(shortWindow) : @"--",
      weeklyWindow ? CARRemainingText(weeklyWindow) : @"--"];
}

static NSString *CARQuotaDetailTitle(NSString *label, NSDictionary *window, NSDate *now) {
  if (!window) return [NSString stringWithFormat:@"    %@：未知", label];
  return [NSString stringWithFormat:@"    %@：%@ · 重置 %@",
                                    label,
                                    CARRemainingText(window),
                                    CARResetText(window[@"resetsAt"], NO, now)];
}

static NSString *CARLastReadTitle(NSDictionary *account, NSDate *now) {
  NSString *fetchedAt = [account[@"fetchedAt"] isKindOfClass:NSString.class] ? account[@"fetchedAt"] : nil;
  if (!fetchedAt) return @"    上次读取：未知";
  NSISO8601DateFormatter *parser = [[NSISO8601DateFormatter alloc] init];
  NSDate *date = [parser dateFromString:fetchedAt];
  if (!date) {
    parser.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
    date = [parser dateFromString:fetchedAt];
  }
  if (!date) return @"    上次读取：未知";
  NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
  formatter.locale = [NSLocale localeWithLocaleIdentifier:@"zh_CN"];
  formatter.dateFormat = [NSCalendar.currentCalendar isDate:date inSameDayAsDate:now]
      ? @"今天 HH:mm"
      : @"M月d日 HH:mm";
  return [NSString stringWithFormat:@"    上次读取：%@", [formatter stringFromDate:date]];
}

static NSDictionary *CARAccountById(NSArray *accounts, NSString *accountId) {
  for (id value in accounts) {
    if ([value isKindOfClass:NSDictionary.class] && [value[@"id"] isEqual:accountId]) return value;
  }
  return nil;
}

// Share the display snapshot without changing routing or login state.
static NSDictionary *CARAccountQuotaForDisplay(NSDictionary *account, NSDictionary *quotaDisplay) {
  NSDictionary *snapshot = CARQuotaSnapshotForSlot(quotaDisplay, account[@"id"]);
  NSArray *windows = [snapshot[@"windows"] isKindOfClass:NSArray.class] ? snapshot[@"windows"] : nil;
  if (!snapshot || !windows.count) return account;
  NSMutableDictionary *display = [account mutableCopy];
  for (NSString *key in @[@"windows", @"fetchedAt", @"effectiveRemainingPercent", @"status", @"errorCode"]) {
    if (snapshot[key]) display[key] = snapshot[key];
  }
  return display;
}

static NSDictionary *CARLowQuotaNotificationContent(NSDictionary *state) {
  NSDictionary *notification = [state[@"notification"] isKindOfClass:NSDictionary.class]
      ? state[@"notification"] : nil;
  if (![notification[@"status"] isEqual:@"pending"]) return nil;
  NSArray *accounts = [state[@"accounts"] isKindOfClass:NSArray.class] ? state[@"accounts"] : @[];
  NSDictionary *low = CARAccountById(accounts, notification[@"lowAccountId"]);
  NSDictionary *target = CARAccountById(accounts, notification[@"targetAccountId"]);
  if (!low || !target) return nil;
  NSString *lowLabel = low[@"label"] ?: @"当前账号";
  NSString *targetLabel = target[@"label"] ?: @"另一个账号";
  id lowRemaining = notification[@"lowRemainingPercent"];
  id targetRemaining = notification[@"targetRemainingPercent"];
  if (![lowRemaining isKindOfClass:NSNumber.class] || ![targetRemaining isKindOfClass:NSNumber.class]) return nil;
  return @{
    @"id": notification[@"id"] ?: @"",
    @"targetAccountId": notification[@"targetAccountId"] ?: @"",
    @"title": [NSString stringWithFormat:@"Codex 额度提醒：%@ 仅剩 %@%%", lowLabel, lowRemaining],
    @"body": [NSString stringWithFormat:@"%@ 可接力（%@%%）。点“安全切换”进入确认流程。",
                                               targetLabel, targetRemaining],
  };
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

@interface CARAppDelegate : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
@property(nonatomic, strong) NSStatusItem *statusItem;
@property(nonatomic, strong) NSMenu *statusMenu;
@property(nonatomic, assign) BOOL taskRunning;
@property(nonatomic, strong) NSMutableSet<NSString *> *submittedNotificationIDs;
@end

@implementation CARAppDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
  self.submittedNotificationIDs = [NSMutableSet set];
  [self configureNotifications];
  self.statusItem.button.title = @"⇄ --";
  self.statusItem.button.target = self;
  self.statusItem.button.action = @selector(statusItemClicked:);
  [self.statusItem.button sendActionOn:(NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown)];
  [self rebuildMenu];
  // Launch reads cached display only; quota network access requires a click.
}

- (void)configureNotifications {
  UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
  center.delegate = self;
  UNNotificationAction *safeSwitch = [UNNotificationAction actionWithIdentifier:CARSafeSwitchAction
                                                                           title:@"安全切换"
                                                                         options:UNNotificationActionOptionForeground];
  UNNotificationCategory *category = [UNNotificationCategory categoryWithIdentifier:CARLowQuotaCategory
                                                                              actions:@[safeSwitch]
                                                                    intentIdentifiers:@[]
                                                                              options:UNNotificationCategoryOptionNone];
  [center setNotificationCategories:[NSSet setWithObject:category]];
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

- (void)refreshLocalState {
  [self rebuildMenu];
  [self processPendingNotification];
}

- (void)rebuildMenu {
  NSDictionary *state = [self readState];
  NSMenu *menu = [[NSMenu alloc] init];
  if (state) {
    NSArray *accounts = state[@"accounts"] ?: @[];
    NSDictionary *desktop = state[@"desktop"] ?: @{};
    NSDictionary *quotaDisplay = [state[@"quotaDisplay"] isKindOfClass:NSDictionary.class]
        ? state[@"quotaDisplay"] : @{};
    NSString *currentId = [quotaDisplay[@"currentAccountStatus"] isEqual:@"confirmed"]
        ? quotaDisplay[@"currentAccountSlot"] : nil;
    self.statusItem.button.title = CARStatusTitle(quotaDisplay, self.taskRunning, NSDate.date);
    NSMutableArray<NSString *> *tooltipLines = [NSMutableArray arrayWithObject:
        @"Codex 额度（左键同时刷新两个账号 · 右键菜单）"];
    if (!currentId) [tooltipLines addObject:@"当前账号：未确认"];
    for (NSDictionary *account in accounts) {
      NSDictionary *snapshot = CARQuotaSnapshotForSlot(quotaDisplay, account[@"id"]);
      NSString *label = account[@"label"] ?: account[@"id"];
      NSString *currentMark = [account[@"id"] isEqual:currentId] ? @"（当前）" : @"";
      NSString *failure = [snapshot[@"status"] isEqual:@"error"] ? @" · 本次失败，显示缓存" : @"";
      [tooltipLines addObject:[NSString stringWithFormat:@"%@%@：5h %@ · 周 %@%@",
          label, currentMark,
          CARRemainingText(CARQuotaWindow(snapshot, NO)),
          CARRemainingText(CARQuotaWindow(snapshot, YES)), failure]];
    }
    self.statusItem.button.toolTip = [tooltipLines componentsJoinedByString:@"\n"];

    for (NSDictionary *account in accounts) {
      NSDictionary *quotaAccount = CARAccountQuotaForDisplay(account, quotaDisplay);
      NSString *accountId = account[@"id"] ?: @"";
      NSString *label = account[@"label"] ?: accountId;
      NSDictionary *snapshot = CARQuotaSnapshotForSlot(quotaDisplay, accountId);
      BOOL fresh = [snapshot[@"status"] isEqual:@"fresh"];
      BOOL failed = [snapshot[@"status"] isEqual:@"error"];
      BOOL loggedIn = [account[@"loggedIn"] boolValue];
      NSString *errorCode = [account[@"errorCode"] isKindOfClass:NSString.class]
          ? account[@"errorCode"]
          : nil;
      BOOL needsLogin = !fresh && ([snapshot[@"errorCode"] isEqual:@"quota_reauthentication_required"] ||
          !loggedIn || [errorCode isEqual:@"reauthentication_required"]);
      NSMutableArray<NSString *> *badges = [NSMutableArray array];
      if ([accountId isEqual:currentId]) [badges addObject:@"当前"];
      if ([account[@"reportAccount"] boolValue]) [badges addObject:@"日报"];
      if (failed) [badges addObject:needsLogin ? @"需重新登录 · 缓存" : @"本次失败 · 缓存"];
      else if (!fresh) [badges addObject:@"尚未更新"];
      NSString *remainingText = quotaAccount != account
          ? CARAccountSummaryText(quotaAccount) : CARAccountAvailabilityText(account);
      NSString *badgeText = badges.count ? [NSString stringWithFormat:@" · %@", [badges componentsJoinedByString:@" · "]] : @"";
      NSString *title = [NSString stringWithFormat:@"%@  %@%@", label, remainingText, badgeText];
      NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title
                                                   action:(needsLogin ? @selector(loginAccount:) : @selector(switchAccount:))
                                            keyEquivalent:@""];
      item.target = self;
      item.representedObject = accountId;
      BOOL currentKnown = currentId.length > 0;
      item.enabled = !self.taskRunning && (needsLogin || (currentKnown && ![accountId isEqual:currentId]));
      [menu addItem:item];
      if (loggedIn || quotaAccount != account) {
        NSDate *now = NSDate.date;
        NSMenuItem *shortQuota = [[NSMenuItem alloc]
            initWithTitle:CARQuotaDetailTitle(@"5 小时额度", CARQuotaWindow(quotaAccount, NO), now)
                   action:nil
            keyEquivalent:@""];
        shortQuota.enabled = NO;
        [menu addItem:shortQuota];
        NSMenuItem *weeklyQuota = [[NSMenuItem alloc]
            initWithTitle:CARQuotaDetailTitle(@"周额度", CARQuotaWindow(quotaAccount, YES), now)
                   action:nil
            keyEquivalent:@""];
        weeklyQuota.enabled = NO;
        [menu addItem:weeklyQuota];
        NSMenuItem *lastRead = [[NSMenuItem alloc]
            initWithTitle:CARLastReadTitle(quotaAccount, now)
                   action:nil
            keyEquivalent:@""];
        lastRead.enabled = NO;
        [menu addItem:lastRead];
      }
    }

    if (![currentId isKindOfClass:NSString.class] || currentId.length == 0) {
      [menu addItem:NSMenuItem.separatorItem];
      NSMenuItem *heading = [[NSMenuItem alloc] initWithTitle:@"当前账号未确认；先左键刷新" action:nil keyEquivalent:@""];
      heading.enabled = NO;
      [menu addItem:heading];
    }

    NSString *prepared = desktop[@"preparedSwitchTarget"];
    if ([prepared isKindOfClass:NSString.class] && prepared.length > 0 &&
        currentId.length > 0 && ![prepared isEqual:currentId]) {
      NSDictionary *preparedAccount = CARAccountById(accounts, prepared);
      NSString *preparedLabel = preparedAccount[@"label"] ?: prepared;
      [menu addItem:NSMenuItem.separatorItem];
      NSMenuItem *item = [[NSMenuItem alloc]
          initWithTitle:[NSString stringWithFormat:@"安全切换到 %@…", preparedLabel]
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

    NSDictionary *notification = [state[@"notification"] isKindOfClass:NSDictionary.class]
        ? state[@"notification"] : @{};
    NSString *notificationStatus = notification[@"status"];
    // Keep this status row compact: long dynamic titles can prevent the
    // NSStatusItem menu from opening on macOS 26.
    NSString *notificationText = [notificationStatus isEqual:@"pending"]
        ? @"主动提醒：待发送"
        : [notificationStatus isEqual:@"delivered"]
            ? @"主动提醒：已发送"
            : @"主动提醒：未开启监控";
    NSMenuItem *notificationItem = [[NSMenuItem alloc] initWithTitle:notificationText
                                                             action:nil
                                                      keyEquivalent:@""];
    notificationItem.enabled = NO;
    [menu addItem:notificationItem];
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
    BOOL renewalEligible = [compatibility[@"renewalEligible"] boolValue];
    NSString *compatibilityStatus = [compatibility[@"approved"] boolValue]
        ? @"已批准"
        : (renewalEligible ? @"检测到版本更新，待验证" : @"未批准");
    NSString *compatibilityText = [NSString stringWithFormat:@"兼容性：%@ · %@",
        compatibilityStatus,
        build];
    NSMenuItem *compatibilityItem = [[NSMenuItem alloc] initWithTitle:compatibilityText
                                                              action:nil
                                                       keyEquivalent:@""];
    compatibilityItem.enabled = NO;
    [menu addItem:compatibilityItem];
    if (renewalEligible) {
      NSMenuItem *renewCompatibility = [[NSMenuItem alloc]
          initWithTitle:@"验证更新并继续使用…"
                 action:@selector(renewCompatibility)
          keyEquivalent:@""];
      renewCompatibility.target = self;
      renewCompatibility.enabled = !self.taskRunning;
      [menu addItem:renewCompatibility];
    }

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
  self.statusMenu = menu;
}

- (void)statusItemClicked:(id)sender {
  NSEvent *event = NSApp.currentEvent;
  BOOL wantsMenu = event.type == NSEventTypeRightMouseDown ||
      (event.modifierFlags & NSEventModifierFlagControl) != 0;
  if (wantsMenu) {
    [self rebuildMenu];
    [self.statusItem popUpStatusItemMenu:self.statusMenu];
    return;
  }
  [self refreshNow];
}

- (void)processPendingNotification {
  NSDictionary *payload = CARLowQuotaNotificationContent([self readState]);
  NSString *notificationId = payload[@"id"];
  if (notificationId.length == 0 || [self.submittedNotificationIDs containsObject:notificationId]) return;
  [self.submittedNotificationIDs addObject:notificationId];
  __weak typeof(self) weakSelf = self;
  [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:
      ^(UNNotificationSettings *settings) {
    if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
      [UNUserNotificationCenter.currentNotificationCenter
          requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
          completionHandler:^(BOOL granted, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
          if (granted && !error) [weakSelf deliverNotificationPayload:payload];
          else [weakSelf showNotificationFallback:payload];
        });
      }];
    } else if (settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
               settings.authorizationStatus == UNAuthorizationStatusProvisional) {
      [weakSelf deliverNotificationPayload:payload];
    } else {
      dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf showNotificationFallback:payload]; });
    }
  }];
}

- (void)deliverNotificationPayload:(NSDictionary *)payload {
  NSString *notificationId = payload[@"id"];
  UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
  content.title = payload[@"title"];
  content.body = payload[@"body"];
  content.sound = UNNotificationSound.defaultSound;
  content.categoryIdentifier = CARLowQuotaCategory;
  content.userInfo = @{
    @"notificationId": notificationId,
    @"targetAccountId": payload[@"targetAccountId"],
  };
  UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:notificationId
                                                                         content:content
                                                                         trigger:nil];
  __weak typeof(self) weakSelf = self;
  [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request
                                                         withCompletionHandler:^(NSError *error) {
    dispatch_async(dispatch_get_main_queue(), ^{
      if (error) [weakSelf showNotificationFallback:payload];
      else [weakSelf acknowledgeNotification:@"delivered" notificationId:notificationId completion:nil];
    });
  }];
}

- (void)showNotificationFallback:(NSDictionary *)payload {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = payload[@"title"];
  alert.informativeText = payload[@"body"];
  [alert addButtonWithTitle:@"安全切换"];
  [alert addButtonWithTitle:@"稍后"];
  [NSApp activateIgnoringOtherApps:YES];
  NSModalResponse response = [alert runModal];
  NSString *notificationId = payload[@"id"];
  NSString *target = payload[@"targetAccountId"];
  __weak typeof(self) weakSelf = self;
  [self acknowledgeNotification:(response == NSAlertFirstButtonReturn ? @"action" : @"delivered")
                 notificationId:notificationId
                      completion:^{
    if (response == NSAlertFirstButtonReturn) [weakSelf confirmCurrentNotification:notificationId target:target];
  }];
}

- (void)acknowledgeNotification:(NSString *)kind
                 notificationId:(NSString *)notificationId
                      completion:(void (^)(void))completion {
  NSString *node = [self nodePath];
  NSString *routerctl = [self routerctlPath];
  if (!node || !routerctl) {
    if (completion) completion();
    return;
  }
  __weak typeof(self) weakSelf = self;
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:node];
    task.arguments = @[routerctl, @"notification", kind, notificationId];
    task.environment = NSProcessInfo.processInfo.environment;
    task.standardOutput = [NSPipe pipe];
    task.standardError = [NSPipe pipe];
    NSError *error = nil;
    if ([task launchAndReturnError:&error]) [task waitUntilExit];
    dispatch_async(dispatch_get_main_queue(), ^{
      [weakSelf rebuildMenu];
      if (completion) completion();
    });
  });
}

- (void)confirmCurrentNotification:(NSString *)notificationId target:(NSString *)target {
  NSDictionary *state = [self readState];
  NSDictionary *notification = state[@"notification"];
  if (![notification[@"id"] isEqual:notificationId] ||
      ![notification[@"targetAccountId"] isEqual:target] ||
      ![state[@"desktop"][@"preparedSwitchTarget"] isEqual:target]) {
    [self showAlert:@"这条额度提醒已失效，请读取最新额度后再决定是否切换。"];
    return;
  }
  [self confirmAndSwitch:target];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
  NSDictionary *info = response.notification.request.content.userInfo;
  NSString *notificationId = info[@"notificationId"];
  NSString *target = info[@"targetAccountId"];
  if ([response.actionIdentifier isEqual:CARSafeSwitchAction] && notificationId.length && target.length) {
    __weak typeof(self) weakSelf = self;
    [self acknowledgeNotification:@"action" notificationId:notificationId completion:^{
      [weakSelf confirmCurrentNotification:notificationId target:target];
    }];
  }
  completionHandler();
}

- (void)initializeRouter {
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"init"] showFailure:YES completion:^(BOOL success) {
    [weakSelf refreshLocalState];
  }];
}

- (void)refreshNow {
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"quota", @"refresh", @"--json"] showFailure:NO completion:^(BOOL success) {
    [weakSelf rebuildMenu];
  }];
}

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
         completion:^(BOOL success) { if (success) [weakSelf refreshNow]; else [weakSelf rebuildMenu]; }];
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
         completion:^(BOOL success) { [weakSelf refreshLocalState]; }];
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
         completion:^(BOOL success) { if (success) [weakSelf refreshNow]; else [weakSelf rebuildMenu]; }];
}

- (void)renewCompatibility {
  NSAlert *alert = [[NSAlert alloc] init];
  alert.messageText = @"验证更新并继续使用？";
  alert.informativeText = @"请先保存或结束正在运行的任务。路由器会请求 ChatGPT 正常退出，验证官方签名，切到另一账号再切回当前账号；全部通过后恢复兼容性并重新打开 ChatGPT。无法正常退出时会停止，不会强杀进程或替换认证。自动路由仍保持关闭。";
  [alert addButtonWithTitle:@"退出并验证"];
  [alert addButtonWithTitle:@"取消"];
  [NSApp activateIgnoringOtherApps:YES];
  if ([alert runModal] != NSAlertFirstButtonReturn) return;
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[@"compatibility", @"renew", @"--quit-app", @"--reopen"]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshLocalState]; }];
}

- (void)togglePause:(NSMenuItem *)sender {
  BOOL paused = [sender.representedObject boolValue];
  __weak typeof(self) weakSelf = self;
  [self runRouter:@[paused ? @"resume" : @"pause"]
        showFailure:YES
         completion:^(BOOL success) { [weakSelf refreshLocalState]; }];
}

- (void)openChatGPT {
  [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:@"/Applications/ChatGPT.app"]];
}

- (void)quitMenu { [NSApp terminate:nil]; }

- (void)runRouter:(NSArray<NSString *> *)arguments
      showFailure:(BOOL)showFailure
       completion:(void (^)(BOOL success))completion {
  if (self.taskRunning) {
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
    NSMutableDictionary<NSString *, NSString *> *environment =
        [NSProcessInfo.processInfo.environment mutableCopy];
    environment[@"CAR_INTERACTIVE_PARENT_PID"] =
        [NSString stringWithFormat:@"%d", NSProcessInfo.processInfo.processIdentifier];
    task.environment = environment;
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
      if (!success && showFailure) {
        NSString *clean = [message stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        [self showAlert:clean.length ? clean : @"操作未完成。"];
      }
      completion(success);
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
