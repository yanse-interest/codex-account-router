import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertSecureRegularFile, copyOpaqueAtomic, readJson, writeJsonAtomic } from "../src/io.mjs";

test("atomic JSON writes and opaque auth copies use owner-only permissions", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-io-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const json = path.join(root, "state.json");
  await writeJsonAtomic(json, { safe: true });
  assert.deepEqual(await readJson(json), { safe: true });
  assert.equal((await fs.stat(json)).mode & 0o077, 0);

  const source = path.join(root, "source-auth.json");
  const destination = path.join(root, "nested", "auth.json");
  await fs.writeFile(source, "opaque-auth-bytes", { mode: 0o600 });
  await fs.chmod(source, 0o600);
  await copyOpaqueAtomic(source, destination);
  assert.equal(await fs.readFile(destination, "utf8"), "opaque-auth-bytes");
  assert.equal((await fs.stat(destination)).mode & 0o077, 0);
  await assertSecureRegularFile(destination);
});

test("auth helper rejects group-readable files", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-mode-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "auth.json");
  await fs.writeFile(source, "opaque", { mode: 0o640 });
  await fs.chmod(source, 0o640);
  await assert.rejects(assertSecureRegularFile(source));
});

test("auth helper opens with no-follow semantics and rejects hard links", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-router-link-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.chmod(root, 0o700);
  const source = path.join(root, "source-auth.json");
  const symlink = path.join(root, "symlink-auth.json");
  const hardlink = path.join(root, "hardlink-auth.json");
  await fs.writeFile(source, "opaque", { mode: 0o600 });
  await fs.symlink(source, symlink);
  await fs.link(source, hardlink);
  await assert.rejects(assertSecureRegularFile(symlink));
  await assert.rejects(assertSecureRegularFile(source), /硬链接/);
});
