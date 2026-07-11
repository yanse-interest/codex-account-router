# Security policy

## Reporting a vulnerability

Please do not open a public issue for suspected vulnerabilities, credential exposure or auth-boundary bypasses.

Use GitHub Security Advisories for the repository and include:

- affected version or commit
- platform and Codex/ChatGPT App versions
- reproduction steps that do not include real credentials
- expected and observed fail-closed behavior
- whether auth files, transaction recovery, process locks or automation boundaries are involved

Never attach real `auth.json`, tokens, cookies, email addresses, browser profiles or runtime state. Redact local usernames and absolute paths.

## Scope

High-priority areas include:

- auth file type/permission/link validation
- transaction crash recovery and rollback ambiguity
- ambient-to-slot identity confirmation
- cross-process locks and App Server process-group cleanup
- compatibility/build/smoke bypasses
- secret or personal-data persistence in logs and state

The desktop auth adapter is a compatibility layer, not an official OpenAI multi-account API.
