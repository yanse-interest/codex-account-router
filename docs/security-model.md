# Security model

## Trust boundaries

- Codex App Server is the only component used for OAuth, public account identity checks and rate-limit reads.
- Account auth files are opaque local files. The router never parses token fields or persists account email addresses.
- The desktop auth adapter exists because the desktop application does not expose a supported multi-account switching API. Treat it as a version-locked compatibility layer.
- Existing Codex automations remain an external scheduling surface. The router only audits configured files and does not create or execute those jobs.

## Fail-closed invariants

- The desktop application must be closed before auth replacement or transaction recovery.
- Ambient auth must match exactly one configured slot and agree with the persisted desktop mapping.
- Auth files must be owner-only regular files with no extra hard links; parent directories must be owner-only real directories.
- Rate limits must be fresh and internally consistent. Conflicting compatibility and detailed snapshots produce unknown quota.
- Automatic switching requires an approved router build, approved App/Codex versions and matching bidirectional smoke evidence.
- An official update may use the explicit compatibility-renewal flow when the App version, bundled Codex version, or both changed while the previously approved router build remains current. An explicitly allowlisted predecessor router build may also use that flow once with an unchanged App/Codex tuple. Renewal requires the configured Bundle ID and Team ID, a valid deep/strict code signature, a graceful ChatGPT exit, a bidirectional smoke round trip, and a confirmed return to the original account. It never force-kills the App or enables automatic switching.
- Low-quota notification delivery never bypasses the existing manual-switch confirmation, graceful-quit requirement, auth transaction, or compatibility gate.
- A build migration disables automatic switching and invalidates prior approvals and smoke evidence.
- An explicitly allowlisted predecessor build may retain its approved version tuple only as renewal provenance. It does not approve the new router build; old smoke is deleted, and the new build must complete signature verification and a fresh bidirectional round trip before approval.

## Transaction phases

Desktop switching uses a durable journal:

```text
prepared
  -> target_staged
  -> current_slot_synced
  -> ambient_backed_up
  -> target_installed
  -> mapping_updated
  -> committed
```

Sensitive stage and rollback files live beside their destination auth files. File data and containing directories are synced. Recovery rolls back pre-commit phases, finalizes committed transactions and preserves ambiguous residue for manual inspection.

## Concurrency and process lifecycle

- A helper process holds `flock` on an open file descriptor for operation, daemon and per-`CODEX_HOME` App Server locks.
- Configuration mutations reload under the operation lock before writing.
- Menu-visible operational state is committed under a separate held-FD state lock. Pause/resume and auto on/off project their result immediately, while refresh writers reload current config before commit so an older poll cannot restore stale UI flags.
- Notification crossing memory is stored separately from public menu state. The bounded routing event ledger uses only slot numbers, percentages, reason codes, timestamps and hashed quota-window identifiers; account labels, email, auth and token material are excluded.
- App Server children run in independent process groups. Graceful close escalates to `SIGTERM` and `SIGKILL`; residual groups are treated as errors.
- The menu serializes commands and coalesces timer/manual refresh requests.

## Data excluded from the repository

- auth, tokens, cookies, email addresses and real account identifiers
- runtime config/state, logs, compatibility approvals, smoke evidence and transaction journals
- personal absolute paths and browser profiles
- live quota values, production timelines and private operational handoffs

## Known limitations

- Desktop auth switching is not an official OpenAI multi-account API.
- The router cannot prove that an active desktop task is idle, so it never automatically quits a running app.
- A notification action only opens the existing confirmed safe-switch path. If ChatGPT cannot exit normally, the switch fails closed and no process is force-killed.
- The automation audit is limited to the configured directory and is not a system-global scheduler guarantee.
