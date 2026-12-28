import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Exercise the same reviewed installations as check-panel-host-console in its
// private HOME. Only the built Host's own PTY dependency is needed for this gate.
export async function verifyPanelPicker({ host, entry, project, ids, status, guiOnly = false }) {
  const { spawn } = createRequire(join(host, "packages/desktop/package.json"))("node-pty");
  assert.equal(process.env.PANEL_CONSOLE_FIXTURE, "1");
  assert.equal(project, join(process.env.HOME, "操作员's empty project"));
  assert.equal(status().state, "off");

  async function session(args, locale, interact, expectedExitCode = 0, cwd = project, cols = 140) {
    const pty = spawn(process.execPath, [entry, ...args], {
      cols,
      rows: 32,
      cwd,
      env: { ...process.env, TERM: "xterm-256color", LC_ALL: locale, LANG: locale },
    });
    let buffer = "";
    let exit;
    pty.onData((chunk) => {
      buffer = (buffer + chunk).slice(-64 * 1024);
    });
    pty.onExit((result) => {
      exit = result;
    });
    const wait = async (condition, label) => {
      const deadline = Date.now() + 20_000;
      while (!condition()) {
        if (exit || Date.now() >= deadline)
          throw Error("Panel terminal " + (exit ? "exited" : "timed out") + " before " + label);
        await delay(25);
      }
    };
    async function expect(needle) {
      await wait(() => buffer.includes(needle), JSON.stringify(needle));
      const end = buffer.indexOf(needle) + needle.length;
      const observed = buffer.slice(0, end);
      buffer = buffer.slice(end);
      return observed;
    }
    try {
      await interact((text) => pty.write(text), expect);
      await wait(() => exit, "normal shutdown");
      assert.equal(exit.exitCode, expectedExitCode);
      assert.ok(!exit.signal);
    } finally {
      if (!exit) {
        pty.kill();
        await wait(() => exit, "cleanup");
      }
    }
  }

  // Use a real terminal for completion and filtering. Configuring startup
  // should return to the caller without entering the selected package.
  const zh = "zh_CN.UTF-8";
  if (guiOnly) {
    // Do not send a key. A GUI-only project has no console to choose
    // and must return to the caller without waiting on an empty menu.
    await session(["panel", "startup", "--choose"], zh, async (_send, expect) => {
      const message = await expect("code-shell panel list");
      assert.match(message, /没有可用的面板 CLI/);
      assert.doesNotMatch(message, /每次启动时选择|面板 ID/);
    });
    await session(["panel", "startup", "--desktop"], zh, async (_send, expect) => {
      const message = await expect("启动设置 → 打开");
      assert.doesNotMatch(message, /运行 CLI/);
    });
    assert.equal(status().state, "off");
    console.log("PASS real PTY returns immediately for GUI-only projects without offering Run CLI");
    return;
  }
  assert.ok(ids.includes("starter-panel"));
  await session(["panel", "list"], zh, async (_send, expect) => {
    await expect(project);
    const list = await expect("code-shell panel startup --choose");
    assert.ok(list.includes("我的面板应用") && !list.includes("[启动页]"));
    for (const id of ids) assert.ok(list.includes("code-shell panel console " + id));
  });
  await session(["panel", "startup", "--choose"], zh, async (send, expect) => {
    const initial = await expect("回车取消");
    assert.ok(initial.includes("每次启动时选择"));
    send("*\r");
    await expect("code-shell panel startup --off");
  });
  assert.deepEqual(status(), { project, state: "menu" });
  for (const id of ["starter-panel", "video-download"]) {
    await session([], zh, async (send, expect) => {
      const initial = await expect("回车进入聊天");
      for (const listed of ids) assert.ok(initial.includes(listed));
      assert.ok(!initial.includes(":switch"));
      send(id + "\r");
      await expect(id + "> ");
      send(":commands --rea\t");
      await expect(":commands --read-only");
      send("\r");
      const list = await expect(id + "> ");
      assert.ok(list.includes(id === "starter-panel" ? '"context"' : '"jobs"'));
      assert.ok(!list.includes('"download"'));
      send(":format pre\t");
      await expect(":format pretty");
      send("\r");
      await expect('"format": "pretty"');
      await expect(id + "> ");
      send(":status\r");
      await expect('"panel": "' + id + '"');
      await expect('"project": ' + JSON.stringify(project));
      await expect(id + "> ");
      send(":format compact\r");
      await expect('{"ok":true,"result":{"format":"compact"}}');
      await expect(id + "> ");
      send(":status\r");
      await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
      await expect(id + "> ");
      // Type the next command while the first reply is pending. Insert
      // the missing letters at the saved cursor after the redraw.
      send(":status\r:stus\x1b[D\x1b[D");
      await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
      await expect(id + "> :stus");
      send("at\r");
      await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
      send(":quit\r");
    });
    assert.deepEqual(status(), { project, state: "menu" });
  }
  for (const [key, code] of [
    ["\x03", 130],
    ["\x04", 0],
  ]) {
    await session(
      [],
      "en_US.UTF-8",
      async (send, expect) => {
        await expect("Enter for chat");
        send(key);
      },
      code,
    );
  }
  assert.deepEqual(status(), { project, state: "menu" });
  console.log("PASS on-demand startup menu, per-terminal formatting, Ctrl+C and EOF");
  await session(["panel", "startup", "--off"], zh, async (_send, expect) => {
    await expect("已恢复普通聊天");
  });
  await session(["panel", "startup", "--choose"], zh, async (send, expect) => {
    const initial = await expect("回车取消");
    assert.ok(initial.includes("普通聊天") && initial.includes("[已保存]"));
    send("/我的面板\r");
    const filtered = await expect("回车取消");
    assert.ok(filtered.includes("starter-panel") && !filtered.includes("quant-lab"));
    send("star\t");
    await expect("starter-panel");
    send("\r");
    await expect("code-shell panel startup --off");
  });
  const saved = status();
  assert.equal(saved.state, "ready");
  assert.equal(saved.appId, "starter-panel");
  await session(["panel", "console"], zh, async (send, expect) => {
    const initial = await expect("回车取消");
    assert.ok(initial.includes(saved.appId + "  " + saved.version + "  [启动页]"));
    send("/starter " + saved.version + "\r");
    const exact = await expect("回车取消");
    assert.ok(exact.includes(saved.appId + "  " + saved.version + "  [启动页]"));
    assert.ok(!exact.includes("quant-lab"));
    send("/studio\r");
    const filtered = await expect("回车取消");
    assert.ok(filtered.includes("video-studio") && !filtered.includes("[启动页]"));
    send("\r");
  });
  assert.deepEqual(status(), saved, "filtering the picker must leave startup unchanged");
  for (const [locale, name, marker, ready] of [
    [zh, "我的面板应用", "[启动页]", "已就绪"],
    ["en_US.UTF-8", "My Panel App", "[startup]", "(ready)"],
  ]) {
    await session(["panel", "list"], locale, async (_send, expect) => {
      await expect(project);
      const result = await expect("code-shell panel startup --off");
      const marked = result.split(/\r?\n/).filter((line) => line.includes(marker));
      assert.equal(marked.length, 1);
      assert.ok(marked[0].includes(name) && marked[0].includes(saved.appId));
    });
    await session(["panel", "startup"], locale, async (_send, expect) => {
      await expect(project);
      assert.ok((await expect(ready)).includes(saved.appId + " " + saved.version));
    });
    await session(["panel", "startup", "--json"], locale, async (_send, expect) => {
      assert.deepEqual(JSON.parse(await expect("\n")), saved);
    });
  }
  console.log("PASS localized project listings, single verified marker and unchanged JSON");
  // Inspect the same installation from its parent. A copied command must
  // neither start in this parent nor clear its unrelated preference.
  const literal = project.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
  const suffix = " --project '" + literal + "'";
  await session(["panel", "list", "--project", project], zh, async (_send, expect) => {
    const list = await expect("code-shell panel startup --off" + suffix);
    for (const id of ids) assert.ok(list.includes("code-shell panel console " + id + suffix));
  }, 0, process.env.HOME);
  assert.deepEqual(status(), saved);
  console.log("PASS cross-directory terminal commands retain the reviewed project");
  await session(["panel", "console", "job-hunt-hq"], zh, async (send, expect) => {
    const greeting = await expect("job-hunt-hq> ");
    assert.ok(greeting.includes(JSON.stringify(project)));
    assert.match(greeting, /示例 run get_job_search_context --counts\r?\n/u);
    assert.ok(greeting.includes(":switch") && !greeting.includes(":format compact"));
    send(":help\r");
    await expect(":format compact");
    await expect("job-hunt-hq> ");
    send(":quit\r");
  }, 0, project, 40);
  console.log("PASS 40-column terminal keeps the full example on one line and help intact");
  const order = [saved.appId, ...ids.filter((id) => id !== saved.appId)];
  const firstOptions = {
    "design-studio": ["run list --filter", "run inspect --path", "run brief --path"],
    "job-hunt-hq": ["run get_job_search_context --summary"],
    "quant-lab": ["notes --summary", "notes --id"],
    "video-download": ["status --summary"],
    "video-studio": ["inspect --input-file"],
    "starter-panel": ["counter --input-file"],
  };
  await session([], "en_US.UTF-8", async (send, expect) => {
    await expect("Panel startup active.");
    for (const [index, id] of order.entries()) {
      const greeting = await expect(id + "> ");
      assert.ok(greeting.includes(":switch"));
      send(":status\r");
      await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
      await expect(id + "> ");
      // Completion edits the current line. It must neither dispatch the
      // lookup nor drop a keyword that was typed before the filter.
      send(":commands no-such-action --re\t");
      const completed = await expect(":commands no-such-action --read-only");
      assert.ok(!completed.includes('"commands":'));
      send("\r");
      await expect('{"ok":true,"result":{"commands":[]}}');
      await expect(id + "> ");
      // Edit the first flag, then erase the line without executing it.
      // The next answer must still come from this console in this project.
      for (const command of firstOptions[id]) {
        send(command.slice(0, command.indexOf("--") + 3) + "\t");
        const input = await expect(command);
        assert.ok(!input.includes('"ok":'));
        send("\x15:status\r");
        await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
        await expect(id + "> ");
      }
      if (id === "job-hunt-hq") {
        send("run get_job_search_context --c\t");
        const input = await expect("run get_job_search_context --counts");
        assert.ok(!input.includes('"ok":'));
        send("\r");
        const reply = await expect(id + "> ");
        assert.ok(reply.includes('"ok":true'));
      }
      if (id === "video-download") {
        send("jobs --s\t");
        const input = await expect("jobs --summary");
        assert.ok(!input.includes('"ok":'));
        send("\r");
        const reply = await expect(id + "> ");
        assert.ok(reply.includes('"jobs":[]'));
      }
      send(":swi\t");
      await expect(":switch");
      send("\r");
      const menu = await expect("Enter to cancel");
      for (const listed of ids) assert.ok(menu.includes(listed));
      assert.ok(menu.includes(saved.appId + "  " + saved.version + "  [startup]"));
      send((order[index + 1] ?? "") + "\r");
    }
  });
  assert.deepEqual(status(), saved, "switching terminals changed the startup selection");
  console.log(
    "PASS real PTY startup, localized filter, Tab completion, all panel switches and cancel",
  );
}
