import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);
const packages = [
  ["apps/design-studio", "design-studio", "design-studio.mjs", "project-runtime"],
  ["apps/job-hunt-hq", "job-hunt-hq", "job-hunt.mjs", "project-runtime"],
  ["apps/quant-lab", "quant-lab", "quant-lab.mjs", "project-runtime"],
  ["apps/video-download", "video-download", "video-download.mjs", "video-download-cli"],
  ["panels/video-studio", "video-studio", "video-studio.mjs", "project-runtime"],
  ["templates/starter", "starter-panel", "starter.mjs", "project-runtime"],
];

const workflows = {
  "design-studio": ["run list", "run brief --input-file brief.json"],
  "job-hunt-hq": [
    "run get_job_search_context --counts",
    "init",
    "run get_job_search_context --input-file scope.json",
  ],
  "quant-lab": ["presets"],
  "video-download": ["jobs --summary", "jobs"],
  "video-studio": ["overview", "init", "overview", "inspect"],
  "starter-panel": ["context"],
};

// These lookups include writes, media work and network operations. Looking
// them up must be inert, even inside a resident process with a valid project.
const helpQueries = {
  "design-studio": "run brief",
  "job-hunt-hq": "run save_candidate_context",
  "quant-lab": "backtest",
  "video-download": "download",
  "video-studio": "init",
  "starter-panel": "counter",
};

// Phrases an operator can take from the Chinese panel. Verify the actual
// installed entry points, including the built Video Studio catalog.
const panelSearches = {
  "design-studio": ["需求文档", "run brief"],
  "job-hunt-hq": ["简历 摘要", "run get_job_search_context"],
  "quant-lab": ["持仓 现金", "portfolio"],
  "video-download": ["任务列表", "jobs"],
  "video-studio": ["面板 JSON", "validate"],
  "starter-panel": ["本页计数", "counter"],
};

