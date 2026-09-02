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
  await fs.writeFile(harness, `
#define CAR_MENU_TESTING 1
#import ${JSON.stringify(menuSource)}

int main(void) {
  @autoreleasepool {
    NSDictionary *account = @{
      @"effectiveRemainingPercent": @4,
      @"fetchedAt": @"2030-01-01T00:00:00Z",
      @"windows": @[
        @{@"remainingPercent": @18, @"windowDurationMins": @300, @"resetsAt": @1893456000},
        @{@"remainingPercent": @42, @"windowDurationMins": @10080, @"resetsAt": @1893888000}
      ]
    };
    NSDictionary *shortWindow = CARQuotaWindow(account, NO);
    NSDictionary *weeklyWindow = CARQuotaWindow(account, YES);
    NSCAssert([shortWindow[@"remainingPercent"] isEqual:@18], @"wrong short window");
    NSCAssert([weeklyWindow[@"remainingPercent"] isEqual:@42], @"wrong weekly window");
    NSString *status = CARStatusTitle(account, [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([status isEqual:@"⇄ 5h18%"], @"status title is not compact five-hour quota");
    NSCAssert(![status containsString:@"周"], @"status title includes long weekly detail");
    NSString *detail = CARQuotaDetailTitle(@"周额度", weeklyWindow,
        [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([detail containsString:@"周额度：42% · 重置"], @"missing weekly detail");
    NSString *lastRead = CARLastReadTitle(account, [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([lastRead containsString:@"上次读取："], @"missing refresh detail");
    NSCAssert([CARStatusTitle(nil, NSDate.date) isEqual:@"⇄ --"], @"wrong empty status");
    NSCAssert([CARStatusTitle(@{}, NSDate.date) isEqual:@"⇄ 5h--"], @"wrong missing five-hour status");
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
    NSString *blockingStatus = CARStatusTitle(multipleBuckets,
        [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([blockingStatus isEqual:@"⇄ 5h7%"], @"status did not use blocking five-hour quota");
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
