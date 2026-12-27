import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readServiceInput } from "../../../apps/video-download/app/tools/service.mjs";

test("cancelling a service waiting for EOF discards a complete but uncommitted request", async () => {
  const stream = new PassThrough();
  const controller = new AbortController();
  const pending = readServiceInput(stream, controller.signal);
  stream.write('{"action":"list"}');
  controller.abort();
  // The caller never delivers EOF. A cancellation must release the reader.
  const cleanup = setTimeout(() => stream.end(), 500);
  try {
    await assert.rejects(pending, { code: "CANCELLED" });
    assert.equal(stream.destroyed, true);
  } finally {
    clearTimeout(cleanup);
    stream.destroy();
  }
});

test("abandoned service and environment stdin pipes exit without dispatching or creating state", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "mimi-abandoned-input-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entries = [
    ["service", '{"action":"configure","expectedRevision":0,"paused":true,"maxConcurrent":2}'],
    ["environment", ""],
  ];
  const results = await Promise.all(entries.map(async ([name, text]) => {
    const path = fileURLToPath(new URL(`../../../apps/video-download/app/tools/${name}.mjs`, import.meta.url));
    const child = spawn(process.execPath, [path], {
      cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: "" }, stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "", stderr = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 23_000);
    try {
      // Exercise both a dropped end notification and a missing write.
      if (text) child.stdin.write(text);
      const exit = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      return { name, output, stderr, exit };
    } finally {
      clearTimeout(deadline);
      child.stdin.destroy();
    }
  }));
  for (const { name, output, stderr, exit } of results) {
    assert.deepEqual(exit, { code: 1, signal: null }, `${name} did not release its pipe: ${stderr}`);
    const response = JSON.parse(output);
    assert.equal(response.format, `mimi-download.${name}`);
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "INPUT_TIMEOUT");
  }
  assert.deepEqual(await readdir(cwd), []);
});