for (const [source, id, executable, skillId] of packages) {
  test(`${id}: installed package discovers its CLI without a webview or development dependencies`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "panel-cli-contract-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const installed = join(root, "installed package"),
      project = join(root, "empty project");
    await cp(new URL(`../${source}`, import.meta.url), installed, { recursive: true });
    await mkdir(project);
    const manifest = JSON.parse(
      await readFile(join(installed, ".codeshell-panel/panel.json"), "utf8"),
    );
    assert.equal(manifest.id, id);
    const skillPath = `agent/skills/${skillId}/SKILL.md`;
    assert.ok(manifest.agent.skills.includes(skillPath), "Runtime Skill must be declared");
    const skill = await readFile(join(installed, skillPath), "utf8");
    assert.ok(skill.includes("app/tools/console.mjs"), "Skill should document the terminal entry");
    assert.ok(
      skill.includes(`app/tools/${executable}`),
      "Runtime Skill must locate its bundled CLI",
    );

    // Test only discovery: no provider, model, external executable or project
    // mutation is needed. Reject accidental JavaScript networking in the child.
    const guard = join(root, "offline.cjs");
    await writeFile(
      guard,
      `
      const deny = () => { throw new Error("CLI discovery must be offline"); };
      for (const name of ["http", "https"]) {
        const api = require("node:" + name); api.request = api.get = deny;
      }
      const net = require("node:net"); net.connect = net.createConnection = deny;
      net.Socket.prototype.connect = deny;
      require("node:tls").connect = deny;
      globalThis.fetch = deny;
      require("node:module").syncBuiltinESMExports();
    `,
    );
    const { stdout, stderr } = await execute(
      process.execPath,
      ["--require", guard, join(installed, "app/tools", executable), "ops"],
      {
        cwd: project,
        env: { HOME: root, PATH: "" },
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      },
    );
    assert.equal(stderr, "");
    assert.equal(stdout.trim().split("\n").length, 1, "stdout must contain one JSON receipt");
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.ok(result.result && typeof result.result === "object");
    const consolePath = join(installed, "app/tools/console.mjs");
    const help = await execute(process.execPath, ["--require", guard, consolePath, "--help"], {
      cwd: project,
      env: { HOME: root, PATH: "" },
      timeout: 5000,
    });
    assert.equal(help.stderr, "");
    const welcome = JSON.parse(help.stdout);
    assert.equal(welcome.ok, true);
    assert.equal(welcome.result.panel, id);
    assert.match(welcome.result.launch, /--project/);
    assert.match(welcome.result.usage, /:commands.*:quit/);
    const session = execute(
      process.execPath,
      ["--require", guard, consolePath, "--project", project],
      {
        cwd: root,
        env: { HOME: root, PATH: "" },
        timeout: 15000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    session.child.stdin.end(
      [
        ":status",
        "ops",
        "[invalid",
        "_worker",
        "ops --project ..",
        "x".repeat(16385),
        '["ops"]',
        ":commands",
        ":help",
        "--help",
        "-h",
        ":help " + helpQueries[id],
        ":help _worker",
        ":help " + helpQueries[id] + " --project ..",
        ":commands",
        ":commands " + helpQueries[id].toUpperCase(),
        ":commands definitely-missing-operation",
        ":commands --read-only",
        ":commands --read-only " + helpQueries[id],
        '{"inputExample":"PRIVATE_REQUEST"}',
        ":status",
        ":commands --read-only " + panelSearches[id][0],
        ":quit",
        "ops",
      ].join("\n"),
    );
    const response = await session;
    assert.equal(response.stderr, "");
    const receipts = response.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(receipts.length, 22);
    assert.equal(receipts[19].error.code, "INVALID_ARGUMENT");
    assert.match(receipts[19].error.message, /JSON 对象.*:help.*--input-file/u);
    assert.doesNotMatch(receipts[19].error.message, /PRIVATE_REQUEST/);
    assert.deepEqual(receipts[20], receipts[0], "bad paste must leave the current panel ready");
    assert.deepEqual(receipts[0], {
      ok: true,
      result: { panel: id, project: await realpath(project) },
    });
    assert.deepEqual(receipts[1], result);
    assert.equal(receipts[2].error.code, "INVALID_ARGUMENT");
    assert.match(receipts[2].error.message, /JSON/);
    assert.doesNotMatch(receipts[2].error.message, /\[invalid/);
    for (const failure of receipts.slice(2, 6)) assert.equal(failure.ok, false);
    assert.deepEqual(
      receipts[6],
      result,
      "errors leave the same console ready for another command",
    );
    assert.deepEqual(await readdir(project), [], "ops must not initialize project state");
    const { commands } = receipts[7].result;
    const example = receipts[8].result.example;
    assert.deepEqual(example, welcome.result.example);
    assert.equal(receipts[8].result.usage, welcome.result.usage);
    assert.equal(receipts[8].result.launch, undefined, "switching projects requires a new console");
    assert.deepEqual(receipts[9], receipts[8]);
    assert.deepEqual(receipts[10], receipts[8]);
    const details = receipts[11].result;
    const name = helpQueries[id].split(" ").at(-1);
    assert.equal(receipts[11].ok, true);
    assert.equal(details.command, helpQueries[id]);
    const catalog = result.result;
    const descriptions = Array.isArray(catalog)
      ? catalog
      : (catalog.commands ?? catalog.operations);
    const operation = descriptions.find((item) => item.name === name);
    if (id === "video-download") {
      assert.deepEqual(details.inputExample, catalog.inputs.download);
      assert.ok(catalog.readOnlyCommands.includes("jobs"));
      assert.equal(details.readOnly, false, "a download is not a read-only task lookup");
    } else {
      assert.ok(details.inputSchema);
      assert.deepEqual(details.inputSchema, operation?.inputSchema ?? catalog.inputSchemas[name]);
      if (id === "quant-lab") {
        assert.deepEqual(details.inputExample, catalog.inputExamples.backtest);
        assert.equal(details.readOnly, true);
      } else assert.equal(details.readOnly, operation.readOnly);
    }
    assert.equal(details.commands, undefined);
    for (const failure of receipts.slice(12, 14))
      assert.equal(failure.error.code, "INVALID_ARGUMENT");
    assert.deepEqual(receipts[14], receipts[7]);
    assert.ok(receipts[15].result.commands.includes(helpQueries[id]));
    assert.deepEqual(receipts[16], { ok: true, result: { commands: [] } });
    const reads = receipts[17].result.commands;
    const matches = receipts[21].result.commands;
    assert.ok(matches.includes(panelSearches[id][1]), panelSearches[id][0]);
    assert.ok(matches.every((command) => reads.includes(command)));
    assert.ok(reads.includes(example[0] === "run" ? example.slice(0, 2).join(" ") : example[0]));
    assert.equal(receipts[18].result.commands.includes(helpQueries[id]), details.readOnly === true);
    for (const command of reads) {
      const key = command.replace(/^run /u, "");
      const operation = catalog.aliases?.[key] ?? key;
      const declaration = descriptions.find((item) => item.name === operation);
      assert.equal(
        declaration?.readOnly ?? catalog.readOnlyCommands?.includes(operation),
        true,
        command,
      );
    }
    assert.ok(commands.every((name) => !name.startsWith("_")));
    assert.ok(commands.includes(example[0] === "run" ? example.slice(0, 2).join(" ") : example[0]));
    assert.equal(workflows[id][0], example.join(" "));
    // The very first example must work offline, before any request files,
    // snapshots or project directories have been created by a workflow.
    const first = execute(process.execPath, ["--require", guard, consolePath], {
      cwd: project,
      env: { HOME: root, PATH: "" },
      timeout: 10000,
    });
    first.child.stdin.end(example.join(" ") + "\n:quit\n");
    const initial = JSON.parse((await first).stdout);
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    assert.deepEqual(await readdir(project), [], id + " welcome example must not write");

    // Actual package operations run only in this disposable project. No credentials or network.
    if (id === "design-studio") {
      await writeFile(join(project, "brief.md"), "# Test\n## Goals\n- Show the project list\n");
      await writeFile(join(project, "brief.json"), '{"path":"brief.md"}');
    }
    if (id === "job-hunt-hq")
      await writeFile(join(project, "scope.json"), '{"scope":"career_sources"}');
    if (id === "video-download") {
      const taskId = "12345678-1234-4567-8901-123456789abc";
      const directory = join(project, ".mimi-download-cli", "jobs", taskId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const task = {
        id: taskId, schemaVersion: 1, status: "failed", source: "cli", attempt: 3,
        createdAt: 1, updatedAt: 2, request: {}, outputDirectory: "/fixture/downloads",
        url: "https://media.invalid/?token=PRIVATE_MARKER",
        error: { code: "NETWORK_ERROR", message: "PRIVATE_DETAIL" },
      };
      await writeFile(join(directory, "task.json"), JSON.stringify(task), { mode: 0o600 });
    }
    const run = execute(
      process.execPath,
      ["--require", guard, "--", consolePath, "--project", project],
      {
        cwd: root,
        env: { HOME: root, PATH: "" },
        timeout: 15000,
      },
    );
    run.child.stdin.end([...workflows[id], "missing-operation", ":status", ":quit"].join("\n"));
    const replies = (await run).stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(replies.length, workflows[id].length + 2);
    assert.deepEqual(replies.pop(), receipts[0], "the project survives every command");
    assert.equal(replies.pop().ok, false);
    for (const reply of replies) assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const last = replies.at(-1).result;
    if (id === "design-studio") assert.deepEqual(last.goals, ["Show the project list"]);
    if (id === "job-hunt-hq") {
      assert.deepEqual(Object.keys(replies[0].result).sort(), ["counts", "initialized"]);
      assert.equal(replies[0].result.initialized, false);
      assert.equal(last.project.hasSnapshot, true);
    }
    if (id === "video-studio") {
      assert.equal(initial.result.exists, false);
      assert.equal(replies[2].result.exists, true);
      assert.equal(replies[2].result.revision, replies[1].result.revision);
      assert.equal(last.revision, replies[1].result.revision);
    }
    if (id === "quant-lab") assert.ok(last.presets.length);
    if (id === "video-download") {
      assert.deepEqual(initial.result.jobs, []);
      const summary = replies[0].result;
      assert.equal(summary.project, await realpath(project));
      assert.equal(summary.jobs.length, 1);
      assert.equal(summary.jobs[0].attempt, 3);
      assert.deepEqual(summary.jobs[0].error, { code: "NETWORK_ERROR" });
      assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_MARKER|PRIVATE_DETAIL|media\.invalid/);
      assert.match(last.jobs[0].url, /PRIVATE_MARKER/);
    }
    if (id === "starter-panel") assert.equal(last.root, await realpath(project));
  });
}

test("read-only command filtering trusts only explicit operation metadata and real aliases", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panel-reads-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "console.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `import { runConsole } from ${JSON.stringify(adapter)};
    let calls = 0;
    await runConsole("probe", async ([op]) => {
      if (op !== "ops" || ++calls !== 1) throw Error("unexpected execution");
      return {ok:true, result:{
        commands: [
          {name:"list", readOnly:true, description:"任务"},
          {name:"save", readOnly:false, description:"任务"},
          {name:"mistyped", readOnly:"true"},
          {name:"unknown"},
          "count",
        ],
        aliases:{ls:"list",put:"save",other:"unknown"},
        readOnlyCommands: ["count", "save"],
      }};
    }, {extra:["manual"]});`,
  );
  const run = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 10000,
  });
  run.child.stdin.end(":commands --read-only\n:commands 任务 --READ-ONLY\n:commands 任务\n:quit\n");
  const results = (await run).stdout.trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    results.map((item) => item.result.commands),
    [
      ["list", "count", "ls"],
      ["list", "ls"],
      ["list", "save", "ls", "put"],
    ],
  );
});

test("command search finds compact reads by option in published examples and schema descriptions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-command-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [id, query, expected] of [
    ["design-studio", "--filter", ["run list"]],
    ["job-hunt-hq", "--summary", ["run get_job_search_context"]],
    ["quant-lab", "--summary", ["notes"]],
    ["video-download", "--summary", ["jobs", "status"]],
    ["design-studio", "设计   --FILTER", ["run list"]],
    ["job-hunt-hq", "已投递 --summary", ["run get_job_search_context"]],
    ["quant-lab", "--summary notes", ["notes"]],
    ["video-download", "归档  --id-suffix", ["jobs"]],
  ]) {
    const entry = fileURLToPath(new URL(`../apps/${id}/app/tools/console.mjs`, import.meta.url));
    const run = execute(process.execPath, [entry], {
      cwd: root,
      env: { HOME: root, PATH: "" },
      timeout: 10000,
    });
    run.child.stdin.end(":commands " + query + "\n:commands " + query + " no-such-term\n:quit\n");
    const { stdout, stderr } = await run;
    assert.equal(stderr, "");
    const [response, missing] = stdout.trim().split("\n").map(JSON.parse);
    assert.deepEqual(missing.result.commands, []);
    const { commands } = response.result;
    for (const name of expected) assert.ok(commands.includes(name), id + " " + name);
    assert.deepEqual(await readdir(root), [], id + " command search wrote to the project");
  }
});

test("a renamed Starter console reports the installed manifest id and refuses terminal controls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-template-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "app copy");
  await cp(new URL("../templates/starter", import.meta.url), installed, { recursive: true });
  const manifest = join(installed, ".codeshell-panel/panel.json");
  const template = JSON.parse(await readFile(manifest, "utf8"));
  const run = () => {
    const request = execute(process.execPath, [join(installed, "app/tools/console.mjs")], {
      cwd: root,
      env: { HOME: root, PATH: "" },
      timeout: 10000,
    });
    request.child.stdin.end(":status\n:quit\n");
    return request;
  };
  await writeFile(manifest, JSON.stringify({ ...template, id: "demo-counter" }));
  assert.equal(JSON.parse((await run()).stdout).result.panel, "demo-counter");
  await writeFile(manifest, JSON.stringify({ ...template, id: "broken\u001b[31m" }));
  await assert.rejects(
    run(),
    (error) => JSON.parse(error.stdout).error.code === "INVALID_PANEL_ID",
  );
});

test("Starter never echoes broken manifest bytes or the installation path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = join(root, "PRIVATE_INSTALL");
  await cp(new URL("../templates/starter", import.meta.url), installed, { recursive: true });
  const manifest = join(installed, ".codeshell-panel/panel.json");
  const entry = join(installed, "app/tools/console.mjs");
  const run = (...args) => {
    const task = execute(process.execPath, [entry, ...args], {
      cwd: root,
      env: { HOME: root, PATH: "" },
      timeout: 5000,
    });
    task.child.stdin.end(":status\n:quit\n");
    return task;
  };
  for (const content of [
    '{"id": PRIVATE_MANIFEST}',
    "null",
    Buffer.concat([Buffer.from('{"id":"ok","k":"'), Buffer.from([255]), Buffer.from('"}')]),
    undefined,
  ]) {
    if (content === undefined) await rm(manifest);
    else await writeFile(manifest, content);
    for (const args of [[], ["--help"]]) {
      const failed = await run(...args).catch((error) => error);
      assert.equal(failed.code, 1);
      assert.equal(failed.stderr, "");
      assert.doesNotMatch(failed.stdout, /PRIVATE_|console-manifest-/u);
      assert.deepEqual(JSON.parse(failed.stdout), {
        ok: false,
        error: { code: "INVALID_PANEL_ID", message: "Invalid Panel App id." },
      });
    }
  }
  await writeFile(manifest, JSON.stringify({ id: "demo-recovered" }));
  for (const args of [[], ["--help"]])
    assert.equal(JSON.parse((await run(...args)).stdout).result.panel, "demo-recovered");
});

test("the resident console preserves quoted paths, CRLF and final commands without a newline", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "console project ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "counter data.json"), '{"value": 4, "amount": 3}');
  await writeFile(join(root, "Ada's data.json"), '{"value": 2, "amount": 6}');
  const file = new URL("../templates/starter/app/tools/console.mjs", import.meta.url);
  const session = execute(process.execPath, [fileURLToPath(file)], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  session.child.stdin.end(
    [
      '["counter","--input-file","counter data.json"]',
      'counter --input-file "counter data.json"',
      "counter --input-file 'counter data.json'",
      'counter --input-file "Ada\'s data.json"',
      'counter --input-file "counter data.json',
      'counter --input-file "counter data.json"extra',
      'context "--project" ..',
      "context",
    ].join("\r\n"),
  );
  const { stdout } = await session;
  const receipts = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(receipts.length, 8);
  assert.deepEqual(
    receipts.slice(0, 4).map((item) => item.result?.value),
    [7, 7, 7, 8],
  );
  for (const item of receipts.slice(4, 7)) assert.equal(item.error.code, "INVALID_ARGUMENT");
  assert.equal(receipts[7].result.root, root);
});

test("console receipts and project labels escape terminal and direction controls without changing data", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "console-label-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const label = "测试\u009b\u009d\u009c\u2028\u2029\u202e\u2069";
  const project = join(root, label);
  await mkdir(project);
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    for (const stream of [process.stdin, process.stdout, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    await runConsole("fixture", async () => ({ result: { commands: [] } }));
  `,
  );
  const session = execute(process.execPath, [entry], {
    cwd: project,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  session.child.stdin.end(":status\n:quit\n");
  const { stdout, stderr } = await session;
  assert.equal(JSON.parse(stdout).result.project, project);
  for (const text of [stdout, stderr]) {
    assert.match(text, /测试/);
    assert.doesNotMatch(text, /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u);
  }
});

test("pasting a request object never dispatches a command or echoes a field", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-object-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "echo.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `import { runConsole } from ${JSON.stringify(adapter)};
    let calls = 0;
    await runConsole("echo", async (argv) => ({ ok: true, result: { argv, calls: ++calls } }));`,
  );
  const session = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  session.child.stdin.end([
    '  {"PRIVATE_FIELD": "PRIVATE_VALUE"}',
    '{"PRIVATE_FIELD":',
    'echo \'{"limit":1}\'',
    '["echo","{literal}"]',
    ":quit",
  ].join("\n"));
  const { stdout, stderr } = await session;
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /PRIVATE_/);
  const rows = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 4);
  for (const { error } of rows.slice(0, 2)) {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /JSON 对象.*:help.*--input-file/u);
  }
  assert.deepEqual(rows[2].result, { argv: ["echo", '{"limit":1}'], calls: 1 });
  assert.deepEqual(rows[3].result, { argv: ["echo", "{literal}"], calls: 2 });
});

test("bad argument arrays and encoding never echo snippets or dispatch a partial command", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "console-invalid-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "echo.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    await runConsole("echo", async (argv) => ({ ok: true, result: argv }));
  `,
  );
  const session = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  session.child.stdin.end(
    Buffer.concat([
      Buffer.from('[PRIVATE_MARKER]\n["ok", "PRIVATE_MARKER",]\n["ok", {"PRIVATE_MARKER":1}]\n'),
      Buffer.from([0xff, 0xfe, 0x0a]),
      Buffer.from('["echo","PRIVATE_MARKER\\ud800"]\n["echo","\\udfffPRIVATE_MARKER"]\n'),
      Buffer.from('["echo","重试成功","\\ud83d\\udcc2","�","\\\\ud800"]\n:quit\n'),
    ]),
  );
  const { stdout, stderr } = await session;
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /PRIVATE_MARKER/);
  const rows = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 7);
  for (const row of rows.slice(0, 6)) assert.equal(row.error.code, "INVALID_ARGUMENT");
  assert.match(rows[0].error.message, /JSON.*双引号/);
  assert.match(rows[2].error.message, /字符串/);
  assert.match(rows[3].error.message, /UTF-8/);
  assert.match(rows[4].error.message, /Unicode/);
  assert.match(rows[5].error.message, /Unicode/);
  assert.deepEqual(rows[6], { ok: true, result: ["echo", "重试成功", "📂", "�", "\\ud800"] });
});

