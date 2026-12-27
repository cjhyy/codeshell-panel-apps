import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Exercise the same reviewed installations as check-panel-host-console in its
// private HOME. Only the built Host's own PTY dependency is needed for this gate.
export async function verifyPanelPicker({ host, entry, project, ids, status }) {
  const { spawn } = createRequire(join(host, "packages/desktop/package.json"))("node-pty");
  assert.equal(process.env.PANEL_CONSOLE_FIXTURE, "1");
  assert.equal(project, join(process.env.HOME, "操作员's empty project"));
  assert.ok(ids.includes("starter-panel"));
  assert.equal(status().state, "off");

  async function session(args, locale, interact) {
    const pty = spawn(process.execPath, [entry, ...args], {
      cols: 140,
      rows: 32,
      cwd: project,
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
      assert.equal(exit.exitCode, 0);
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
  const order = [saved.appId, ...ids.filter((id) => id !== saved.appId)];
  await session([], "en_US.UTF-8", async (send, expect) => {
    await expect("Panel startup active.");
    for (const [index, id] of order.entries()) {
      const greeting = await expect(id + "> ");
      assert.ok(greeting.includes(":switch"));
      send(":status\r");
      await expect(JSON.stringify({ ok: true, result: { panel: id, project } }));
      await expect(id + "> ");
      send(":swi\t");
      await expect(":switch");
      send("\r");
      const menu = await expect("Enter to cancel");
      for (const listed of ids) assert.ok(menu.includes(listed));
      send((order[index + 1] ?? "") + "\r");
    }
  });
  assert.deepEqual(status(), saved, "switching terminals changed the startup selection");
  console.log(
    "PASS real PTY startup, localized filter, Tab completion, all panel switches and cancel",
  );
}
