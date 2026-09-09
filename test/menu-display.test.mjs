import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("menu formats five-hour and weekly quota windows with reset times", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-menu-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const harness = path.join(directory, "menu-display-harness.m");
  const executable = path.join(directory, "menu-display-harness");
  const menuSource = path.join(root, "menu", "CodexAccountRouterMenu.m");
  const runner = path.join(directory, 'runner.sh');
  const calls = path.join(directory, 'calls');
  await fs.writeFile(runner, 'printf "%s\\n" "$*" >> "' + calls + '"\nsleep 0.1\n');
  await fs.writeFile(harness, `
#define CAR_MENU_TESTING 1
#import ${JSON.stringify(menuSource)}

@interface CARClickTestDelegate : CARAppDelegate
@end
@implementation CARClickTestDelegate
- (NSString *)nodePath { return @"/bin/sh"; }
- (NSString *)routerctlPath { return @${JSON.stringify(runner)}; }
- (void)rebuildMenu {}
@end

int main(void) {
  @autoreleasepool {
    CARClickTestDelegate *delegate = [CARClickTestDelegate new];
    for (int i = 0; i < 10; i++) [delegate statusItemClicked:nil];
    NSCAssert(delegate.taskRunning, @"click must immediately start refresh");
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:3];
    while (delegate.taskRunning && [deadline timeIntervalSinceNow] > 0) {
      [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    NSCAssert(!delegate.taskRunning, @"refresh must complete");
    NSString *calls = [NSString stringWithContentsOfFile:@${JSON.stringify(calls)} encoding:NSUTF8StringEncoding error:nil];
    NSCAssert([calls isEqual:@"quota refresh --json\\n"], @"rapid clicks must coalesce to one lightweight query");
    NSDictionary *account = @{
      @"effectiveRemainingPercent": @4,
      @"fetchedAt": @"2030-01-01T00:00:00Z",
      @"windows": @[
        @{@"remainingPercent": @18, @"windowDurationMins": @300, @"resetsAt": @1893456000},
        @{@"remainingPercent": @42, @"windowDurationMins": @10080, @"resetsAt": @1893888000}
      ]
    };
    NSDictionary *shortWindow = CARQuotaWindow(account, NO);
    NSDictionary *staleSlot = @{@"id": @"account-2", @"loggedIn": @NO,
        @"errorCode": @"reauthentication_required", @"windows": @[]};
    NSMutableDictionary *latestQuota = [account mutableCopy];
    latestQuota[@"accountSlot"] = @"account-2";
    latestQuota[@"status"] = @"fresh";
    NSMutableDictionary *display = [@{@"accounts": @[latestQuota],
        @"currentAccountStatus": @"confirmed", @"currentAccountSlot": @"account-2"} mutableCopy];
    NSDictionary *menuQuota = CARAccountQuotaForDisplay(staleSlot, display);
    NSCAssert([CARAccountSummaryText(menuQuota) isEqual:@"5h 18%"], @"dropdown must use the clicked quota snapshot");
    NSCAssert([menuQuota[@"fetchedAt"] isEqual:account[@"fetchedAt"]], @"dropdown timestamp must update with quota");
    NSCAssert([CARQuotaWindow(menuQuota, YES)[@"remainingPercent"] isEqual:@42], @"dropdown weekly quota must match menu bar");
    NSCAssert([menuQuota[@"loggedIn"] isEqual:@NO], @"display must not rewrite slot login state");
    NSCAssert([menuQuota[@"errorCode"] isEqual:@"reauthentication_required"], @"display must preserve switching safety");
    NSDictionary *otherSlot = @{@"id": @"account-1", @"windows": @[]};
    NSCAssert(CARAccountQuotaForDisplay(otherSlot, display) == otherSlot, @"must not attach current quota to another account");
    latestQuota[@"accountSlot"] = NSNull.null;
    NSCAssert(CARAccountQuotaForDisplay(staleSlot, display) == staleSlot, @"unknown identity must not update a slot");
    latestQuota[@"accountSlot"] = @"account-2";
    NSDictionary *weeklyWindow = CARQuotaWindow(account, YES);
    NSCAssert([shortWindow[@"remainingPercent"] isEqual:@18], @"wrong short window");
    NSCAssert([weeklyWindow[@"remainingPercent"] isEqual:@42], @"wrong weekly window");
    NSString *status = CARStatusTitle(display, NO, [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([status isEqual:@"●2 5h18% · 周42%"], @"status title is not compact five-hour quota");
    latestQuota[@"status"] = @"error";
    NSCAssert([CARStatusTitle(display, NO, NSDate.date) hasPrefix:@"⚠"], @"failure must mark cached quota");
    NSCAssert([CARStatusTitle(display, YES, NSDate.date) hasPrefix:@"↻"], @"refresh must show immediately");
    NSString *detail = CARQuotaDetailTitle(@"周额度", weeklyWindow,
        [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([detail containsString:@"周额度：42% · 重置"], @"missing weekly detail");
    NSString *lastRead = CARLastReadTitle(account, [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([lastRead containsString:@"上次读取："], @"missing refresh detail");
    NSCAssert([CARStatusTitle(nil, NO, NSDate.date) isEqual:@"⚠ 当前账号未知"], @"wrong empty status");
    NSCAssert([CARStatusTitle(@{}, NO, NSDate.date) isEqual:@"⚠ 当前账号未知"], @"wrong missing five-hour status");
    NSDictionary *multipleBuckets = @{
      @"windows": @[
        @{@"remainingPercent": @91, @"windowDurationMins": @300, @"resetsAt": @1893459000},
        @{@"remainingPercent": @1, @"windowDurationMins": @240, @"resetsAt": @1893453000},
        @{@"remainingPercent": @7, @"windowDurationMins": @300, @"resetsAt": @1893456000},
        @{@"remainingPercent": @88, @"windowDurationMins": @10080, @"resetsAt": @1893988000},
        @{@"remainingPercent": @5, @"windowDurationMins": @10080, @"resetsAt": @1893888000}
      ]
    };
    NSDictionary *blockingShort = CARQuotaWindow(multipleBuckets, NO);
    NSDictionary *blockingWeekly = CARQuotaWindow(multipleBuckets, YES);
    NSCAssert([blockingShort[@"remainingPercent"] isEqual:@7], @"did not choose blocking five-hour bucket");
    NSCAssert([blockingWeekly[@"remainingPercent"] isEqual:@5], @"did not choose blocking weekly bucket");
    NSCAssert([blockingShort[@"resetsAt"] isEqual:@1893456000], @"five-hour reset did not follow blocking bucket");
    NSCAssert([blockingWeekly[@"resetsAt"] isEqual:@1893888000], @"weekly reset did not follow blocking bucket");
    NSCAssert([CARAccountSummaryText(multipleBuckets) isEqual:@"5h 7%"],
        @"account summary did not use five-hour quota");
    NSDictionary *reauthAccount = @{
      @"id": @"account-1",
      @"label": @"账号 1",
      @"loggedIn": @NO,
      @"errorCode": @"reauthentication_required"
    };
    NSCAssert([CARAccountAvailabilityText(reauthAccount) isEqual:@"需重新登录"],
        @"reauthentication state is not actionable");
    latestQuota[@"windows"] = multipleBuckets[@"windows"];
    latestQuota[@"status"] = @"fresh";
    NSString *blockingStatus = CARStatusTitle(display, NO,
        [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([blockingStatus isEqual:@"●2 5h7% · 周5%"], @"status did not use blocking five-hour quota");
    NSDictionary *state = @{
      @"accounts": @[
        @{@"id": @"account-1", @"label": @"账号 1"},
        @{@"id": @"account-2", @"label": @"账号 2"}
      ],
      @"notification": @{
        @"status": @"pending", @"id": @"notification-1",
        @"lowAccountId": @"account-1", @"targetAccountId": @"account-2",
        @"lowRemainingPercent": @2, @"targetRemainingPercent": @68
      }
    };
    NSDictionary *content = CARLowQuotaNotificationContent(state);
    NSCAssert([content[@"title"] containsString:@"账号 1 仅剩 2%"], @"missing low account");
    NSCAssert([content[@"body"] containsString:@"账号 2 可接力（68%）"], @"missing target account");
    NSCAssert([content[@"body"] containsString:@"安全切换"], @"missing safe-switch entry");
  }
  return 0;
}
`);
  await execFile("/usr/bin/clang", [
    "-fobjc-arc",
    "-framework", "Cocoa",
    "-framework", "UserNotifications",
    harness,
    "-o", executable,
  ], { cwd: root, timeout: 60_000 });
  const result = await execFile(executable, [], { timeout: 60_000 });
  assert.equal(result.stderr, "");
});
