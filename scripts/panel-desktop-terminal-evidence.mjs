import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

// node-pty does not use child_process.spawn. Match each user gesture to a
// separate sandbox wrapper receipt, the original reviewed snapshot and a
// clean exit. Never add a console to the manifest's nativeEntries allowlist.
export async function verifyPanelTerminalExits({
  receipts,
  terminals,
  projectsRoot,
  project,
  sources,
  ownerPids,
}) {
  const starts = receipts.filter((row) => row.event === "terminal-start");
  const expected = terminals ? [...terminals.launched, terminals.reopened] : [];
  const automatic = terminals?.automatic ?? [];
  const total = expected.length + automatic.length;
  assert.equal(starts.length, total, "Unexpected number of panel PTYs");
  assert.equal(receipts.filter((row) => row.event === "terminal-exit").length, total);
  if (!expected.length) return [];
  const cwd = await realpath(project);
  const root = await realpath(projectsRoot);
  // The manual launches are ordered. Concurrent automatic starts can reach
  // their wrappers in any order, but each must have its own approved entry.
  const entries = new Map(
    sources.map(({ id, digest }) => [
      join(root, ".versions", id, digest, "app/tools/console.mjs"),
      id,
    ]),
  );
  const pending = new Set(automatic);
  assert.equal(pending.size, automatic.length, "Duplicate automatic launch selection");
  const evidence = [];
  for (const [index, started] of starts.entries()) {
    const appId = index < expected.length ? expected[index] : entries.get(started.entry);
    if (index >= expected.length)
      assert.ok(pending.delete(appId), "Unselected or duplicate startup console");
    const source = sources.find((row) => row.id === appId);
    assert.ok(source, "Unreviewed terminal app");
    assert.match(source.digest, /^[a-f0-9]{64}$/u);
    assert.ok(Number.isSafeInteger(started.pid) && started.pid > 1);
    assert.ok(ownerPids.includes(started.ppid), "PTY did not belong to the isolated Electron Host");
    assert.equal(started.nodeOptionsPresent, false);
    assert.equal(started.cwd, cwd);
    assert.deepEqual(started.args, ["--project", cwd]);
    const entry = join(root, ".versions", appId, source.digest, "app/tools/console.mjs");
    assert.equal(started.entry, entry, "Console must be the exact restored package");
    assert.equal(await realpath(entry), entry);
    const bytes = await readFile(join(source.path, "app/tools/console.mjs"));
    assert.equal(started.entrySha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(await readFile(entry), bytes);
    const own = receipts.filter((row) => row.pid === started.pid);
    assert.equal(own.filter((row) => row.event === "terminal-start").length, 1);
    const exits = own.filter((row) => row.event === "terminal-exit");
    assert.equal(exits.length, 1, "Missing or duplicate PTY exit");
    const [exit] = exits;
    assert.equal(exit.ppid, started.ppid);
    assert.equal(exit.entry, entry);
    assert.equal(exit.code, 0);
    assert.ok(exit.at >= started.at);
    assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" }, "Panel PTY still running");
    evidence.push({
      appId,
      pid: started.pid,
      ppid: started.ppid,
      packageDigest: source.digest,
      entrySha256: started.entrySha256,
      start: started.at,
      exit: exit.at,
      code: exit.code,
      osAbsent: true,
    });
  }
  // The six initial shells must all have been alive before the first quit.
  const group = evidence.slice(0, expected.length - 1);
  assert.equal(new Set(group.map((row) => row.appId)).size, sources.length);
  assert.ok(
    Math.max(...group.map((row) => row.start)) <= Math.min(...group.map((row) => row.exit)),
  );
  const reopened = evidence[expected.length - 1];
  assert.ok(reopened.start >= Math.max(...group.map((row) => row.exit)));
  assert.equal(pending.size, 0);
  if (automatic.length) {
    const restored = evidence.slice(expected.length);
    assert.ok(
      restored.every((row) => row.start >= reopened.exit),
      "A setting change ran a console before relaunch",
    );
    assert.ok(
      Math.max(...restored.map((row) => row.start)) <= Math.min(...restored.map((row) => row.exit)),
      "Automatic terminals did not stay open together",
    );
  }
  return evidence;
}
