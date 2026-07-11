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
      @"effectiveRemainingPercent": @18,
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
    NSCAssert([status containsString:@"5h18%"], @"missing five-hour quota");
    NSCAssert([status containsString:@"周42%"], @"missing weekly quota");
    NSCAssert([status containsString:@"↻"], @"missing reset marker");
    NSString *detail = CARQuotaDetailTitle(@"周额度", weeklyWindow,
        [NSDate dateWithTimeIntervalSince1970:1893450000]);
    NSCAssert([detail containsString:@"周额度：42% · 重置"], @"missing weekly detail");
    NSCAssert([CARStatusTitle(nil, NSDate.date) isEqual:@"⇄ --"], @"wrong empty status");
  }
  return 0;
}
`);
  await execFile("/usr/bin/clang", [
    "-fobjc-arc",
    "-framework", "Cocoa",
    harness,
    "-o", executable,
  ], { cwd: root, timeout: 60_000 });
  const result = await execFile(executable, [], { timeout: 60_000 });
  assert.equal(result.stderr, "");
});
