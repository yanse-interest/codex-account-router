# macOS menu and notification validation

This checklist is for a source-review build. It does not approve compatibility, enable automatic routing, or authorize a production install.

## Automated checks

Run from the repository root:

```bash
npm test
npm run check
./scripts/build-menu-app.sh
codesign --verify --deep --strict "build/Codex Account Router.app"
git diff --check
```

The Objective-C harness validates the notification title/body, both account labels and remaining percentages, and the explicit safe-switch wording without posting a real notification. The build test links `UserNotifications` and verifies the complete app signature.

The same harness also supplies duplicate five-hour and weekly quota buckets and verifies that the status item uses the lowest remaining value among equally matching durations, while ignoring a lower but differently sized window for the `5h` label.

The expanded account summary must be labeled `5h` and use that selected five-hour window, even when the weekly window is lower and therefore controls `effectiveRemainingPercent` for routing.

## Live UI check (separate authorization and maintenance window)

1. Record the installed production build, current account, compatibility, auto and paused state.
2. Quit the installed menu App normally. Confirm that its process has exited and its held `menu.lock` is released before launching any source-review build. Never run old and new menu processes together.
3. Use an isolated `CAR_RUNTIME_DIR`; do not point the review build at production auth or runtime files.
4. Verify one synthetic `>2% -> <=2%` crossing with a fresh target above `2%`:
   - macOS shows a banner even while ChatGPT is running;
   - title/body identify both account labels and both percentages;
   - the action is named “安全切换”;
   - the menu shows notification delivery and the prepared target consistently.
5. Verify repeated polls do not post another banner. Then verify both re-arm paths separately: recovery above `2%` followed by another crossing, and a changed blocking-window identity.
6. Deny notification permission and verify the in-app alert fallback still exposes “安全切换”.
7. Pause and resume while a refresh is pending; the menu must change immediately and must not revert when the older refresh completes.
8. Clicking the notification action must only enter the existing confirmation flow. Cancel once, then separately verify that a failed graceful quit does not replace auth or force-kill ChatGPT.
9. Quit the review build normally before restarting the installed production menu App.

For real bidirectional smoke, start each wait/switch helper from an independent Terminal process, not from an active Codex tool terminal. The Codex-hosted process can disappear with the ChatGPT app and create a false retry requirement. The external helper must only wait for a stable closed-app boundary, run one `--smoke-test` direction, and reopen after success; it must never force-kill ChatGPT. A successful `--reopen` must confirm that ChatGPT is running; the router retries a LaunchServices request a bounded number of times if macOS ignores the first request while the old app instance is still finishing termination.

User-initiated switch, adopt, bind, and login operations wait up to 30 seconds for a transient operation lock. They must never delete or bypass the lock; a genuinely concurrent long-running operation still fails closed after the bounded wait.

Do not install a source-review build, run bidirectional smoke, approve compatibility, enable automatic routing, or switch a real account as part of this checklist unless each action has been separately authorized.