test("quoted arguments are literal, cannot change the project, and never expand shell syntax", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "console-literals-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "echo.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    await runConsole("echo", async (argv) => ({ ok: true, result: argv }));
  `,
  );
  const session = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  session.child.stdin.end(
    [
      String.raw`echo "C:\Program Files\example.json" '$HOME $(pwd) * | > out' operator's`,
      'echo "--project=other"',
      '"_worker" do-not-run',
      'echo ""',
      'echo "unclosed',
      "echo plain",
    ].join("\n"),
  );
  const receipts = (await session).stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(receipts.length, 6);
  assert.deepEqual(receipts[0].result, [
    "echo",
    String.raw`C:\Program Files\example.json`,
    "$HOME $(pwd) * | > out",
    "operator's",
  ]);
  for (const item of receipts.slice(1, 5)) assert.equal(item.error.code, "INVALID_ARGUMENT");
  assert.deepEqual(receipts[5].result, ["echo", "plain"]);
  assert.deepEqual(await readdir(root), ["echo.mjs"]);
});

for (const [replaced, removed] of [
  ["project", false],
  ["entry", false],
  ["project", true],
  ["entry", true],
]) {
  const reason = removed ? "moved" : "replaced";
  test(`the console exits before dispatch if the ${replaced} has been ${reason}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "console-identity-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = join(root, "project");
    const tools = join(root, "starter/app/tools");
    const entry = join(tools, "console.mjs");
    await mkdir(project);
    await cp(new URL("../templates/starter", import.meta.url), join(root, "starter"), {
      recursive: true,
    });
    const run = execute(process.execPath, [entry, "--project", project], {
      cwd: root,
      env: { HOME: root, PATH: "" },
      timeout: 10000,
    });
    const finished = run.catch((error) => error);
    run.child.stdin.write(":status\n");
    await once(run.child.stdout, "data");
    const target = replaced === "project" ? project : entry;
    await rename(target, target + ".old");
    if (!removed) {
      if (replaced === "project") await mkdir(target);
      else await writeFile(target, "");
    }
    run.child.stdin.end("context\ncontext\n");
    const result = await finished;
    assert.equal(result.code, 1);
    const receipts = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      receipts.map((item) => item.ok),
      [true, false],
    );
    assert.equal(receipts[1].error.code, removed ? "ENOENT" : "INVALID_ARGUMENT");
    assert.match(receipts[1].error.message, /重新打开控制台/);
    assert.doesNotMatch(JSON.stringify(receipts[1]) + result.stderr, /console-identity-|console\.mjs/);
  });
}

test("a missing startup directory is reported without echoing the requested path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("../templates/starter/app/tools/console.mjs", import.meta.url));
  const run = execute(process.execPath, [entry, "--project", join(root, "PRIVATE_PROJECT")], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 5000,
  });
  run.child.stdin.end("context\n");
  const result = await run.catch((error) => error);
  assert.equal(result.code, 1);
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.error.code, "ENOENT");
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_PROJECT|console-missing-/);
  assert.match(reply.error.message, /项目目录/);
});

test("the installed Quant console finds aliases and reports the same schema without reading holdings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-aliases-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consolePath = fileURLToPath(
    new URL("../apps/quant-lab/app/tools/console.mjs", import.meta.url),
  );
  const run = execute(process.execPath, [consolePath], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 10000,
  });
  run.child.stdin.end(
    ":commands hold\n:help holdings\n:help portfolio\n:help portfolio/holdings\n:quit\n",
  );
  const [matches, alias, real, qualified] = (await run).stdout.trim().split("\n").map(JSON.parse);
  assert.ok(matches.result.commands.includes("holdings"));
  assert.ok(matches.result.commands.includes("portfolio/holdings"));
  assert.ok(real.result.inputSchema);
  for (const [entry, name] of [
    [alias, "holdings"],
    [qualified, "portfolio/holdings"],
  ]) {
    assert.deepEqual(entry.result, { ...real.result, command: name, aliasOf: "portfolio" });
  }
  assert.deepEqual(await readdir(root), []);
});

test("only an interactive host picker can switch panels and it receives no arguments", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    if (process.env.TERMINAL) {
      for (const stream of [process.stdin, process.stdout, process.stderr])
        Object.defineProperty(stream, "isTTY", { value: true });
      process.stdin.setRawMode = () => {};
    }
    await runConsole("fixture", async ([command]) => {
      if (command === "ops") return { result: { commands: ["write"] } };
      return { ok: true, command };
    });
  `,
  );
  for (const [tty, host] of [
    [true, true],
    [true, false],
    [false, true],
  ]) {
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      env: {
        HOME: root,
        PATH: "",
        TERMINAL: tty ? "yes" : "",
        CODESHELL_PANEL_PICKER: host ? "fd3-v1" : "",
      },
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    let output = "",
      request = "";
    child.stdout.on("data", (bytes) => (output += bytes));
    child.stderr.resume();
    child.stdio[3].on("data", (bytes) => (request += bytes));
    const closed = once(child, "close");
    child.stdin.end(":help\n:switch other\n:switch\nwrite\n:quit\n");
    assert.deepEqual(await closed, [0, null]);
    const rows = output.trim().split("\n").map(JSON.parse);
    const supported = tty && host;
    assert.equal(rows[0].result.usage.includes(":switch"), supported);
    assert.equal(rows[1].ok, false);
    assert.equal(request, supported ? "?" : "");
    assert.equal(rows.length, supported ? 2 : 4);
    if (!supported) {
      assert.equal(rows[2].ok, false);
      assert.equal(rows[3].command, "write");
    }
  }
});

