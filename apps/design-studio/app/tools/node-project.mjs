// Package-local filesystem adapter. The per-file protocol is shared with Host
// workspace writers; all other paths are ordinary, project-owned design files.
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const fail = (code, message) => Object.assign(new Error(message), { code });
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_PROJECT_READ_BYTES = 64 * 1024 * 1024;
// Match workspace.list so other project text files consume the same budget
// before the shared picker filters out everything except saved designs.
const workspaceText = /\.(?:css|csv|html|json|md|svg|tsv|txt|yaml|yml)$/iu;

// JSON escapes can produce lone UTF-16 surrogates even in valid UTF-8 input.
// Node would encode them as U+FFFD and could open a different existing file.
const unpairedSurrogate = /[\ud800-\udfff]/u;
function checkPathEncoding(path) {
  if (unpairedSurrogate.test(path)) throw fail("UNSAFE_PATH", "Path contains an unpaired Unicode surrogate.");
}

export function parseLocalJson(source, label) {
  try {
    return JSON.parse(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // V8 may quote private file contents in SyntaxError.message. Keep only
    // the numeric location, and preserve the CLI's existing SyntaxError mapping.
    const location = / at position \d{1,9}(?: \(line \d{1,9} column \d{1,9}\))?$/u.exec(error.message);
    throw new SyntaxError(`${label} is not valid JSON${location?.[0] ?? ""}.`);
  }
}

export function readTextFile(path, limit = MAX_INPUT_BYTES) {
  checkPathEncoding(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw fail("INVALID_FILE", "Input must be a regular file.");
    if (info.size > limit) throw fail("INPUT_TOO_LARGE", `Input exceeds ${limit} bytes.`);
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - bytes));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      bytes += count;
      if (bytes > limit) throw fail("INPUT_TOO_LARGE", `Input exceeds ${limit} bytes.`);
      chunks.push(chunk.subarray(0, count));
    }
    const buffer = Buffer.concat(chunks);
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch {
      throw fail("INVALID_UTF8", "Input must be valid UTF-8 text.");
    }
    return { content, bytes, revision: sha256(buffer) };
  } finally {
    closeSync(fd);
  }
}

export function isPortableProjectPath(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 512 &&
    !unpairedSurrogate.test(path) &&
    !isAbsolute(path) &&
    !/[\\:\u0000-\u001f\u007f]/u.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          part &&
          !part.startsWith(".") &&
          !/[. ]$/u.test(part) &&
          part.toLowerCase() !== "node_modules" &&
          !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(part.split(".")[0]),
      )
  );
}

// Native diagnostics can include an absolute path. Keep the OS code and only
// the requested project-relative location, including for nested diagnostics.
export function readWithContextSync(label, read, projectPath) {
  try {
    return read();
  } catch (error) {
    if (typeof error?.syscall !== "string" || typeof error.code !== "string") throw error;
    const path = isPortableProjectPath(projectPath) ? projectPath : null;
    const action = error.code === "ENOENT" ? "未找到" :
      ["EACCES", "EPERM"].includes(error.code) ? "无权读取" : "无法读取";
    const failure = fail(error.code, `${action}${label}${path ? " " + path : ""}。请检查位置和读取权限后重试。`);
    if (path) failure.projectPath = path;
    throw failure;
  }
}

