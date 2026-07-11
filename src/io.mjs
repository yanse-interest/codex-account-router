import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsConstants from "node:fs";
import path from "node:path";

const { O_CREAT, O_EXCL, O_NOFOLLOW, O_RDONLY, O_WRONLY } = fsConstants.constants;

export async function fsyncDirectory(directory) {
  const handle = await fs.open(directory, O_RDONLY | O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function ensureDirectory(directory, mode = 0o700) {
  await fs.mkdir(directory, { recursive: true, mode });
  await fs.chmod(directory, mode);
  await assertSecureDirectory(directory);
}

export async function assertSecureDirectory(directory, label = "认证父目录") {
  const resolved = path.resolve(directory);
  const stat = await fs.lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label}必须是真实目录，不能是符号链接。`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`${label}不属于当前用户。`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${label}权限过宽；请设为仅当前用户可访问。`);
  }
  return stat;
}

export async function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
}

export async function writeJsonAtomic(file, value, mode = 0o600) {
  const directory = path.dirname(file);
  await ensureDirectory(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  const handle = await fs.open(temporary, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, mode);
  let renamed = false;
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.chmod(mode);
    await handle.close();
    await fs.rename(temporary, file);
    renamed = true;
    await fsyncDirectory(directory);
  } finally {
    try { await handle.close(); } catch {}
    if (!renamed) await fs.rm(temporary, { force: true });
  }
}

function assertSecureFileStat(stat, label) {
  if (!stat.isFile()) throw new Error(`${label}必须是普通文件，不能是符号链接。`);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`${label}不属于当前用户。`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${label}权限过宽；请设为仅当前用户可读写。`);
  }
  if (stat.nlink !== 1) throw new Error(`${label}不能有额外硬链接。`);
}

export async function openSecureRegularFile(file, label = "认证文件") {
  await assertSecureDirectory(path.dirname(file), `${label}父目录`);
  let handle;
  try {
    handle = await fs.open(file, O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ELOOP") throw new Error(`${label}不能是符号链接。`);
    throw error;
  }
  try {
    const stat = await handle.stat();
    assertSecureFileStat(stat, label);
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function assertSecureRegularFile(file, label = "认证文件") {
  const opened = await openSecureRegularFile(file, label);
  try {
    return opened.stat;
  } finally {
    await opened.handle.close();
  }
}

async function copyHandles(sourceHandle, destinationHandle) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    let written = 0;
    while (written < bytesRead) {
      const result = await destinationHandle.write(buffer, written, bytesRead - written, null);
      written += result.bytesWritten;
    }
    position += bytesRead;
  }
}

export async function stageOpaqueFile(source, destination, mode = 0o600) {
  const directory = path.dirname(destination);
  await assertSecureDirectory(directory);
  const sourceFile = await openSecureRegularFile(source);
  let destinationHandle;
  try {
    destinationHandle = await fs.open(
      destination,
      O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW,
      mode,
    );
    await copyHandles(sourceFile.handle, destinationHandle);
    await destinationHandle.chmod(mode);
    await destinationHandle.sync();
  } catch (error) {
    await fs.rm(destination, { force: true });
    throw error;
  } finally {
    await sourceFile.handle.close();
    if (destinationHandle) await destinationHandle.close();
  }
  await fsyncDirectory(directory);
  return destination;
}

export async function copyOpaqueAtomic(source, destination, mode = 0o600) {
  const directory = path.dirname(destination);
  await ensureDirectory(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(destination)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    await stageOpaqueFile(source, temporary, mode);
    await fs.rename(temporary, destination);
    renamed = true;
    await fsyncDirectory(directory);
  } finally {
    if (!renamed) await fs.rm(temporary, { force: true });
  }
}

export async function renameDurable(source, destination) {
  const sourceDirectory = path.dirname(source);
  const destinationDirectory = path.dirname(destination);
  await fs.rename(source, destination);
  await fsyncDirectory(destinationDirectory);
  if (sourceDirectory !== destinationDirectory) await fsyncDirectory(sourceDirectory);
}

export async function unlinkDurable(file) {
  await fs.unlink(file);
  await fsyncDirectory(path.dirname(file));
}

export function safeErrorCode(error) {
  if (typeof error?.code === "string") return error.code.toLowerCase();
  if (typeof error?.message === "string" && /^[a-z0-9_]+$/.test(error.message)) return error.message;
  return "operation_failed";
}