test("a narrow welcome keeps the first command on its own line and help stays complete", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "narrow-console-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "narrow.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  const example = ["run", "get_job_search_context", "--counts"];
  await writeFile(
    script,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    for (const stream of [process.stdin, process.stdout, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    Object.defineProperty(process.stderr, "columns", { value: 40 });
    process.stdin.setRawMode = () => {};
    await runConsole("narrow", async argv => {
      if (argv.join(" ") !== "ops") throw new Error("unexpected operation");
      return { ok: true, result: [] };
    }, { example: ${JSON.stringify(example)} });
  `,
  );
  for (const picker of [false, true]) {
    const session = execute(process.execPath, [script], {
      cwd: root,
      env: { HOME: root, PATH: "", ...(picker ? { CODESHELL_PANEL_PICKER: "fd3-v1" } : {}) },
      timeout: 5000,
    });
    session.child.stdin.end(":help\n:quit\n");
    const { stdout, stderr } = await session;
    const help = JSON.parse(stdout).result;
    assert.deepEqual(help.example, example);
    assert.match(help.usage, /:format compact/);
    assert.match(help.usage, /JSON/);
    const [project, ...rows] = stderr.slice(0, stderr.indexOf("\x1b")).trimEnd().split(/\r?\n/u);
    assert.equal(project, "narrow · " + JSON.stringify(root));
    assert.equal(rows.at(-1), "示例 " + example.join(" "));
    assert.ok(rows.length <= 5);
    for (const row of rows) {
      const width = Array.from(row).reduce((n, ch) => n + (ch.codePointAt(0) > 127 ? 2 : 1), 0);
      assert.ok(width <= 40, row);
    }
    const hints = rows.join("\n");
    for (const hint of [":commands", ":help", ":quit", ":status", "Tab"])
      assert.ok(hints.includes(hint));
    assert.equal(hints.includes(":switch"), picker);
  }
});

test("terminal formatting is local, preserves controls and never changes piped JSON lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-format-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  const reply = { ok: true, result: { rows: [{ title: "测试\n标题\u202e\u009b" }] } };
  await writeFile(
    entry,
    [
      "import { runConsole } from " + JSON.stringify(adapter) + ";",
      "for (const key of process.env.TERM_FDS.split(',')) if (key) Object.defineProperty(process[key],'isTTY',{value:true});",
      "process.stdin.setRawMode = () => {};",
      "await runConsole('fixture', async ([command]) => {",
      "  if (command === 'ops') return {result:{commands:['read']}};",
      "  if (command === 'read') return " + JSON.stringify(reply) + ";",
      "  if (command === 'large') return {ok:true, data:'x'.repeat(140 * 1024)};",
      "  throw Error('unexpected dispatch');",
      "});",
    ].join("\n"),
  );
  const run = (fds, input) => {
    const task = execute(process.execPath, [entry], {
      cwd: root,
      env: { HOME: root, PATH: "", TERM_FDS: fds },
      timeout: 10000,
    });
    task.child.stdin.end(input);
    return task;
  };
  const tty = "stdin,stdout,stderr";
  const { stdout, stderr } = await run(
    tty,
    ":format\n:format pretty\nread\n:format PRIVATE_MARKER\nlarge\n:format\n:format compact\nread\n:quit\n",
  );
  assert.match(stderr, /:format pretty/);
  assert.doesNotMatch(stdout, /PRIVATE_MARKER|unexpected dispatch|[\u009b\u202e]/u);
  const rows = stdout.trim().split(/\n(?=\{)/u);
  assert.equal(rows.length, 8);
  const values = rows.map(JSON.parse);
  assert.equal(values[0].result.format, "compact");
  assert.equal(values[1].result.format, "pretty");
  assert.match(rows[2], /\n  "result": \{\n    "rows": \[/u);
  assert.deepEqual(values[2], reply);
  assert.equal(values[3].error.code, "INVALID_ARGUMENT");
  assert.equal(values[4].data.length, 140 * 1024);
  assert.ok(!rows[4].includes("\n"));
  assert.equal(values[5].result.format, "pretty");
  assert.equal(values[6].result.format, "compact");
  assert.ok(!rows[7].includes("\n"));
  assert.deepEqual(values[7], reply);
  for (const fds of ["", "stdin,stderr", "stdout,stderr", "stdin,stdout"]) {
    const output = await run(fds, ":format pretty\nread\n:quit\n");
    const records = output.stdout.trim().split("\n").map(JSON.parse);
    assert.equal(records.length, 2);
    assert.equal(records[0].error.code, "INVALID_ARGUMENT");
    assert.deepEqual(records[1], reply);
  }
});

test("Tab completes a read-only example flag and a filtered search without dispatching either", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-flags-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    import { Readable } from "node:stream";
    // readline distinguishes an actual Tab key from a pasted tab character.
    // Keep each keystroke in a separate chunk even under heavy load.
    const keys = Array.from("run  context --c\\t\\r:commands 任务 --re\\t\\r:quit\\r");
    const input = Readable.from(keys.map(key => Buffer.from(key)), { objectMode: false, highWaterMark: 1 });
    Object.defineProperty(process, "stdin", { value: input });
    for (const stream of [process.stdin, process.stdout, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    const [flag, readOnly] = JSON.parse(process.env.OPTIONS);
    await runConsole("fixture", async (argv) => {
      if (argv[0] === "ops") return { result: [
        { name: "context", description: "任务", readOnly },
        { name: "write", description: "任务", readOnly: false },
      ] };
      return { argv };
    }, { example: ["run", "context", flag] });
  `,
  );
  for (const [flag, readOnly, expected] of [
    ["--counts", true, "--counts"],
    ["--counts", false, "--c"],
    ["--counts", "true", "--c"],
    ["--counts PRIVATE", true, "--c"],
    ["--counts=value", true, "--c"],
  ]) {
    const run = execute(process.execPath, [entry], {
      cwd: root,
      env: { HOME: root, PATH: "", OPTIONS: JSON.stringify([flag, readOnly]) },
      timeout: 10000,
    });
    run.child.stdin.end();
    const { stdout } = await run;
    const rows = stdout.trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows, [
      { argv: ["run", "context", expected] },
      { ok: true, result: { commands: readOnly === true ? ["run context"] : [] } },
    ]);
  }
});