export function createNodeProject(projectRoot) {
  checkPathEncoding(projectRoot);
  const supplied = resolve(projectRoot);
  if (lstatSync(supplied).isSymbolicLink())
    throw fail("UNSAFE_PATH", "Project cannot be a symlink.");
  const root = realpathSync(supplied);
  const rootIdentity = lstatSync(root);
  if (!rootIdentity.isDirectory()) throw fail("UNSAFE_PATH", "Project must be a directory.");
  const check = () => {
    const current = lstatSync(root);
    if (
      current.isSymbolicLink() ||
      realpathSync(root) !== root ||
      current.dev !== rootIdentity.dev ||
      current.ino !== rootIdentity.ino
    )
      throw fail("UNSAFE_PATH", "Project directory changed.");
  };
  const pathFor = (path, createParents = false) => {
    check();
    if (!isPortableProjectPath(path))
      throw fail("UNSAFE_PATH", "Expected a portable project-relative path.");
    const parts = path.split("/");
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      let info;
      try {
        info = lstatSync(current);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (createParents && index < parts.length - 1) {
          try {
            mkdirSync(current);
          } catch (mkdirError) {
            if (mkdirError.code !== "EEXIST") throw mkdirError;
          }
          info = lstatSync(current);
        }
      }
      if (info?.isSymbolicLink())
        throw fail("UNSAFE_PATH", "Symlinks are not allowed in project paths.");
      if (info && index < parts.length - 1 && !info.isDirectory())
        throw fail("UNSAFE_PATH", "Parent path must be a directory.");
    }
    return current;
  };
  let readBytes = 0;
  const read = (path, limit = MAX_INPUT_BYTES) => {
    const result = readWithContextSync("项目文件", () =>
      readTextFile(pathFor(path), Math.min(limit, MAX_PROJECT_READ_BYTES - readBytes)), path);
    readBytes += result.bytes;
    return { path, ...result };
  };
  const listDesignDirectory = (path) => {
    const directory = pathFor(path);
    const identity = lstatSync(directory);
    if (!identity.isDirectory()) throw fail("UNSAFE_PATH", "Expected a design directory.");
    const verify = () => {
      const current = lstatSync(pathFor(path));
      if (current.dev !== identity.dev || current.ino !== identity.ino)
        throw fail("UNSAFE_PATH", "Design directory changed.");
    };
    const entries = [];
    let truncated = false;
    const listing = opendirSync(directory);
    try {
      verify();
      // Bound enumeration even in directories dominated by unrelated files.
      for (let examined = 0; ; examined++) {
        const entry = listing.readSync();
        if (!entry) break;
        if (examined >= 4096) {
          truncated = true;
          break;
        }
        const child = `${path}/${entry.name}`;
        if (entry.isSymbolicLink() || !isPortableProjectPath(child)) continue;
        if (!entry.isDirectory() && !workspaceText.test(entry.name)) continue;
        const info = lstatSync(join(directory, entry.name), { throwIfNoEntry: false });
        if (!info || (!info.isDirectory() && !info.isFile())) continue;
        if (entries.length >= 200) {
          truncated = true;
          break;
        }
        if (info.isDirectory()) entries.push({ kind: "directory", path: child });
        else entries.push({ kind: "file", path: child, size: info.size, modifiedAt: info.mtimeMs });
      }
      verify();
    } finally {
      listing.closeSync();
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries, truncated };
  };
  const withLock = async (lock, verify, fn) => {
    const deadline = Date.now() + 5_000;
    let identity;
    for (;;) {
      verify();
      try {
        mkdirSync(lock, { mode: 0o700 });
        identity = lstatSync(lock);
        if (identity.isSymbolicLink() || !identity.isDirectory())
          throw fail("UNSAFE_PATH", "New write lock changed.");
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline)
          throw fail("REVISION_CONFLICT", "Another writer holds the lock. Reread before retrying.");
        await new Promise((done) => setTimeout(done, 25));
      }
    }
    let result, operationError, releaseError;
    try {
      verify();
      result = await fn();
    } catch (error) {
      operationError = error;
    }
    try {
      verify();
      const current = lstatSync(lock);
      if (
        current.isSymbolicLink() ||
        !current.isDirectory() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino
      )
        throw fail("UNSAFE_PATH", "Owned write lock changed; refusing removal.");
      rmdirSync(lock);
    } catch (error) {
      releaseError = error;
    }
    if (operationError && releaseError)
      throw new AggregateError(
        [operationError, releaseError],
        `${operationError.message}; ${releaseError.message}`,
        { cause: operationError },
      );
    if (releaseError) throw releaseError;
    if (operationError) throw operationError;
    return result;
  };
  const write = async (path, content, expectedRevision) => {
    if (typeof content !== "string" || Buffer.byteLength(content) > MAX_INPUT_BYTES)
      throw fail("INPUT_TOO_LARGE", "Output exceeds 16 MiB.");
    if (expectedRevision !== null && !/^[0-9a-f]{64}$/u.test(expectedRevision))
      throw fail("INVALID_ARGUMENT", "Writes require null or an exact SHA-256 revision.");
    const absolute = pathFor(path, true);
    const parentPath = dirname(absolute),
      parentIdentity = lstatSync(parentPath);
    const verify = () => {
      pathFor(path);
      const parent = lstatSync(parentPath);
      if (parent.dev !== parentIdentity.dev || parent.ino !== parentIdentity.ino)
        throw fail("UNSAFE_PATH", "Output parent directory changed.");
    };
    const compare = () => {
      let actual = null;
      try {
        actual = readTextFile(pathFor(path)).revision;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (actual !== expectedRevision)
        throw fail(
          "REVISION_CONFLICT",
          "File revision changed. Reread and preserve the current document.",
        );
    };
    const lockName = sha256(basename(absolute).normalize("NFC").toLowerCase());
    const lock = join(parentPath, `.codeshell-workspace-write-${lockName}.lock`);
    return withLock(lock, verify, () => {
      compare();
      const temporary = join(parentPath, `.design-studio-${randomUUID()}.tmp`);
      let fd;
      try {
        fd = openSync(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        writeFileSync(fd, content, "utf8");
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        verify();
        compare();
        if (expectedRevision === null) {
          try {
            linkSync(temporary, absolute);
          } catch (error) {
            if (error.code === "EEXIST") throw fail("REVISION_CONFLICT", "Output already exists.");
            throw error;
          }
        } else renameSync(temporary, absolute);
        return { path, bytes: Buffer.byteLength(content), revision: sha256(content) };
      } finally {
        if (fd !== undefined) closeSync(fd);
        try {
          unlinkSync(temporary);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    });
  };
  return {
    root,
    read,
    listDesignDirectory: path => readWithContextSync("目录", () => listDesignDirectory(path), path),
    write,
    withWriteLock: (fn) => withLock(join(root, ".design-studio-write.lock"), check, fn),
  };
}
