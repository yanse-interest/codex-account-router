import { withOperationLock } from "./config.mjs";

export const USER_OPERATION_LOCK_WAIT_MS = 30_000;

export function withUserOperationLock(operation, env = process.env) {
  return withOperationLock(operation, env, { waitMs: USER_OPERATION_LOCK_WAIT_MS });
}