test("Tab offers only declared first flags on read operations and never inserts values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-read-options-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  const lines = [
    "run  list  --s", "run list --f", "run list --p", "run list --b", "run list --d",
    "run list --filter --s", "run list --summary --s", "run save --s", "run unsafe --s",
    "run other --s", "run list --suf",
  ];
  await writeFile(entry, `
    import { runConsole } from ${JSON.stringify(adapter)};
    import { Readable } from "node:stream";
    const keys = JSON.parse(process.env.LINES).map(line => line + "\\t\\r").join("") + ":quit\\r";
    const input = Readable.from(Array.from(keys, key => Buffer.from(key)), { objectMode: false, highWaterMark: 1 });
    Object.defineProperty(process, "stdin", { value: input });
    for (const stream of [process.stdin, process.stdout, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    await runConsole("fixture", async (argv) => {
      if (argv[0] === "ops") return { result: [
        { name: "list", description: "do not infer --suffix", readOnly: true },
        { name: "save", readOnly: false }, { name: "unsafe", readOnly: "true" },
      ] };
      return { argv };
    }, {
      example: ["run", "list", "--summary"],
      readOptions: {
        "run list": ["--summary", "--filter", "--project", "--bad value", "--dir=private", 0],
        "run save": ["--summary"], "run unsafe": ["--summary"], "run other": ["--summary"],
      },
    });
  `);
  const run = execute(process.execPath, [entry], {
    cwd: root, env: { HOME: root, PATH: "", LINES: JSON.stringify(lines) }, timeout: 10000,
  });
  run.child.stdin.end();
  const rows = (await run).stdout.trim().split("\n").map(JSON.parse);
  const expected = ["run list --summary", "run list --filter", ...lines.slice(2)];
  assert.deepEqual(rows, expected.map(line => ({ argv: line.split(/\s+/u) })));
});

test("a reply preserves the cursor inside the partially edited next command", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-typeahead-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    for (const stream of [process.stdin, process.stdout, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    await runConsole("fixture", async ([command]) => {
      if (command === "ops") return { result: { commands: [] } };
      return { ok: false, command };
    });
  `,
  );
  const run = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 10000,
  });
  // Wait for each redraw to keep the two typed keys in separate reads.
  // Node 20 readline appends multi-key pastes even with a mid-line cursor.
  const edits = [[":stus", "a"], [":staus", "t"]];
  let display = "";
  run.child.stderr.on("data", (chunk) => {
    display += chunk;
    const [line, key] = edits[0] ?? [":status"];
    if (!display.includes("fixture> " + line) || run.child.stdin.writableEnded) return;
    display = "";
    if (key) {
      edits.shift();
      run.child.stdin.write(key);
    } else {
      run.child.stdin.end("\r:quit\r");
    }
  });
  // Both lines enter readline in one chunk. The first command still needs
  // asynchronous directory checks before it can redraw the second prompt.
  run.child.stdin.write(":status\r:stus\x1b[D\x1b[D");
  const { stdout } = await run;
  const results = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(results.length, 2);
  assert.equal(results[0].result.panel, "fixture");
  assert.deepEqual(results[1], results[0]);
});

test("Ctrl+C cancels pasted terminal commands before a queued line can dispatch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "console-interrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "entry.mjs");
  const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
  await writeFile(
    entry,
    `
    import { runConsole } from ${JSON.stringify(adapter)};
    for (const stream of [process.stdin, process.stderr])
      Object.defineProperty(stream, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    await runConsole("fixture", async ([command]) => {
      if (command === "ops") return { result: { commands: ["write"] } };
      return { ok: true, command };
    });
  `,
  );
  const run = execute(process.execPath, [entry], {
    cwd: root,
    env: { HOME: root, PATH: "" },
    timeout: 10000,
  });
  const finished = run.catch((error) => error);
  run.child.stdin.end("write\rwrite\r\x03");
  const result = await finished;
  assert.equal(result.stdout, "");
  assert.equal(result.code, 130);
});

test(
  "a cancelled command cannot dispatch the next buffered request",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "console-stop-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const entry = join(root, "entry.mjs");
    const adapter = new URL("../shared/panel-console.mjs", import.meta.url).href;
    await writeFile(
      entry,
      `
    import { runConsole } from ${JSON.stringify(adapter)};
    await runConsole("test", async ([command]) => {
      if (command === "first") await new Promise(resolve => {
        process.once("SIGTERM", resolve);
        process.stderr.write("ready");
      });
      return { ok: true, command };
    });
  `,
    );
    const run = execute(process.execPath, [entry], {
      cwd: root,
      env: { HOME: root, PATH: "" },
      timeout: 10000,
    });
    const finished = run.catch((error) => error);
    run.child.stdin.write("first\nsecond\n");
    await once(run.child.stderr, "data");
    run.child.kill("SIGTERM");
    const result = await finished;
    assert.equal(result.code, 143);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, command: "first" });
  },
);
