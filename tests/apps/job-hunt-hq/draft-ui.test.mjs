import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { validateToolArgsStrict } from '@cjhyy/code-shell-core';
import { createDiscoveryAutomationHost } from './fixtures/discovery-automation-host.mjs';
import { prepareProjectSnapshotDocuments, hydrateProjectSnapshotDocuments } from '../../../apps/job-hunt-hq/app/snapshot-sharding-model.mjs';
const root = fileURLToPath(new URL('../../../apps/job-hunt-hq/app/', import.meta.url));
const toolManifest = JSON.parse(await readFile(new URL('../../../apps/job-hunt-hq/.codeshell-panel/panel.json', import.meta.url), 'utf8'));
let browser, server, url;
before(async () => {
  server = createServer(async (req, res) => {
    const path = resolve(root, '.' + new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '/index.html'));
    if (!path.startsWith(root.replace(/\/$/, '') + sep)) return res.writeHead(403).end();
    try {
      res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' })[extname(path)] || 'application/octet-stream' });
      res.end(await readFile(path));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await browser?.close(); server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve)); });

async function fixture(t, options = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  t.after(() => context.close());
  const page = await context.newPage();
  if (options.strictTools) await page.exposeFunction('__validateTool', (name, args) => validateToolArgsStrict(name, args, toolManifest.agent.tools.find(tool => tool.name === name).inputSchema));
  const { workspace, automationHost, ...browserOptions } = options;
  if (workspace) await page.exposeFunction("__workspace", workspace);
  if (automationHost) await page.exposeFunction("__automationHost", automationHost);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(options => {
    const projects = { a: { storage: {}, files: {}, writtenText: {} }, b: { storage: {}, files: {}, writtenText: {} } };
    for (const [id, project] of Object.entries(projects)) {
      project.files['job-hunt-panel.json'] = { schemaVersion: options.schemaVersion ?? 2, updatedAt: '2026-01-01T00:00:00Z',
        careerLibraryMigrationVersion: 1,
        jobs: [], versions: [], profile: { name: id },
        resume: { versionId: 'resume-' + id, kind: 'base', title: 'Resume ' + id,
          markdown: '# Resume ' + id, updatedAt: '2026-01-01T00:00:00Z' },
      };
      project.storage['job-hunt-state-v1'] = { localStateVersion: 2,
        interviewDraft: { answer: 'draft-' + id, updatedAt: '2026-01-01T00:00:00Z' },
      };
      if (options.savedView) project.storage['job-hunt-state-v1'].activeView = options.savedView;
      if (options.sessionHistory?.[id]) project.storage['job-hunt-state-v1'].sessionActivity = options.sessionHistory[id];
      if (options.projectSnapshots?.[id]) project.files['job-hunt-panel.json'] = options.projectSnapshots[id];
      if (options.projectFiles?.[id]) Object.assign(project.files, options.projectFiles[id]);
      if (options.readyDiscovery) {
        project.files['CODESHELL.md'] = '# Example project';
        project.files['job-hunt-panel.json'].channelVerifications = [{ providerId: 'boss', state: 'ready', sessionId: 'session-' + id, verifiedAt: '2026-10-09T00:00:00Z' }];
      }
      if (options.audioTasks) {
        project.tasks = {}; project.resources = {};
        project.files['job-hunt-panel.json'].questionBank = [{ id: 'question-' + id, question: '请说明项目数据的完整恢复策略？', status: 'ready', type: 'technical', category: '系统可靠性', competency: '数据恢复', answerPoints: ['保存', '校验', '恢复'], recommendedAnswer: '先验证完整性，再恢复到明确的目标项目。', sourceRefs: ['user:fixture'] }];
      }
      if (options.pdfTasks) {
        project.tasks = {};
        project.files['job-hunt-panel.json'].profile = { name: 'Example Candidate', role: 'Engineer', contact: 'example@example.com' };
        project.files['job-hunt-panel.json'].resume.markdown = '# Example Candidate\n\nexample@example.com\n\n## 项目经验\n\n- 完成公开项目功能';
        project.files['job-hunt-panel.json'].resume.claimEvidence = [{ claim: '完成公开项目功能', status: 'verified', importance: 'core', whyItMatters: '实际功能', sources: [{ kind: 'user', label: '本人确认', locator: '用户输入', evidence: 'PRIVATE EVIDENCE' }], interviewQuestions: [{ question: 'PRIVATE INTERVIEW QUESTION' }] }];
      }
      if (options.runningTasks) project.tasks = {
        pdf: { id: "pdf", entry: { name: "resume-pdf" }, status: "running", sequence: 1, createdAt: 1,
          input: { request: { source: { resumeId: "resume-" + id, updatedAt: "2026-01-01T00:00:00Z" } } } },
        audio: { id: "audio", entry: { name: "interview-transcribe" }, status: "running", sequence: 1, createdAt: 1,
          input: { request: { action: "interview-transcribe", assetId: "asset-" + "a".repeat(64), source: { questionId: "question-" + id } } } },
      };
      if (options.missingSnapshots?.includes(id)) delete project.files['job-hunt-panel.json'];
    }
    let current = 'a'; const listeners = [], calls = [], tools = {};
    const methods = ['storage.getSnapshot', 'storage.compareAndSet', 'workspace.info', 'workspace.list', 'workspace.readText', 'workspace.writeText', ...(options.extraMethods || [])];
    if (options.pdfTasks) methods.push('tasks.start', 'tasks.find', 'tasks.get', 'tasks.list', 'tasks.cancel', 'tasks.retry', 'resources.open');
    if (options.audioTasks) methods.push('resources.recordAudio', 'resources.list', 'resources.get', 'resources.open', 'tasks.start', 'tasks.find', 'tasks.get', 'tasks.list', 'tasks.cancel', 'credentials.connections.list');
    const ctx = () => ({ cwd: options.projectPaths?.[current] || '/workspace', sessionId: 'session-' + current, trusted: true, busy: false, availableMethods: methods,
      ...(options.scoped ? { projectScope: { version: 1, environmentId: 'fixture', projectId: current, rootId: 'root-' + current } } : {}), ...(options.hostContext || {}) });
    const snapshot = async (data, key) => {
      if (!(key in data)) return { exists: false, value: null, revision: null };
      const value = structuredClone(data[key]);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
      return { exists: true, value, revision: 'sha256:' + [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('') };
    };
    window.__fixture = { projects, calls, tools, switch(id, patch) {
      current = id;
      if (patch) options.hostContext = { ...options.hostContext, ...patch };
      listeners.forEach(fn => fn(ctx()));
    },
      failRead: options.failRead, failSnapshotBackup: options.failSnapshotBackup, hold: null, release: null,
      readOffline: options.readOffline, contextOffline: options.contextOffline, getContextCalls: 0 };
    if (options.lifecycle) {
      window.__fixture.setVisible = visible => {
        options.hostContext ??= {};
        if (visible === undefined) delete options.hostContext.visible;
        else options.hostContext.visible = visible;
        window.__fixture.switch(current);
      };
      const watches = new Map(), schedule = window.setInterval, cancel = window.clearInterval;
      const polls = new Map(), scheduleOnce = window.setTimeout, cancelOnce = window.clearTimeout;
      let sequence = 0;
      window.setTimeout = (run, delay, ...args) => {
        if (delay !== 5000) return scheduleOnce(run, delay, ...args);
        polls.set(--sequence, run);
        return sequence;
      };
      window.clearTimeout = id => { if (!polls.delete(id)) cancelOnce(id); };
      window.__fixture.pollCount = () => polls.size;
      window.__fixture.poll = () => {
        const callbacks = [...polls.values()];
        polls.clear();
        callbacks.forEach(callback => callback());
      };
      window.setInterval = (run, delay, ...args) => {
        if (delay !== 15_000) return schedule(run, delay, ...args);
        watches.set(--sequence, run);
        return sequence;
      };
      window.clearInterval = id => { if (!watches.delete(id)) cancel(id); };
      window.__fixture.watchCount = () => watches.size;
      window.__fixture.listenerCount = () => listeners.length;
      window.__fixture.tick = () => [...watches.values()].forEach(run => run());
      window.__fixture.hide = hidden => {
        Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
        document.dispatchEvent(new Event("visibilitychange"));
      };
    }
    window.codeshellPanel = {
      getContext: async () => {
        window.__fixture.getContextCalls++;
        if (window.__fixture.contextOffline) throw Error("context offline");
        const captured = ctx();
        if (options.deferInitial) await new Promise(resolve => { window.__fixture.releaseInitial = resolve; });
        return captured;
      },
      on(event, callback) { if (event === 'context.changed') listeners.push(callback); },
      registerTool(name, handler) { tools[name] = options.strictTools ? async args => { const error = await window.__validateTool(name, args); if (error) throw Error(error); return handler(args); } : handler; },
      async call(method, params = {}) {
        const id = current, project = projects[id]; calls.push({ id, method, params: structuredClone(params) });
        if (window.__fixture.hold === method) await new Promise(resolve => { window.__fixture.release = resolve; });
        if (options.audioTasks) {
          if (method === 'resources.recordAudio') {
            const asset = { id: 'asset-' + (id === 'a' ? 'a' : 'b').repeat(64), name: 'recording.webm', mimeType: 'audio/webm', bytes: 200 };
            project.resources[asset.id] = asset;
            return { asset };
          }
          if (method === 'resources.list') return { assets: Object.values(project.resources), total: Object.keys(project.resources).length };
          if (method === 'resources.get') { if (!project.resources[params.id]) throw Error('Not found'); return { asset: project.resources[params.id] }; }
          if (method === 'credentials.connections.list') return { connections: [{ id: 'audio-' + id, fingerprint: 'c'.repeat(32), model: 'fixture-stt', providerName: 'Test speech', tag: 'audio', entry: { tag: 'audio' }, adapterKind: 'openai', hasCredentials: true }] };
        }
        if (method === 'tasks.list') return Object.values(project.tasks).slice(params.offset, params.offset + params.limit).map(({ input, result, ...summary }) => structuredClone(summary));
        if (method === 'tasks.get') return structuredClone(project.tasks[params.id]);
        if (method === 'tasks.find') return structuredClone(Object.values(project.tasks).find(job => job.requestKey === params.requestKey) || null);
        if (method === 'tasks.start') {
          const job = { id: id + '-pdf-' + Object.keys(project.tasks).length, entry: { name: params.entry }, input: structuredClone(params.input), requestKey: params.requestKey, status: 'queued', createdAt: Date.now() };
          project.tasks[job.id] = job;
          if (options.losePdfStart) throw new Error('start reply lost');
          return structuredClone(job);
        }
        if (method === 'tasks.cancel' || method === 'tasks.retry') { project.tasks[params.id].status = method === 'tasks.cancel' ? 'cancelled' : 'queued'; return {}; }
        if (method === 'resources.open') return params;
        if (method === 'storage.getSnapshot') {
          if (window.__fixture.failRead && params.key === 'job-hunt-state-v1') throw new Error('disk unavailable');
          return snapshot(project.storage, params.key);
        }
        if (method === 'storage.compareAndSet') {
          const before = await snapshot(project.storage, params.key);
          const updated = before.revision === params.expectedRevision;
          if (updated) project.storage[params.key] = structuredClone(params.value);
          return { updated, snapshot: await snapshot(project.storage, params.key) };
        }
        if (method.startsWith('workspace.') && window.__workspace) return window.__workspace(method, params);
        if (method === 'workspace.info') {
          const cwd = options.projectPaths?.[id];
          return cwd ? { name: cwd.split('/').at(-1), cwd } : { name: id, cwd: '/workspace' };
        }
        if (method === 'workspace.list') {
          const prefix = params.path === '.' ? '' : params.path + '/';
          const children = new Map();
          for (const path of Object.keys(project.files)) {
            if (!path.startsWith(prefix)) continue;
            const [name, ...rest] = path.slice(prefix.length).split('/');
            children.set(name, { name, path: prefix + name, kind: rest.length ? 'directory' : 'file' });
          }
          return { entries: [...children.values()] };
        }
        if (method === 'workspace.readText') {
          if (window.__fixture.readOffline && params.path === "job-hunt-panel.json") throw Error("workspace offline");
          if (!(params.path in project.files)) throw new Error('ENOENT');
          const record = await snapshot(project.files, params.path);
          const written = project.writtenText[params.path];
          const content = written?.value === JSON.stringify(record.value) ? written.content
            : typeof record.value === 'string' ? record.value : JSON.stringify(record.value);
          return { content, revision: record.revision, modifiedAt: 1 };
        }
        if (method === 'workspace.writeText') {
          if (window.__fixture.failWrites) throw new Error('write unavailable');
          if (window.__fixture.failSnapshotBackup && params.path.startsWith('career-data/panel-backups/')) throw new Error('backup unavailable');
          const previous = await snapshot(project.files, params.path);
          if (params.expectedModifiedAt === null && previous.exists) throw new Error('file already exists');
          if (params.expectedRevision && params.expectedRevision !== previous.revision) throw new Error('revision conflict');
          project.files[params.path] = params.path.endsWith('.txt') ? params.content : JSON.parse(params.content);
          project.writtenText[params.path] = { content: params.content, value: JSON.stringify(project.files[params.path]) };
          if (params.path === 'job-hunt-panel.json' && window.__fixture.holdRootAck) {
            window.__fixture.holdRootAck = false;
            await new Promise(resolve => { window.__fixture.releaseRootAck = resolve; });
          }
          if (params.path === 'job-hunt-panel.json' && window.__fixture.loseRootAck) {
            window.__fixture.loseRootAck = false;
            throw new Error('lost root acknowledgement');
          }
          const record = await snapshot(project.files, params.path);
          return { revision: record.revision, modifiedAt: 2 };
        }
        if (method.startsWith('automations.') && window.__automationHost) return window.__automationHost(method, params, id);
        if (method === 'automations.list') return { automations: options.projectAutomations?.[id] || options.automations || [] };
        if (method === 'credentials.cookies.list') return { accounts: options.accounts || [] };
        if (method === 'agent.submitPrompt') return { accepted: true };
        return null;
      },
    };
    if (options.storageDenied) Object.defineProperty(window, 'localStorage', { get() {
      throw new DOMException('The document is sandboxed and lacks allow-same-origin', 'SecurityError');
    } });
    if (options.legacy) localStorage.setItem('job-hunt-critical-drafts-v1', JSON.stringify({
      interviewDraft: { answer: 'foreign-draft', updatedAt: '2099-01-01T00:00:00Z' },
    }));
  }, browserOptions);
  if (options.embedded) {
    await page.route(url + "/fixture-host", route => route.fulfill({
      contentType: "text/html",
      body: '<input id="host-input"><iframe name="panel" width="1180" height="630" src="/"></iframe>',
    }));
    await page.goto(url + "/fixture-host");
  } else await page.goto(url);
  return page;
}
const ready = page => page.waitForFunction(() => !document.querySelector('.app-shell').inert && document.querySelector('#draft-storage-status').textContent !== '正在连接草稿存储…');

async function jobInstructionPanel(t, otherId = "shared") {
  const snapshot = (company, id) => ({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, selectedJobId: id, profile: { name: company },
    jobs: [{ id, company, title: "测试岗位", status: "applied",
      description: "岗位职责：改进示例。任职要求：软件测试。".repeat(20) }],
  });
  const page = await fixture(t, {
    scoped: true, lifecycle: true, hostContext: { sessionId: "shared-session" },
    projectPaths: { a: "/workspace", b: "/workspace" },
    projectSnapshots: { a: snapshot("甲机构", "shared"), b: snapshot("乙机构", otherId) },
    sessionHistory: { a: [{
      id: "trace-a", status: "completed", workspace: "/workspace", instruction: "历史指令甲",
      target: { kind: "job", title: "甲机构 · 测试岗位", payload: { jobId: "shared" } },
    }] },
  });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').press("Enter");
  const open = page.locator("#open-session-bridge");
  const input = page.locator("#session-instruction");
  const send = page.locator("#send-session-instruction");
  await open.press("Enter");
  await input.fill("甲项目未发送草稿");
  await input.evaluate(field => field.setSelectionRange(1, 5, "backward"));
  return { page, open, input, send };
}

test("job instructions follow the Host project proof even for the same directory, Session and job ID", async t => {
  for (const update of ["none", "before", "away"]) {
    const { page, open, input, send } = await jobInstructionPanel(t, update === "before" ? "different" : "shared");
    if (update === "before") {
      await page.evaluate(() => {
        const host = window.__fixture;
        host.projects.a.files["job-hunt-panel.json"].jobs[0].company = "替换机构";
        host.tick();
      });
      await page.waitForFunction(() => document.querySelector("#send-session-instruction").disabled,
        undefined, { timeout: 2500 });
    }
    assert.deepEqual(await page.evaluate(() => {
      window.__fixture.switch("b");
      const drawer = document.querySelector("#session-bridge");
      return [drawer.hidden, drawer.querySelector("textarea").value, drawer.textContent.includes("甲")];
    }), [true, "", false], "clear the detached drawer synchronously before any Host reads settle");
    await ready(page);
    await open.press("Enter");
    assert.doesNotMatch(await page.locator("#session-bridge").textContent(), /甲|替换机构/);
    assert.doesNotMatch(await input.inputValue(), /甲/);
    assert.equal(await send.isEnabled(), true);
    await input.fill("乙项目未发送草稿");
    await page.evaluate(update => {
      const host = window.__fixture;
      if (update === "away") host.projects.a.files["job-hunt-panel.json"].jobs[0].company = "新机构";
      host.switch("a");
    }, update);
    await ready(page);
    assert.equal(await input.inputValue(), "");
    await open.press("Enter");
    assert.deepEqual(await input.evaluate(field => [field.value, field.selectionStart, field.selectionEnd,
      field.selectionDirection]), ["甲项目未发送草稿", 1, 5, "backward"]);
    assert.equal(await send.isDisabled(), update !== "none");
    await page.evaluate(() => window.__fixture.switch("b"));
    await ready(page);
    await open.press("Enter");
    assert.equal(await input.inputValue(), "乙项目未发送草稿");
    assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
      /未发送草稿/.test(JSON.stringify(c.params)) || ["workspace.writeText", "agent.submitPrompt"].includes(c.method))), false);
  }
});

test("a resumed job instruction waits for the current project read before its shortcut works", async t => {
  const { page, input, send } = await jobInstructionPanel(t);
  const reuse = page.locator('[data-session-activity-id="trace-a"]');
  const counts = () => page.evaluate(() => {
    const host = window.__fixture;
    return [host.listenerCount(), host.watchCount(), host.calls.filter(c =>
      c.method === "workspace.readText" && c.params.path === "job-hunt-panel.json").length, host.sendClicks];
  });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      host.sendClicks++;
    }, { capture: true });
    host.switch("a", { visible: false, capabilities: { packageAssets: { hasConsole: false } } });
    host.setVisible(false);
    host.tick();
    host.hold = "workspace.readText";
  });
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await counts(), [1, 0, 1, 0]);
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(true);
    host.setVisible(true);
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await counts(), [1, 1, 2, 0]);
  assert.equal(await reuse.isDisabled(), true);
  await page.evaluate(() => {
    const host = window.__fixture;
    const stale = host.release;
    host.release = null;
    host.setVisible(false);
    host.projects.a.files["job-hunt-panel.json"].jobs[0].company = "替换机构";
    host.setVisible(true);
    stale();
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.keyboard.press("Meta+Enter");
  assert.deepEqual(await counts(), [1, 1, 3, 0], "an older read cannot release the shortcut");
  assert.equal(await send.isDisabled(), true);
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  const rebind = page.locator("#session-quick-actions button").filter({ hasText: "替换机构" });
  await rebind.waitFor({ timeout: 2500 });
  assert.equal(await send.isDisabled(), true);
  assert.deepEqual(await input.evaluate(field => [field === document.activeElement, field.value,
    field.selectionStart, field.selectionEnd, field.selectionDirection]), [true, "甲项目未发送草稿", 1, 5, "backward"]);
  await rebind.press("Enter");
  const action = page.locator('[data-session-quick-index="0"]');
  await action.focus();
  await page.evaluate(() => { window.__fixture.setVisible(false); window.__fixture.setVisible(true); });
  await page.waitForFunction(() => !document.querySelector("#send-session-instruction").disabled,
    undefined, { timeout: 2500 });
  assert.equal(await action.evaluate(button => document.activeElement === button), true);
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await counts(), [1, 1, 5, 1]);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "agent.submitPrompt"].includes(c.method))), false);
});

test("revoked job instructions stay private until trusted and stale traces cannot undo target review", async t => {
  const { page, open, input, send } = await jobInstructionPanel(t);
  const reuse = page.locator('[data-session-activity-id="trace-a"]');
  const rerun = page.locator('[data-rerun-session-activity-id="trace-a"]');
  assert.equal(await reuse.isEnabled(), true);
  assert.equal(await rerun.isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => {
    window.__fixture.switch("a", { trusted: false });
    const drawer = document.querySelector("#session-bridge");
    return [drawer.hidden, drawer.querySelector("textarea").value, drawer.textContent.includes("甲")];
  }), [true, "", false]);
  await open.press("Enter");
  assert.equal(await input.isVisible(), false);
  assert.equal(await send.isDisabled(), true);
  await page.evaluate(() => {
    const host = window.__fixture;
    host.projects.a.files["job-hunt-panel.json"].jobs[0].location = "新地点";
    host.hold = "workspace.readText";
    host.switch("a", { trusted: true });
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await open.press("Enter");
  assert.equal(await input.inputValue(), "甲项目未发送草稿");
  assert.equal(await send.isDisabled(), true);
  assert.equal(await rerun.isDisabled(), true);
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  const rebind = page.locator("#session-quick-actions button").filter({ hasText: "新地点" });
  await rebind.waitFor({ timeout: 2500 });
  assert.equal(await send.isDisabled(), true);
  await rebind.press("Enter");
  assert.equal(await send.isEnabled(), true);
  assert.equal(await reuse.isDisabled(), true);
  assert.equal(await rerun.isDisabled(), true);
  await reuse.dispatchEvent("click");
  assert.equal(await input.inputValue(), "甲项目未发送草稿");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "agent.submitPrompt"].includes(c.method))), false);
});

test('Session instruction acknowledgement reports submission and preserves the user display text', async t => {
  const page = await fixture(t, { extraMethods: ['agent.submitPrompt'] }); await ready(page);
  await page.locator('#open-session-bridge').click();
  await page.locator('#session-instruction').fill('请检查候选人资料');
  await page.locator('#send-session-instruction').click();
  await page.waitForFunction(() => window.__fixture.calls.some(call => call.method === 'agent.submitPrompt'));
  await page.locator('#toast').filter({ hasText: '已发送到当前 Session' }).waitFor();
  const submitted = await page.evaluate(() => window.__fixture.calls.find(call => call.method === 'agent.submitPrompt'));
  assert.equal(submitted.params.displayText, '请检查候选人资料');
  assert.doesNotMatch(await page.locator('#toast').textContent(), /已完成/);
  assert.match(await page.locator('#session-bridge-state-label').textContent(), /任务已发送/);
});

test('cloud PDF export keeps its source, recovers a lost reply, cancels and downloads the captured result', async t => {
  const page = await fixture(t, { pdfTasks: true, losePdfStart: true }); await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('#print-resume').click();
  await page.waitForFunction(() => Object.keys(window.__fixture.projects.a.tasks).length === 1);
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '取消导出' }).click();
  await page.waitForFunction(() => Object.values(window.__fixture.projects.a.tasks)[0].status === 'cancelled');
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '重试本次导出' }).click();
  await page.waitForFunction(() => Object.values(window.__fixture.projects.a.tasks)[0].status === 'queued');
  const input = await page.evaluate(() => Object.values(window.__fixture.projects.a.tasks)[0].input.request);
  assert.equal(input.source.resumeId, 'resume-a');
  assert.match(input.html, /完成公开项目功能/);
  assert.doesNotMatch(input.html, /PRIVATE EVIDENCE|PRIVATE INTERVIEW QUESTION/);
  await page.evaluate(() => {
    const job = Object.values(window.__fixture.projects.a.tasks)[0];
    job.status = 'succeeded'; job.completedAt = Date.now();
    const sha256 = 'a'.repeat(64), assetId = 'asset-' + sha256;
    job.result = { artifacts: [{ role: 'pdf', bytes: 1234, sha256, assetId, mimeType: 'application/pdf', asset: { id: assetId } }] };
  });
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '刷新任务' }).click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.pdfExports?.length === 1);
  await page.locator('#resume-file-list').getByRole('button', { name: '打开／下载 PDF' }).click();
  const calls = await page.evaluate(() => window.__fixture.calls);
  assert.equal(calls.filter(call => call.method === 'tasks.start').length, 1);
  assert.equal(calls.some(call => call.method === 'workspace.exportPdf'), false);
  assert.equal(calls.find(call => call.method === 'resources.open').params.assetId, 'asset-' + 'a'.repeat(64));
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  assert.equal(await page.locator('.resume-pdf-tasks [data-pdf-task-id]').count(), 0);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.pdfExports?.length || 0), 0);
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  await page.waitForFunction(() => document.querySelector('.resume-pdf-tasks [data-pdf-task-id]'));
  assert.equal(await page.evaluate(() => Object.keys(window.__fixture.projects.a.tasks).length), 1);
});
async function backup(page) {
  const download = page.waitForEvent('download'); await page.locator('#download-draft-backup').click();
  return JSON.parse(await readFile(await (await download).path(), 'utf8'));
}

test('a completed cloud PDF remains downloadable when its receipt save fails and refresh retries persistence', async t => {
  const page = await fixture(t, { pdfTasks: true }); await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('#print-resume').click();
  await page.waitForFunction(() => Object.keys(window.__fixture.projects.a.tasks).length === 1);
  await page.evaluate(() => {
    window.__fixture.failWrites = true;
    const job = Object.values(window.__fixture.projects.a.tasks)[0];
    job.status = 'succeeded'; job.completedAt = Date.now();
    const sha256 = 'b'.repeat(64), assetId = 'asset-' + sha256;
    job.result = { artifacts: [{ role: 'pdf', bytes: 100, sha256, assetId, mimeType: 'application/pdf', asset: { id: assetId } }] };
  });
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '刷新任务' }).click();
  await page.waitForFunction(() => document.querySelector('.resume-pdf-tasks [role="status"]').textContent.includes('失败'));
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '打开／下载 PDF' }).click();
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'resources.open').length), 1);
  await page.evaluate(() => { window.__fixture.failWrites = false; });
  await page.locator('.resume-pdf-tasks').getByRole('button', { name: '刷新任务' }).click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.pdfExports?.length === 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'tasks.start').length), 1);
});

test("project details hide console hints only for explicit absence and preserve focus and drafts", async t => {
  const page = await fixture(t, { scoped: true, hostContext: { capabilities: { packageAssets: { hasConsole: false } } } });
  await ready(page);
  await page.setViewportSize({ width: 320, height: 640 });
  const setConsole = value => page.evaluate(value => window.__fixture.switch("a", {
    capabilities: value === undefined ? undefined : { packageAssets: { hasConsole: value } },
  }), value);
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  const details = page.locator("#project-details");
  const command = page.locator("#project-cli-counts");
  await page.locator("#project-details > summary").press("Enter");
  await page.locator("#project-directory > summary").press("Enter");
  await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent === "/workspace",
    undefined, { timeout: 2000 });
  assert.doesNotMatch(await details.innerText(), /CLI|:status|--counts/);
  assert.equal(await command.isVisible(), false);
  await page.keyboard.press("Tab");
  assert.equal(await page.locator("#sync-project-context:focus").count(), 1);
  for (const value of [true, undefined, 0, "false"]) {
    await setConsole(false);
    await setConsole(value);
    assert.equal(await command.isVisible(), true);
    assert.match(await details.innerText(), /:status/);
    assert.equal(await page.locator("#sync-project-context:focus").count(), 1);
  }

  await page.evaluate(() => {
    window.__fixture.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      window.__fixture.sendClicks++;
    }, { capture: true });
  });
  await page.locator("#open-session-bridge").press("Enter");
  const instruction = page.locator("#session-instruction");
  await instruction.fill("仅用于测试的草稿");
  await instruction.evaluate(input => input.setSelectionRange(1, 5, "backward"));
  await setConsole(false);
  assert.deepEqual(await instruction.evaluate(input => [document.activeElement === input, input.selectionStart,
    input.selectionEnd, input.selectionDirection]), [true, 1, 5, "backward"]);
  await setConsole(true);
  await command.focus();
  await setConsole(false);
  assert.equal(await page.locator("#project-details > summary:focus").count(), 1);
  assert.equal(await command.isVisible(), false);
  assert.equal(await page.locator("#project-directory-path").textContent(), "/workspace");
  await page.keyboard.press("Control+Enter");
  assert.equal(await page.evaluate(() => window.__fixture.sendClicks), 0);
  assert.equal(await instruction.inputValue(), "仅用于测试的草稿");
  await instruction.press("Meta+Enter");
  assert.equal(await page.evaluate(() => window.__fixture.sendClicks), 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(call =>
    ["workspace.writeText", "agent.submitPrompt"].includes(call.method))), false);
});

test("same-name project directories are visible only on request and cleared across a switch or hide", async t => {
  const base = "/PRIVATE_PARENT_" + "x".repeat(48);
  const paths = { a: base + "/甲 组/求职清单", b: base + "/乙 组/求职清单" };
  const page = await fixture(t, { scoped: true, lifecycle: true, projectPaths: paths, hostContext: { sessionId: "shared" } });
  const path = page.locator("#project-directory-path");
  assert.equal(await path.count(), 1, "project details provide an on-demand directory check");
  const expand = async (id, width) => {
    await page.setViewportSize({ width, height: 680 });
    await ready(page);
    assert.equal(await page.locator("#workspace-label").getAttribute("title"), "求职清单");
    assert.equal(await path.textContent(), "");
    await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
    await page.locator('[data-data-workspace="evidence"]').press("Enter");
    await page.locator('[data-source-section="project-details"]').press("Enter");
    await page.waitForFunction(() => {
      const heading = document.querySelector("#project-details > summary:focus")?.getBoundingClientRect();
      return heading?.top >= document.querySelector(".side-nav").getBoundingClientRect().bottom && heading.bottom < innerHeight;
    }, undefined, { timeout: 2000 });
    assert.equal(await path.textContent(), "", "opening project details alone must not reveal private folders");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#project-directory > summary:focus").count(), 1);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent, undefined, { timeout: 2000 });
    assert.equal(await path.textContent(), paths[id]);
    assert.ok(await path.evaluate(node => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth));
    assert.doesNotMatch(await page.locator(".topbar").innerText(), /PRIVATE_PARENT/);
  };
  await expand("a", 320);
  await page.evaluate(() => window.__fixture.switch("b"));
  await expand("b", 390);
  await page.evaluate(() => window.__fixture.setVisible(false));
  assert.equal(await path.textContent(), "");
  await page.evaluate(() => window.__fixture.setVisible(true));
  assert.equal(await page.locator("#project-directory").evaluate(node => node.open), false);
  await page.locator("#project-directory > summary").press("Enter");
  await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent, undefined, { timeout: 2000 });
  await page.locator('.side-nav [data-view-target="dashboard"]').press("Enter");
  assert.equal(await path.textContent(), "");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("project directory ignores stale releases across Host identity, visibility and trust changes", async t => {
  const scope = { version: 1, environmentId: "same", projectId: "shared", rootId: "root" };
  const page = await fixture(t, { scoped: true, lifecycle: true, hostContext: { sessionId: "same", projectScope: scope } });
  await ready(page);
  const toggle = page.locator("#project-directory > summary");
  const path = page.locator("#project-directory-path");
  const closed = async () => {
    assert.equal(await page.locator("#project-directory").evaluate(node => node.open), false);
    assert.equal(await path.textContent(), "");
  };
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  await page.locator('#project-details > summary').press("Enter");
  const other = { ...scope, environmentId: "other" };
  for (const projectScope of [other, { ...other, rootId: "other-root" }]) {
    await toggle.focus();
    await page.keyboard.down("Space");
    await page.evaluate(projectScope => {
      const host = window.__fixture;
      Object.assign(host.projects.a.storage["job-hunt-state-v1"], { activeView: "materials", dataWorkspaceMode: "sync" });
      host.switch("a", { projectScope });
    }, projectScope);
    await ready(page);
    assert.ok(await toggle.isVisible());
    await page.keyboard.up("Space");
    await closed();
  }
  await toggle.press("Space");
  await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent, undefined, { timeout: 2000 });
  assert.equal(await page.evaluate(() => {
    window.__fixture.switch("a", { trusted: false });
    return document.querySelector("#project-directory-path").textContent;
  }), "", "trust loss must clear the path before the next task");
  await page.evaluate(() => window.__fixture.switch("a", { trusted: true }));
  await closed();
  await toggle.hover();
  await page.mouse.down();
  await page.evaluate(() => {
    window.__fixture.switch("a", { trusted: false });
    window.__fixture.switch("a", { trusted: true });
  });
  await page.mouse.up();
  await closed();
  await toggle.focus();
  await page.keyboard.down("Enter");
  await page.evaluate(() => { window.__fixture.setVisible(false); window.__fixture.setVisible(true); });
  await page.keyboard.down("Enter"); // OS key repeat
  await page.keyboard.up("Enter");
  await closed();
  await toggle.click();
  await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent, undefined, { timeout: 2000 });
  assert.equal(await path.textContent(), "/workspace");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("project directory and labels distinguish directional controls from literal CLI escapes", async t => {
  const names = { a: "abc\u202efdp", b: "abc\\u202efdp" };
  const paths = { a: "/PRIVATE_PARENT/甲\t组/" + names.a, b: "/PRIVATE_PARENT/乙\n组/" + names.b };
  const page = await fixture(t, { scoped: true, projectPaths: paths });
  await page.setViewportSize({ width: 320, height: 680 });
  for (const id of ["a", "b"]) {
    if (id === "b") await page.evaluate(() => window.__fixture.switch("b"));
    await ready(page);
    const title = await page.locator("#workspace-label").getAttribute("title");
    assert.doesNotMatch(title, /PRIVATE_PARENT|\u202e/u);
    assert.equal(JSON.parse(title), names[id]);
    assert.equal(await page.locator("#project-context-name").textContent(), title);
    assert.equal(await page.locator("#source-workspace-name").textContent(), title);
    await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
    await page.locator('[data-data-workspace="sync"]').press("Enter");
    if (!await page.locator("#project-details").evaluate(el => el.open)) await page.locator("#project-details > summary").press("Enter");
    await page.locator("#project-directory > summary").press("Enter");
    await page.waitForFunction(() => document.querySelector("#project-directory-path").textContent, undefined, { timeout: 2000 });
    const shown = await page.locator("#project-directory-path").textContent();
    assert.doesNotMatch(shown, /[\u202e\n\t]/u);
    assert.equal(JSON.parse(shown), paths[id]);
  }
});

test('same-path project switch reads its own draft and old unowned browser bytes remain exportable', async t => {
  const page = await fixture(t, { legacy: true }); await ready(page);
  let result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-a');
  assert.match(result.legacyRaw, /foreign-draft/);
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-b');
  assert.equal(result.detached[0].drafts.interviewDraft.answer, 'draft-a');
  const owners = await page.evaluate(() => Object.values(window.__fixture.projects).map(p => p.storage['job-hunt-draft-owner-v1'].id));
  assert.notEqual(...owners);
});

test('Host proof changes isolate same-path same-session Job Hunt drafts and late reads', async t => {
  const page = await fixture(t, { scoped: true, hostContext: { sessionId: 'shared-chat' } }); await ready(page);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, 'draft-a');
  await page.evaluate(() => { window.__fixture.hold = 'workspace.readText'; });
  page.once('dialog', dialog => dialog.accept()); await page.locator('#reload-draft-storage').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__fixture.release());
  let result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-b');
  assert.equal(result.current.sessionId, 'shared-chat');
  assert.equal(result.detached[0].drafts.interviewDraft.answer, 'draft-a');
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-a');
});

test('an initial context event with an unchanged empty binding still initializes project storage', async t => {
  const page = await fixture(t, { deferInitial: true, hostContext: { cwd: null, sessionId: '' } });
  await page.waitForFunction(() => typeof window.__fixture.releaseInitial === 'function');
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  await page.evaluate(() => window.__fixture.releaseInitial());
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, 'draft-a');
});

test('failed draft read blocks editing and writes; explicit reload recovers', async t => {
  const page = await fixture(t, { failRead: true });
  await page.waitForFunction(() => document.querySelector('#draft-storage-status').textContent.includes('disk unavailable'));
  assert.equal(await page.locator('.app-shell').evaluate(el => el.inert), true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === 'storage.compareAndSet' && c.params.key === 'job-hunt-state-v1')), false);
  await page.evaluate(() => { window.__fixture.failRead = false; });
  page.once('dialog', dialog => dialog.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, 'draft-a');
});

test('late old-project reads cannot replace the new project after a same-path switch', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => { window.__fixture.hold = 'workspace.readText'; });
  page.once('dialog', dialog => dialog.accept()); await page.locator('#reload-draft-storage').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__fixture.release());
  const result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-b');
  assert.equal(result.current.sessionId, 'session-b');
});

const edit = (page, markdown) => page.evaluate(markdown => {
  const editor = document.querySelector('#resume-editor');
  editor.value = markdown; editor.dispatchEvent(new Event('input', { bubbles: true }));
}, markdown);

test('switching before draft and snapshot timers fire keeps input in its original project', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => {
    const editor = document.querySelector('#resume-editor');
    editor.value = '# Unsaved A'; editor.dispatchEvent(new Event('input', { bubbles: true }));
    window.__fixture.switch('b');
  });
  await ready(page);
  // Both former deadlines have elapsed; no old queued write may target B.
  await page.waitForTimeout(600);
  const writes = await page.evaluate(() => window.__fixture.calls.filter(c => c.id === 'b' && ['storage.compareAndSet', 'workspace.writeText'].includes(c.method)));
  assert.equal(writes.some(c => JSON.stringify(c.params).includes('Unsaved A')), false);
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  const content = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown);
  assert.equal(content, '# Unsaved A', 'the original project recovers and saves its own pending draft');
});

test('a snapshot read finishing after a project switch cannot write its old payload into the new project', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => { window.__fixture.hold = 'workspace.readText'; });
  await edit(page, '# Delayed snapshot A');
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__fixture.release());
  const result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-b');
  const b = await page.evaluate(() => window.__fixture.projects.b);
  assert.equal(b.files['job-hunt-panel.json'].resume.markdown, '# Resume b');
  assert.equal(b.storage['job-hunt-state-v1'].interviewDraft.answer, 'draft-b');
});

test('an in-flight old-project cache acknowledgement cannot mark the new project saved', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => { window.__fixture.hold = 'storage.compareAndSet'; });
  await edit(page, '# Pending acknowledgement A');
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__fixture.release());
  const result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, 'draft-b');
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.storage['job-hunt-state-v1'].resumeDraft?.markdown ?? ''), '');
});

test('explicit reread keeps the old draft in backup but does not replay it over the latest project', async t => {
  const page = await fixture(t); await ready(page);
  await edit(page, '# Discarded local draft');
  await page.evaluate(() => {
    window.__fixture.projects.a.storage['job-hunt-state-v1'] = {
      localStateVersion: 2, interviewDraft: { answer: 'latest remote answer', updatedAt: '2026-02-01T00:00:00Z' },
    };
  });
  page.once('dialog', dialog => dialog.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  const result = await backup(page);
  assert.equal(result.current.drafts.resumeDraft.markdown, '');
  assert.equal(result.current.drafts.interviewDraft.answer, 'latest remote answer');
  assert.ok(result.detached.some(draft => draft.drafts.resumeDraft.markdown === '# Discarded local draft'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
});

async function importDraft(page, value) {
  await page.locator('#draft-import-file').setInputFiles({ name: 'draft.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  await page.locator('#draft-import-dialog').waitFor({ state: 'visible' });
}

test('reviewed legacy resume import archives the current content and resets foreign identity and evidence', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-panel.json'].resume.claimEvidence = [{ claim: 'old claim', status: 'verified' }]; });
  page.once('dialog', d => d.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  await importDraft(page, { resumeDraft: { markdown: '# Imported resume', resumeVersionId: 'foreign-id', parentVersionId: 'foreign-parent' }, profile: { name: 'foreign person' } });
  assert.equal(await page.locator('#draft-import-resume-preview').inputValue(), '# Imported resume');
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  await page.locator('#draft-import-apply').click();
  await page.waitForFunction(() => !document.querySelector('#draft-import-dialog').open);
  const record = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(record.resume.markdown, '# Imported resume');
  assert.notEqual(record.resume.versionId, 'foreign-id');
  assert.equal(record.resume.parentVersionId, 'resume-a');
  assert.deepEqual(record.resume.claimEvidence, []);
  assert.equal(record.profile.name, 'a');
  const saved = await backup(page);
  assert.ok(saved.stored.records.some(r => JSON.parse(r.raw).archived && r.raw.includes('# Resume a')));
});

test('closing import or changing project before confirmation leaves documents untouched', async t => {
  const page = await fixture(t); await ready(page);
  const source = { resumeDraft: { markdown: '# Never applied' } };
  await importDraft(page, source); await page.locator('#draft-import-cancel').click();
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  await importDraft(page, source); await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  assert.equal(await page.locator('#draft-import-dialog').evaluate(el => el.open), false);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Resume b');
});

test('a competing Host cache update prevents applying an imported draft', async t => {
  const page = await fixture(t); await ready(page);
  await importDraft(page, { resumeDraft: { markdown: '# Conflicting import' } });
  await page.evaluate(() => { window.__fixture.projects.a.storage['job-hunt-state-v1'] = { localStateVersion: 2, interviewDraft: { answer: 'other window' } }; });
  await page.locator('#draft-import-apply').click();
  await page.waitForFunction(() => document.querySelector('#draft-import-error').textContent.includes('其他窗口'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
});

test('answer import requires an explicit local question and never carries its old practice session', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => {
    window.__fixture.projects.a.files['job-hunt-panel.json'].questionBank = [{ id: 'question-local', question: '请说明项目数据的完整恢复策略？', status: 'ready', type: 'technical', category: '系统可靠性', competency: '数据恢复', answerPoints: ['保存', '校验', '恢复'], recommendedAnswer: '先验证完整性，再恢复到明确的目标项目。', sourceRefs: ['user:fixture'] }];
  });
  page.once('dialog', d => d.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  await importDraft(page, { interviewDraft: { answer: 'Recovered answer', questionId: 'foreign-question', practiceSessionId: 'foreign-session' } });
  await page.locator('#draft-import-apply').click();
  await page.waitForFunction(() => document.querySelector('#draft-import-error').textContent.includes('请选择当前项目'));
  await page.locator('#draft-import-question').selectOption('question-local');
  await page.locator('#draft-import-apply').click();
  await page.waitForFunction(() => !document.querySelector('#draft-import-dialog').open);
  const answer = await page.evaluate(() => window.__fixture.projects.a.storage['job-hunt-state-v1'].interviewDraft);
  assert.equal(answer.questionId, 'question-local');
  assert.equal(answer.practiceSessionId, '');
  assert.equal(answer.answer, 'Recovered answer');
});

test('an imported resume awaiting file persistence recovers without reusing old evidence', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => {
    window.__fixture.projects.a.files['job-hunt-panel.json'].resume.claimEvidence = [{ claim: 'old verified text', status: 'verified' }];
  });
  page.once('dialog', d => d.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  await importDraft(page, { resumeDraft: { markdown: '# Resume after interrupted import' } });
  await page.evaluate(() => { window.__fixture.failWrites = true; });
  await page.locator('#draft-import-apply').click();
  await page.waitForFunction(() => document.querySelector('#draft-import-error').textContent.includes('尚未同步'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.storage['job-hunt-state-v1'].resumeDraft.textOnly), true);
  await page.evaluate(() => { window.__fixture.failWrites = false; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  const record = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume);
  assert.equal(record.markdown, '# Resume after interrupted import');
  assert.deepEqual(record.claimEvidence, []);
});

test('explicit reread preserves damaged browser bytes and reopens the valid Host project', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => {
    const owner = window.__fixture.projects.a.storage['job-hunt-draft-owner-v1'].id;
    window.__badDraftKey = 'job-hunt-critical-drafts-v2:' + owner + '.damaged';
    localStorage.setItem(window.__badDraftKey, '{bad browser bytes');
    window.__fixture.switch('b');
  }); await ready(page);
  await page.evaluate(() => window.__fixture.switch('a'));
  await page.waitForFunction(() => document.querySelector('#draft-storage-status').textContent.includes('无法读取'));
  assert.equal(await page.locator('.app-shell').evaluate(el => el.inert), true);
  page.once('dialog', d => d.accept()); await page.locator('#reload-draft-storage').click(); await ready(page);
  assert.equal(await page.evaluate(() => localStorage.getItem(window.__badDraftKey)), '{bad browser bytes');
  const saved = await backup(page);
  assert.ok(saved.stored.records.some(r => r.raw.includes('rawBackup') && r.raw.includes('bad browser bytes')));
});

test('two real pages save independent shard generations, reject a stale root and reopen the winner', { timeout: 90_000 }, async t => {
  const initial = prepareProjectSnapshotDocuments({
    schemaVersion: 2, updatedAt: '2026-01-01T00:00:00Z',
    resume: { versionId: 'large-resume', kind: 'base', title: 'Large project', markdown: '# Original', updatedAt: '2026-01-01T00:00:00Z' },
    questionBank: Array.from({ length: 150 }, (_, i) => ({
      id: `q-${i}`, question: `Explain recovery case ${i}`, notes: 'x'.repeat(3000),
      status: 'inbox', origin: 'manual', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    })),
  }, {}, { generation: 'a' });
  assert.ok(initial.shards.length > 1);
  const files = new Map(initial.shards.map(shard => [shard.path, shard.content]));
  files.set('job-hunt-panel.json', initial.rootContent);
  const writes = [];
  const read = path => {
    if (!files.has(path)) throw new Error('ENOENT');
    const content = files.get(path);
    return { content, modifiedAt: 1, revision: createHash('sha256').update(content).digest('hex') };
  };
  let holdLoser = false, releaseLoser, sawLoser, winnerSaved;
  const winnerCommitted = new Promise(resolve => { winnerSaved = resolve; });
  t.after(() => releaseLoser?.());
  const loserCaptured = new Promise(resolve => { sawLoser = resolve; });
  const workspace = label => async (method, params) => {
    if (method === 'workspace.info') return { name: 'shared-large-project', cwd: '/workspace' };
    if (method === 'workspace.list') {
          const prefix = params.path === '.' ? '' : params.path + '/';
          const children = new Map();
          for (const path of files.keys()) {
            if (!path.startsWith(prefix)) continue;
            const [name, ...rest] = path.slice(prefix.length).split('/');
            children.set(name, { name, path: prefix + name, kind: rest.length ? 'directory' : 'file' });
          }
          return { entries: [...children.values()] };
        }
    if (method === 'workspace.readText') {
      const captured = read(params.path);
      if (label === 'loser' && holdLoser && params.path === 'job-hunt-panel.json') {
        holdLoser = false;
        sawLoser();
        await new Promise(resolve => { releaseLoser = resolve; });
      }
      return captured;
    }
    if (method === 'workspace.writeText') {
      if (params.expectedModifiedAt === null && files.has(params.path)) throw new Error('already exists');
      if (params.expectedRevision && read(params.path).revision !== params.expectedRevision) throw new Error('revision conflict');
      files.set(params.path, params.content);
      writes.push({ label, ...params });
      if (label === 'winner' && params.path === 'job-hunt-panel.json') winnerSaved();
      return read(params.path);
    }
    throw new Error(`unexpected workspace method ${method}`);
  };
  const winner = await fixture(t, { workspace: workspace('winner') }); await ready(winner);
  await winner.waitForFunction(() => document.querySelector('#resume-editor').value === '# Original');
  const loser = await fixture(t, { workspace: workspace('loser') }); await ready(loser);
  await loser.waitForFunction(() => document.querySelector('#resume-editor').value === '# Original');
  holdLoser = true;
  await edit(loser, '# Losing edit');
  await Promise.race([loserCaptured, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('loser never read root')), 5_000); timer.unref(); })]);
  await edit(winner, '# Winning edit');
  // Backup reads/writes use the production 12-call/10.1s pacing; allow
  // both backup passes while keeping the actual successful root write as
  // the only event that releases the competing writer.
  await Promise.race([winnerCommitted, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('winner never committed')), 30_000); timer.unref(); })]).catch(async error => {
    console.error({ writes: writes.map(w => ({ label: w.label, path: w.path })), status: await winner.locator('#project-snapshot-state').textContent(), error: await winner.locator('#project-snapshot-error').textContent(), calls: await winner.evaluate(() => window.__fixture.calls.slice(-8).map(c => ({ method: c.method, path: c.params.path }))) });
    throw error;
  });
  const committed = read('job-hunt-panel.json').content;
  releaseLoser();
  await loser.waitForFunction(() => document.querySelector('#project-snapshot-state').textContent.includes('发现外部更新'), null, { timeout: 30_000 }).catch(async error => {
    console.error({ writes: writes.map(w => ({ label: w.label, path: w.path })), status: await loser.locator('#project-snapshot-state').textContent(), error: await loser.locator('#project-snapshot-error').textContent(), calls: await loser.evaluate(() => window.__fixture.calls.slice(-8)) });
    throw error;
  });
  assert.equal(read('job-hunt-panel.json').content, committed);
  const winningGeneration = JSON.parse(committed).artifactStorage.generation;
  assert.match(winningGeneration, /^g-[0-9a-f]{32}$/);
  const losingShards = writes.filter(write => write.label === 'loser' && write.path.startsWith('career-data/panel-shards/') && !write.path.endsWith('previous-root.json'));
  assert.ok(losingShards.length > 0);
  assert.ok(losingShards.every(write => !write.path.includes(winningGeneration) && write.expectedModifiedAt === null));
  assert.ok(writes.some(write => write.path.endsWith('/previous-root.json') && write.content === initial.rootContent));
  const original = hydrateProjectSnapshotDocuments(initial.root, new Map([...files].filter(([path]) => !path.endsWith('.txt')).map(([path, content]) => [path, JSON.parse(content)])));
  assert.equal(original.questionBank.length, 150);
  assert.equal(original.resume.markdown, '# Original');
  const reopened = await fixture(t, { workspace: workspace('reopened') }); await ready(reopened);
  assert.equal(await reopened.locator('#resume-editor').inputValue(), '# Winning edit');
  assert.equal(writes.some(write => write.label === 'reopened'), false, 'reopening a valid generation does not rewrite it');
});


test('opening a v1 root completes migration even without a user edit', async t => {
  const page = await fixture(t, { schemaVersion: 1 }); await ready(page);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].schemaVersion), 2);
  const recovered = await page.evaluate(async () => {
    const files = window.__fixture.projects.a.files;
    const path = Object.keys(files).find(path => path.startsWith('career-data/panel-backups/') && path.endsWith('/manifest.json'));
    const { readSnapshotBackup } = await import('./snapshot-backup.mjs');
    return readSnapshotBackup(path, { scope: { check() {}, call: (...args) => window.codeshellPanel.call(...args) } });
  });
  assert.equal(recovered.root.schemaVersion, 1);
  assert.equal(recovered.root.resume.markdown, '# Resume a');
  assert.equal(recovered.root.profile.name, 'a');
});


test('failed migration backup preserves v1 and explicit retry still completes migration', async t => {
  const page = await fixture(t, { schemaVersion: 1, failSnapshotBackup: true }); await ready(page);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].schemaVersion), 1);
  assert.match(await page.locator('#project-snapshot-error').textContent(), /backup unavailable/);
  await page.evaluate(() => { window.__fixture.failSnapshotBackup = false; document.querySelector('#save-project-snapshot').click(); });
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].schemaVersion === 2);
  assert.ok(await page.evaluate(() => Object.keys(window.__fixture.projects.a.files).some(path => path.endsWith('/manifest.json'))));
});

async function seedRecoveryBackup(page) {
  return page.evaluate(async () => {
    const { createSnapshotBackup } = await import('/snapshot-backup.mjs');
    const scope = { check() {}, call: (...args) => window.codeshellPanel.call(...args) };
    const result = await createSnapshotBackup({ content: JSON.stringify({ schemaVersion: 2,
      jobs: [{ id: 'restored-job', company: 'Example' }], resume: { versionId: 'backup-resume', markdown: '# Restored backup', updatedAt: '2020-01-01T00:00:00Z' } }) }, { scope });
    return result.path;
  });
}
async function chooseRecovery(page, path) {
  await page.locator('#snapshot-recovery-open').click();
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-source').disabled);
  await page.locator('#snapshot-recovery-source').selectOption(path);
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-review').disabled);
  assert.equal(await page.locator('#snapshot-recovery-apply').isEnabled(), true, await page.locator('#snapshot-recovery-status').textContent());
}
async function finishRecovery(page) {
  await page.locator('#snapshot-recovery-apply').click();
  await page.waitForFunction(() => document.querySelector('#snapshot-recovery-status').textContent.startsWith('项目快照已恢复。'));
  await ready(page);
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-close').disabled);
}

test('actual restore UI previews, preserves current data, rejects stale drafts and accepts new edits after reopening', { timeout: 90000 }, async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await page.evaluate(() => {
    const host = window.__fixture.projects.a;
    host.storage['job-hunt-state-v1'].resumeDraft = { markdown: '# Stale future draft', updatedAt: '2099-01-01T00:00:00Z' };
    const owner = host.storage['job-hunt-draft-owner-v1'].id;
    localStorage.setItem('job-hunt-critical-drafts-v2:' + owner + '.foreign-writer', JSON.stringify({
      version: 2, owner, savedAt: 9999999999999, drafts: { resumeDraft: { markdown: '# Stale browser future', updatedAt: '2099-01-01T00:00:00Z' } },
    }));
  });
  await chooseRecovery(page, path);
  assert.match(await page.locator('#snapshot-recovery-preview').textContent(), /Restored backup/);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  if (process.env.JOB_HUNT_RECOVERY_SCREENSHOT) await page.screenshot({ path: process.env.JOB_HUNT_RECOVERY_SCREENSHOT, fullPage: true });
  await finishRecovery(page);
  await page.locator('#snapshot-recovery-close').click();
  const restored = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(restored.resume.markdown, '# Restored backup');
  assert.match(restored.snapshotRestoreId, /^g-[a-f0-9]{32}$/);
  assert.equal((await backup(page)).current.drafts.resumeDraft.markdown, '');
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Resume b');
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  assert.equal(await page.locator('#resume-editor').inputValue(), '# Restored backup');
  await edit(page, '# New post-restore edit');
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown === '# New post-restore edit');
  await page.waitForFunction(() => window.__fixture.projects.a.storage['job-hunt-state-v1'].snapshotRestoreId === window.__fixture.projects.a.files['job-hunt-panel.json'].snapshotRestoreId);
  const originals = await page.evaluate(() => Object.values(window.__fixture.projects.a.files).filter(v => v?.reason === 'retired-drafts'));
  assert.equal(originals.length, 1, 'the old Host cache is archived before replacement');
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  assert.equal(await page.locator('#resume-editor').inputValue(), '# New post-restore edit');
});

test('recovery UI preserves a corrupt primary file verbatim and exports the archived drafts', { timeout: 90000 }, async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-panel.json'] = '{broken original 中🙂\n'; });
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#reload-draft-storage').click(); await ready(page);
  assert.match(await page.locator('#project-snapshot-error').textContent(), /无法读取/);
  await chooseRecovery(page, path);
  assert.match(await page.locator('#snapshot-recovery-status').textContent(), /主文件损坏/);
  await finishRecovery(page);
  const preservedPath = await page.evaluate(() => Object.entries(window.__fixture.projects.a.files).find(([path, value]) => path.endsWith('manifest.json') && value.reason === 'before-restore')[0]);
  await page.locator('#snapshot-recovery-refresh').click();
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-source').disabled);
  await page.locator('#snapshot-recovery-source').selectOption(preservedPath);
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-download').disabled);
  assert.equal(await page.locator('#snapshot-recovery-apply').isEnabled(), false);
  const downloaded = page.waitForEvent('download'); await page.locator('#snapshot-recovery-download').click();
  assert.equal(await readFile(await (await downloaded).path(), 'utf8'), '{broken original 中🙂\n');
  const drafts = page.waitForEvent('download'); await page.locator('#snapshot-recovery-drafts').click();
  const saved = JSON.parse(await readFile(await (await drafts).path(), 'utf8'));
  assert.equal(saved.format, 'codeshell.job-hunt.draft-backup');
  assert.equal(saved.current.drafts.interviewDraft.answer, 'draft-a');
});

test('recovery preview cannot authorize a changed project or survive a project switch', async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await chooseRecovery(page, path);
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown = '# Other writer'; });
  await page.locator('#snapshot-recovery-apply').click();
  await page.waitForFunction(() => document.querySelector('#snapshot-recovery-status').textContent.includes('项目已变化'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Other writer');
  await page.locator('#snapshot-recovery-close').click();
  await chooseRecovery(page, path);
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  assert.equal(await page.locator('#snapshot-recovery-apply').isEnabled(), false);
  assert.match(await page.locator('#snapshot-recovery-status').textContent(), /项目已切换/);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Resume b');
});

test('failed preservation blocks UI restore; retry can verify a lost successful root acknowledgement', { timeout: 90000 }, async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await chooseRecovery(page, path);
  await page.evaluate(() => { window.__fixture.failSnapshotBackup = true; });
  await page.locator('#snapshot-recovery-apply').click();
  await page.waitForFunction(() => document.querySelector('#snapshot-recovery-status').textContent.includes('backup unavailable'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  await page.evaluate(() => { window.__fixture.failSnapshotBackup = false; window.__fixture.loseRootAck = true; });
  await page.locator('#snapshot-recovery-review').click();
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-apply').disabled);
  await finishRecovery(page);
  const rootWrites = await page.evaluate(() => window.__fixture.calls.filter(c => c.method === 'workspace.writeText' && c.params.path === 'job-hunt-panel.json'));
  assert.equal(rootWrites.length, 1);
});

test('downloaded portable backup can be reviewed and restored through the file picker', { timeout: 90000 }, async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await chooseRecovery(page, path);
  const downloaded = page.waitForEvent('download'); await page.locator('#snapshot-recovery-download').click();
  const source = await readFile(await (await downloaded).path());
  await page.locator('#snapshot-recovery-close').click();
  await page.locator('#snapshot-recovery-open').click();
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-file').disabled);
  await page.locator('#snapshot-recovery-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: source });
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-apply').disabled);
  await finishRecovery(page);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Restored backup');
});

test('late old-project restore cannot clear a new preview or write the new project', { timeout: 90000 }, async t => {
  const page = await fixture(t); await ready(page);
  const path = await seedRecoveryBackup(page);
  await chooseRecovery(page, path);
  await page.evaluate(() => { window.__fixture.hold = 'workspace.writeText'; });
  await page.locator('#snapshot-recovery-apply').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch('b'); });
  await ready(page);
  const pathB = await seedRecoveryBackup(page);
  await page.locator('#snapshot-recovery-refresh').click();
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-source').disabled);
  await page.locator('#snapshot-recovery-source').selectOption(pathB);
  await page.waitForFunction(() => !document.querySelector('#snapshot-recovery-apply').disabled);
  await page.evaluate(() => window.__fixture.release());
  await page.waitForTimeout(100);
  await finishRecovery(page);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Restored backup');
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  const writes = await page.evaluate(() => window.__fixture.calls.filter(c => c.method === 'workspace.writeText' && c.params.path === 'job-hunt-panel.json'));
  assert.deepEqual(writes.map(w => w.id), ['b']);
});


test('sandboxed browser storage denial still opens Host-backed drafts, keeps same-page pending input and exports it', async t => {
  const page = await fixture(t, { storageDenied: true });
  await page.waitForFunction(() => !document.querySelector('#draft-storage-status').textContent.startsWith('正在'));
  assert.equal(await page.locator('.app-shell').evaluate(el => el.inert), false, await page.locator('#draft-storage-status').textContent());
  assert.match(await page.locator('#draft-storage-status').textContent(), /当前页面|页面临时/);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, 'draft-a');
  await page.evaluate(() => {
    const editor = document.querySelector('#resume-editor');
    editor.value = '# Pending sandbox A'; editor.dispatchEvent(new Event('input', { bubbles: true }));
    window.__fixture.switch('b');
  });
  await ready(page);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, 'draft-b');
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown === '# Pending sandbox A');
  const saved = await backup(page);
  assert.equal(saved.browserPersistence, false);
  assert.ok(saved.stored.records.some(record => record.raw.includes('Pending sandbox A')));
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Resume b');
});

test('sandbox draft status waits for the latest Host acknowledgement', async t => {
  const page = await fixture(t, { storageDenied: true }); await ready(page);
  await page.evaluate(() => { window.__fixture.hold = 'storage.compareAndSet'; });
  await edit(page, '# First pending');
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__fixture.firstRelease = window.__fixture.release; window.__fixture.release = null; });
  await edit(page, '# Latest pending');
  await page.waitForTimeout(30);
  await page.evaluate(() => window.__fixture.firstRelease());
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  assert.match(await page.locator('#draft-storage-status').textContent(), /正在保存/);
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  await page.waitForFunction(() => document.querySelector('#draft-storage-status').textContent.includes('草稿已保存到项目'));
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.storage['job-hunt-state-v1'].resumeDraft.markdown), '# Latest pending');
});


test('cloud interview audio persists one task, restores results after project switching, and never overwrites a changed answer', async t => {
  const page = await fixture(t, { audioTasks: true, losePdfStart: true }); await ready(page);
  const practice = async () => {
    await page.locator('.side-nav [data-view-target="interviews"]').click();
    await page.locator('#quick-practice-interview-question').click();
    await page.locator('#panel-interview-stage').waitFor({ state: 'visible' });
  };
  await practice();
  assert.equal(await page.locator('#panel-interview-mic').isVisible(), false);
  const audio = page.locator('.interview-cloud-audio');
  await audio.getByRole('button', { name: '打开项目录音器', exact: true }).click();
  await audio.getByRole('button', { name: '刷新录音、连接与任务', exact: true }).click();
  await page.locator('#interview-audio-connection').selectOption('audio-a');
  await page.locator('#interview-audio-resource').selectOption('asset-' + 'a'.repeat(64));
  await page.locator('#panel-interview-answer').fill('我的原始回答');
  await audio.getByRole('button', { name: '确认发送录音并转写', exact: true }).click();
  await page.waitForFunction(() => Object.keys(window.__fixture.projects.a.tasks).length === 1);
  await page.waitForFunction(() => !document.querySelector('#interview-audio-resource').disabled);
  await audio.getByRole('button', { name: '确认发送录音并转写', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#interview-audio-resource').disabled);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === 'tasks.start').length), 1);
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  await practice();
  assert.equal(await page.locator('[data-audio-task-id]').count(), 0);
  await page.evaluate(() => {
    const job = Object.values(window.__fixture.projects.a.tasks)[0]; job.status = 'succeeded'; job.sequence = 2;
    job.result = { result: { text: '这是云端转写结果', assetId: job.input.request.assetId,
      source: job.input.request.source, connection: job.input.request.connection } };
    window.__fixture.switch('a');
  }); await ready(page); await practice();
  await audio.getByRole('button', { name: '刷新录音、连接与任务', exact: true }).click();
  await page.locator('#panel-interview-answer').fill('新的手动回答');
  await audio.getByRole('button', { name: '加入当前回答', exact: true }).click();
  await audio.getByRole('status').filter({ hasText: '题目或回答已经变化' }).waitFor();
  assert.equal(await page.locator('#panel-interview-answer').inputValue(), '新的手动回答');
  await page.locator('#panel-interview-answer').fill('我的原始回答');
  await audio.getByRole('button', { name: '加入当前回答', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#panel-interview-answer').value === '我的原始回答\n这是云端转写结果');
  await audio.getByRole('button', { name: '加入当前回答', exact: true }).click();
  await audio.getByRole('status').filter({ hasText: '题目或回答已经变化' }).waitFor();
  assert.equal(await page.locator('#panel-interview-answer').inputValue(), '我的原始回答\n这是云端转写结果');
  await audio.getByRole('button', { name: '打开原录音', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === 'resources.open').length), 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => ['audio.transcribe', 'audio.requestMicrophoneAccess'].includes(c.method))), false);
  if (process.env.JOB_HUNT_AUDIO_EVIDENCE) await page.screenshot({ path: process.env.JOB_HUNT_AUDIO_EVIDENCE, fullPage: true });
});

test('cloud interview cancellation keeps the recording and only explicit confirmation creates another request', async t => {
  const page = await fixture(t, { audioTasks: true }); await ready(page);
  await page.locator('.side-nav [data-view-target="interviews"]').click();
  await page.locator('#quick-practice-interview-question').click();
  const audio = page.locator('.interview-cloud-audio');
  await audio.getByRole('button', { name: '打开项目录音器', exact: true }).click();
  await audio.getByRole('button', { name: '刷新录音、连接与任务', exact: true }).click();
  await page.locator('#interview-audio-connection').selectOption('audio-a');
  await page.locator('#interview-audio-resource').selectOption('asset-' + 'a'.repeat(64));
  await audio.getByRole('button', { name: '确认发送录音并转写', exact: true }).click();
  await audio.getByRole('button', { name: '取消转写', exact: true }).click();
  await page.waitForFunction(() => Object.values(window.__fixture.projects.a.tasks)[0]?.status === 'cancelled');
  await audio.getByRole('button', { name: '选择原录音重新转写', exact: true }).click();
  assert.equal(await page.evaluate(() => Object.keys(window.__fixture.projects.a.tasks).length), 1);
  assert.equal(await page.evaluate(() => Object.keys(window.__fixture.projects.a.resources).length), 1);
  await audio.getByRole('button', { name: '确认再次发送转写', exact: true }).click();
  await page.waitForFunction(() => Object.keys(window.__fixture.projects.a.tasks).length === 2);
  const tasks = await page.evaluate(() => Object.values(window.__fixture.projects.a.tasks));
  assert.notEqual(tasks[0].requestKey, tasks[1].requestKey);
  assert.equal(tasks[0].input.request.assetId, tasks[1].input.request.assetId);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === 'tasks.retry')), false);
});


test("narrow JD intake keeps errors, long filenames and retry controls inside the dialog", async t => {
  const page = await fixture(t, { scoped: true, missingSnapshots: ["a"] });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator("#compact-add-job").click();
  const submit = page.locator("#submit-jd-intake");
  const text = page.locator("#jd-intake-text");
  const files = page.locator("#jd-file-input");
  const expectVisibleError = async (pattern) => {
    const alert = page.locator('#job-form [role="alert"]');
    await alert.waitFor({ timeout: 1200 });
    assert.match(await alert.innerText(), pattern);
    assert.ok(await alert.evaluate(node => {
      const rect = node.getBoundingClientRect();
      const form = node.closest("form").getBoundingClientRect();
      return rect.top >= form.top && rect.bottom <= form.bottom &&
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node;
    }), "the error must be visible above the modal backdrop, inside the scrolled form");
    assert.ok(await submit.evaluate(button =>
      button.getBoundingClientRect().bottom <= button.form.getBoundingClientRect().bottom));
  };
  await submit.press("Enter");
  await expectVisibleError(/请粘贴 JD 文字/);
  assert.ok(await text.evaluate(input => document.activeElement === input));
  await text.fill("示例岗位信息");
  assert.equal(await page.locator('#job-form [role="alert"]').isVisible(), false);
  const upload = name => ({ name, mimeType: "text/plain", buffer: Buffer.from("fixture") });
  await files.setInputFiles(Array.from({ length: 7 }, (_, i) => upload("jd-" + i + ".txt")));
  await expectVisibleError(/最多添加 6 个文件/);
  await files.setInputFiles(upload("example-".repeat(14) + ".txt"));
  assert.equal(await page.locator('#job-form [role="alert"]').isVisible(), false);
  for (const width of [320, 360, 420]) {
    await page.setViewportSize({ width, height: 640 });
    assert.ok(await page.locator("#job-form").evaluate(form => {
      const remove = form.querySelector("[data-remove-jd-file-index]").getBoundingClientRect();
      return form.scrollWidth <= form.clientWidth && remove.right <= form.getBoundingClientRect().right;
    }), "the file remove button must fit at " + width);
  }
  await page.evaluate(() => { window.__fixture.failWrites = true; });
  await submit.click();
  await expectVisibleError(/保存未完成.*输入已保留/);
  assert.equal(await text.inputValue(), "示例岗位信息");
  assert.equal(await page.locator(".jd-file-chip").count(), 1);
  assert.ok(await submit.isEnabled());
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#toast.error").isVisible(), false);
  await page.locator("#compact-add-job").click();
  assert.equal(await page.locator('#job-form [role="alert"]').isVisible(), false);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "agent.submitPrompt")), false);
});

test("a project switch closes JD intake and prevents a pending file read from writing in the new project", async t => {
  const page = await fixture(t, { scoped: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator("#compact-add-job").click();
  await page.locator("#jd-file-input").setInputFiles({ name: "first-project.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (blob) {
      window.__fixture.finishRead = () => new Promise(resolve => {
        this.addEventListener("loadend", resolve);
        read.call(this, blob);
      });
    };
    window.__fixture.failWrites = true;
  });
  await page.locator("#submit-jd-intake").click();
  await page.waitForFunction(() => !!window.__fixture.finishRead, null, { timeout: 1500 });
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => window.__fixture.finishRead());
  assert.deepEqual(await page.evaluate(() => window.__fixture.calls
    .filter(c => c.method === "workspace.writeText" || c.method === "agent.submitPrompt").map(c => c.id)), []);
  assert.equal(await page.locator("#job-dialog").isVisible(), false);
  assert.equal(await page.locator(".jd-file-chip").count(), 0);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator("#compact-add-job").click();
  assert.ok(await page.locator("#submit-jd-intake").isEnabled());
  assert.equal(await page.locator('#job-form [role="alert"]').isVisible(), false);
});

test("a late JD save acknowledgement leaves no error in the next project", async t => {
  const page = await fixture(t, { scoped: true });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator("#compact-add-job").click();
  await page.locator("#jd-file-input").setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  await page.evaluate(() => { window.__fixture.holdRootAck = true; });
  await page.locator("#submit-jd-intake").click();
  await page.waitForFunction(() => !!window.__fixture.releaseRootAck, null, { timeout: 2500 });
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(async () => {
    window.__fixture.releaseRootAck();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.equal(await page.locator("#toast.error").isVisible(), false);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jdIntakeItems[0].originalName), "example.txt");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    c.method === "agent.submitPrompt" || (c.id === "b" && c.method === "workspace.writeText"))), false);
});

test('Web channels use method discovery and provide a usable JD import route', async t => {
  const page = await fixture(t, { hostContext: { apiVersion: 99, capabilities: { bridge: { structuredErrors: true } } }, extraMethods: ['external.open'] }); await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator('#view-dashboard [data-view-target="channels"]').click();
  assert.equal(await page.locator('[data-login-provider-id]').count(), 0);
  assert.equal(await page.locator('[data-restore-provider-login-id]').count(), 0);
  await page.locator('[data-open-provider-url]').first().click();
  await page.waitForFunction(() => window.__fixture.calls.some(call => call.method === 'external.open'));
  await page.locator('[data-paste-provider-jd]').first().click();
  assert.equal(await page.locator('#jd-intake-text').isVisible(), true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(call => call.method.startsWith('credentials.cookies.'))), false);
});

test('a partial automation host can list tasks without sending unsupported controls', async t => {
  const page = await fixture(t, { hostContext: { apiVersion: 0 }, extraMethods: ['automations.list'], automations: [{ id: 'existing', prompt: 'job-hunt-hq:scheduled-discovery:v1', enabled: true }] }); await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator('#view-dashboard [data-view-target="channels"]').click();
  await page.waitForFunction(() => window.__fixture.calls.some(call => call.method === 'automations.list'));
  await page.locator('#discovery-automation-actions').waitFor();
  assert.equal(await page.locator('#toggle-discovery-automation').isDisabled(), true);
  assert.equal(await page.locator('#run-discovery-automation').isDisabled(), true);
  assert.equal(await page.locator('#delete-discovery-automation').isDisabled(), true);
  assert.match(await page.locator('#discovery-automation-status').textContent(), /不能修改/);
  await page.locator('#manual-discovery-fallback').click();
  assert.equal(await page.locator('#agent-dialog').evaluate(dialog => dialog.open), true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(call => /^automations\.(create|update|pause|resume|delete|runNow)$/.test(call.method))), false);
});

const discoveryMethods = ['list', 'create', 'createUnique', 'update', 'updateIfRevision', 'delete', 'deleteIfRevision', 'pause', 'resume', 'runNow'].map(action => 'automations.' + action);
async function openDiscovery(page) {
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator('#view-dashboard [data-view-target="channels"]').click();
  await page.waitForFunction(() => !document.querySelector('#discovery-automation-status').textContent.includes('正在读取'));
}

test('failed discovery reads block creation until an explicit read confirms the task list', async t => {
  const host = createDiscoveryAutomationHost(); host.failRead = true;
  const page = await fixture(t, { readyDiscovery: true, extraMethods: discoveryMethods, automationHost: host.call });
  await openDiscovery(page);
  assert.match(await page.locator('#discovery-automation-status').textContent(), /需要重新读取/);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /scheduler unavailable/);
  assert.equal(await page.locator('#save-discovery-automation').isDisabled(), true);
  host.failRead = false;
  await page.locator('#reload-discovery-automation').click();
  await page.waitForFunction(() => !document.querySelector('#save-discovery-automation').disabled);
  assert.equal(host.calls.some(call => call.method !== 'automations.list'), false);
  await page.locator('#save-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#save-discovery-automation').textContent.includes('更新'));
  assert.equal(host.tasks.a.length, 1);
  assert.deepEqual(host.calls.filter(call => call.method !== 'automations.list').map(call => call.method), ['automations.createUnique']);
});

test('an interrupted schedule remains readable and deletable before project initialization', async t => {
  const host = createDiscoveryAutomationHost({ a: [{ id: 'interrupted', name: 'scheduled JD', schedule: '0 9 * * *', prompt: 'job-hunt-hq:scheduled-discovery:v1', timezone: 'UTC', enabled: false, disabledReason: 'Previous execution was interrupted; inspect its results before resuming' }] });
  const page = await fixture(t, { extraMethods: discoveryMethods, automationHost: host.call });
  await openDiscovery(page);
  assert.match(await page.locator('#discovery-automation-status').textContent(), /已暂停/);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /Previous execution was interrupted/);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /career-data\/discovery\/runs\//);
  assert.equal(await page.locator('#save-discovery-automation').isDisabled(), true);
  assert.equal(await page.locator('#reload-discovery-automation').isDisabled(), false);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#delete-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#discovery-automation-actions').hidden);
  assert.equal(host.tasks.a.length, 0);
  assert.equal(host.calls.some(call => ['automations.resume', 'automations.runNow'].includes(call.method)), false);
});

test('two discovery pages use one stable creation key and keep a peer edit through conflict and reload', async t => {
  const host = createDiscoveryAutomationHost();
  const options = { readyDiscovery: true, extraMethods: discoveryMethods, automationHost: host.call };
  const first = await fixture(t, options), second = await fixture(t, options);
  await openDiscovery(first); await openDiscovery(second);
  for (const page of [first, second]) await page.evaluate(() => { window.__fixture.hold = 'automations.createUnique'; });
  await first.locator('#save-discovery-automation').click();
  await first.waitForFunction(() => Boolean(window.__fixture.release));
  await second.locator('#save-discovery-automation').click();
  await second.waitForFunction(() => Boolean(window.__fixture.release));
  for (const page of [first, second]) await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  for (const page of [first, second]) await page.waitForFunction(() => !document.querySelector('#save-discovery-automation').disabled && document.querySelector('#save-discovery-automation').textContent.includes('更新'));
  assert.equal(host.tasks.a.length, 1);
  const creates = host.calls.filter(call => call.method === 'automations.createUnique');
  assert.equal(creates.length, 2);
  assert.equal(creates[0].params.key, creates[1].params.key);
  await first.locator('#discovery-automation-time').fill('10:15');
  await first.locator('#save-discovery-automation').click();
  await first.waitForFunction(() => !document.querySelector('#save-discovery-automation').disabled);
  await second.locator('#discovery-automation-time').fill('11:30');
  await second.locator('#save-discovery-automation').click();
  await second.waitForFunction(() => document.querySelector('#discovery-automation-status').textContent.includes('需要重新读取'));
  assert.equal(host.tasks.a[0].schedule, '15 10 * * *');
  assert.equal(await second.locator('#delete-discovery-automation').isDisabled(), true);
  await second.locator('#reload-discovery-automation').click();
  await second.waitForFunction(() => !document.querySelector('#save-discovery-automation').disabled);
  assert.equal(await second.locator('#discovery-automation-time').inputValue(), '10:15');
  second.once('dialog', dialog => dialog.accept());
  await second.locator('#delete-discovery-automation').click();
  await second.waitForFunction(() => document.querySelector('#discovery-automation-actions').hidden);
  assert.equal(host.tasks.a.length, 0);
  assert.equal(host.calls.some(call => ['automations.create', 'automations.update', 'automations.delete'].includes(call.method)), false);
});

test('lost discovery create and manual-run replies recover by reading without replaying either action', async t => {
  const host = createDiscoveryAutomationHost(); host.loseResponse = 'automations.createUnique';
  const page = await fixture(t, { readyDiscovery: true, extraMethods: discoveryMethods, automationHost: host.call });
  await openDiscovery(page);
  await page.locator('#save-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#discovery-automation-status').textContent.includes('需要重新读取'));
  assert.equal(host.tasks.a.length, 1);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /不会自动重发/);
  await page.locator('#reload-discovery-automation').click();
  await page.waitForFunction(() => !document.querySelector('#run-discovery-automation').disabled);
  host.loseResponse = 'automations.runNow';
  await page.locator('#run-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#discovery-automation-status').textContent.includes('需要重新读取'));
  assert.equal(host.tasks.a[0].runCount, 1);
  assert.equal(await page.locator('#run-discovery-automation').isDisabled(), true);
  await page.locator('#reload-discovery-automation').click();
  await page.waitForFunction(() => !document.querySelector('#run-discovery-automation').disabled);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /已运行 1 次/);
  assert.equal(host.calls.filter(call => call.method === 'automations.createUnique').length, 1);
  assert.equal(host.calls.filter(call => call.method === 'automations.runNow').length, 1);
});

test('legacy discovery controls clearly degrade and refuse changes from a stale page', async t => {
  const host = createDiscoveryAutomationHost();
  const page = await fixture(t, { readyDiscovery: true, extraMethods: discoveryMethods.filter(method => !/Unique|IfRevision/u.test(method)), automationHost: host.call });
  await openDiscovery(page);
  assert.match(await page.locator('#discovery-automation-detail').textContent(), /不能保证并发保护/);
  await page.locator('#save-discovery-automation').click();
  await page.waitForFunction(() => !document.querySelector('#toggle-discovery-automation').disabled);
  await page.locator('#toggle-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#toggle-discovery-automation').textContent === '继续');
  assert.equal(host.tasks.a[0].enabled, false);
  host.tasks.a[0].schedule = '30 12 * * *';
  await page.locator('#toggle-discovery-automation').click();
  await page.waitForFunction(() => document.querySelector('#discovery-automation-status').textContent.includes('需要重新读取'));
  assert.equal(host.tasks.a[0].enabled, false);
  assert.equal(host.calls.some(call => call.method === 'automations.resume'), false);
  await page.locator('#reload-discovery-automation').click();
  await page.waitForFunction(() => !document.querySelector('#toggle-discovery-automation').disabled);
  assert.equal(await page.locator('#discovery-automation-time').inputValue(), '12:30');
});

test('a discovery write finishing after a same-path Session switch cannot set the new project task', async t => {
  const host = createDiscoveryAutomationHost();
  const page = await fixture(t, { readyDiscovery: true, extraMethods: discoveryMethods, automationHost: host.call });
  await openDiscovery(page);
  await page.evaluate(() => { window.__fixture.hold = 'automations.createUnique'; });
  await page.locator('#save-discovery-automation').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__oldCreateRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); });
  await openDiscovery(page);
  await page.evaluate(() => window.__oldCreateRelease());
  await page.waitForFunction(() => !document.querySelector('#save-discovery-automation').disabled);
  assert.equal(await page.locator('#discovery-automation-actions').isVisible(), false);
  assert.equal(host.tasks.a.length, 1);
  assert.equal(host.tasks.b.length, 0);
  assert.equal(host.calls.some(call => call.project === 'b' && call.method !== 'automations.list'), false);
});

test('Web delivery files download exact Markdown bytes and browse their project directory', async t => {
  const page = await fixture(t); await ready(page);
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-resume-base-test.md'] = '# Exact saved resume\n姓名与经历'; });
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-workspace="files"]').click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载 Markdown', exact: true }).click();
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'job-hunt-resume-base-test.md');
  assert.equal(await readFile(await download.path(), 'utf8'), '# Exact saved resume\n姓名与经历');
  await page.getByRole('button', { name: '浏览项目目录' }).click();
  await page.getByRole('dialog').filter({ hasText: '项目投递文件' }).waitFor();
  assert.match(await page.getByRole('dialog').filter({ hasText: '项目投递文件' }).textContent(), /job-hunt-resume-base-test.md/);
  await page.evaluate(() => window.__fixture.switch('b')); await ready(page);
  assert.equal(await page.getByRole('dialog').filter({ hasText: '项目投递文件' }).count(), 0);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(call => ['workspace.openPath', 'workspace.revealPath'].includes(call.method))), false);
});


test('desktop file methods advertised by a low-version Host remain usable', async t => {
  const page = await fixture(t, { hostContext: { apiVersion: 0 }, extraMethods: ['workspace.openPath', 'workspace.revealPath'] }); await ready(page);
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-resume-base-native.md'] = '# Desktop resume'; });
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-workspace="files"]').click();
  await page.getByRole('button', { name: '打开文件', exact: true }).click();
  await page.getByRole('button', { name: '打开所在文件夹', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.__fixture.calls.filter(call => ['workspace.openPath', 'workspace.revealPath'].includes(call.method)).map(call => [call.id, call.method, call.params.path])), [
    ['a', 'workspace.openPath', 'job-hunt-resume-base-native.md'],
    ['a', 'workspace.revealPath', 'job-hunt-resume-base-native.md'],
  ]);
});

test('late automation lists cannot show another same-path project task', async t => {
  const page = await fixture(t, { extraMethods: ['automations.list'], projectAutomations: { a: [{ id: 'old', prompt: 'job-hunt-hq:scheduled-discovery:v1', enabled: true }], b: [] } }); await ready(page);
  await page.evaluate(() => { window.__fixture.hold = 'automations.list'; });
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator('#view-dashboard [data-view-target="channels"]').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__oldListRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__oldListRelease());
  await page.waitForFunction(() => !document.querySelector('#discovery-automation-status').textContent.includes('正在读取'));
  assert.equal(await page.locator('#discovery-automation-actions').isVisible(), false);
});

test('a Markdown read completing after project switch never downloads old private bytes', async t => {
  const page = await fixture(t); await ready(page);
  const downloads = []; page.on('download', item => downloads.push(item));
  await page.evaluate(() => { window.__fixture.projects.a.files['job-hunt-resume-base-private.md'] = '# Private old project'; });
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-workspace="files"]').click();
  await page.getByRole('button', { name: '下载 Markdown', exact: true }).waitFor();
  await page.evaluate(() => { window.__fixture.hold = 'workspace.readText'; });
  await page.getByRole('button', { name: '下载 Markdown', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__oldReadRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__oldReadRelease());
  await page.waitForTimeout(50);
  assert.equal(downloads.length, 0);
  assert.equal(await page.locator('[data-open-resume-file-path="job-hunt-resume-base-private.md"]').count(), 0);
});

test('partial project snapshots never inherit demo identity, evidence or interview questions', async t => {
  const page = await fixture(t, { projectSnapshots: { a: { schemaVersion: 2, updatedAt: '2026-01-01T00:00:00Z', profile: { name: 'Actual Candidate' }, jobs: [], versions: [] } } });
  await ready(page);
  const result = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'candidate' }));
  assert.equal(result.profile.name, 'Actual Candidate');
  assert.equal(result.profile.contact, '');
  assert.deepEqual(result.repositories, []);
  assert.deepEqual(result.workHistory, []);
  const saved = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(saved.profile.contact, undefined);
  const summary = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'summary' }));
  assert.equal(summary.counts.interviewQuestions, 0);
  assert.equal(summary.counts.careerEpisodes, 0);
});

test('focus reads the first root created externally without reopening the panel', async t => {
  const page = await fixture(t, { missingSnapshots: ['a'], scoped: true }); await ready(page);
  assert.equal(await page.evaluate(() => 'job-hunt-panel.json' in window.__fixture.projects.a.files), false);
  await page.evaluate(() => {
    window.__fixture.projects.a.files['job-hunt-panel.json'] = {
      schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: 'CLI Candidate' }, jobs: [], resume: {}, versions: [],
      sourceMaterials: [{ id: 'career-source-external', provider: 'user', title: 'CLI新增来源', excerpt: '聊天整理的真实来源。', status: 'draft' }],
      careerEpisodes: [{ id: 'career-episode-external', title: 'CLI新增选择', decision: '先保存再确认成功', sourceIds: ['career-source-external'], status: 'draft' }],
      careerQa: [{ id: 'career-qa-external', question: '为什么这样选择？', answer: '失败时需要保留原始输入。', episodeId: 'career-episode-external', sourceIds: ['career-source-external'], status: 'draft' }],
      careerLibraryVersions: [],
    };
    window.dispatchEvent(new Event('focus'));
  });
  await page.locator('.career-card').filter({ hasText: 'CLI新增来源' }).waitFor();
  assert.equal(await page.locator('#profile-name').inputValue(), 'CLI Candidate');
  const summary = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'summary' }));
  assert.equal(summary.counts.sourceMaterials, 1); assert.equal(summary.counts.careerEpisodes, 1); assert.equal(summary.counts.careerQa, 1);
  assert.match(await page.locator('#project-snapshot-state').textContent(), /已同步/);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path === 'job-hunt-panel.json').length), 0);
  await page.locator('[data-career-kind="qa"]').click();
  await page.locator('.career-card').filter({ hasText: '为什么这样选择' }).click();
  assert.equal(await page.locator('[data-career-field="answer"]').inputValue(), '失败时需要保留原始输入。');
});

test('external root changes preserve the dirty career editor and block later root writes', async t => {
  const page = await fixture(t, { scoped: true }); await ready(page);
  await page.locator('#career-add').click();
  await page.locator('[data-career-field="title"]').fill('本地尚未保存的选择');
  await page.locator('[data-career-field="excerpt"]').fill('这段正在编辑的输入必须保留。');
  await page.evaluate(() => {
    const current = window.__fixture.projects.a.files['job-hunt-panel.json'];
    window.__fixture.projects.a.files['job-hunt-panel.json'] = { ...current, profile: { name: 'External winner' },
      sourceMaterials: [{ id: 'career-source-winner', provider: 'user', title: '外部已保存来源', excerpt: '由其他进程保存的事实。', status: 'draft' }] };
    window.__externalRootText = JSON.stringify(window.__fixture.projects.a.files['job-hunt-panel.json']);
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => document.querySelector('#project-snapshot-state').textContent.includes('发现外部更新'));
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), '本地尚未保存的选择');
  assert.equal(await page.locator('[data-career-field="excerpt"]').inputValue(), '这段正在编辑的输入必须保留。');
  await page.locator('[data-career-action="save"]').click();
  await page.locator('#career-message').filter({ hasText: '当前输入仍保留' }).waitFor();
  // Let the ordinary snapshot/debounce deadlines elapse, then focus once more.
  // A conflict is a durable stop condition, not just one failed save attempt.
  await page.waitForTimeout(600);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), '本地尚未保存的选择');
  assert.equal(await page.locator('[data-career-field="excerpt"]').inputValue(), '这段正在编辑的输入必须保留。');
  assert.equal(await page.evaluate(() => JSON.stringify(window.__fixture.projects.a.files['job-hunt-panel.json']) === window.__externalRootText), true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path === 'job-hunt-panel.json').length), 0);
});

test('a lost native spawn response stops UI root retries until project state is reread', async t => {
  const page = await fixture(t, { extraMethods: ['filesystem.getKnownDirectory', 'process.find', 'process.resolveEntry',
    'process.spawn', 'process.write', 'process.end', 'process.get'] }); await ready(page);
  const original = await page.evaluate(() => JSON.stringify(window.__fixture.projects.a.files['job-hunt-panel.json']));
  await page.evaluate(() => {
    const call = window.codeshellPanel.call.bind(window.codeshellPanel);
    window.__lostSpawnCalls = 0;
    window.codeshellPanel.call = async (method, params) => {
      if (method === 'filesystem.getKnownDirectory') return { handle: 'project-handle' };
      if (method === 'process.find') return { available: true, handle: 'node-handle' };
      if (method === 'process.resolveEntry') return { handle: 'entry-handle' };
      if (method === 'process.spawn') { window.__lostSpawnCalls++; throw Error('lost spawn response'); }
      return call(method, params);
    };
  });
  const save = () => page.evaluate(() => window.__fixture.tools.save_candidate_context({
    source: { id: 'career-source-uncertain', provider: 'user', excerpt: '只允许启动一次的保存请求。' },
  }));
  await assert.rejects(save(), /无法确认|保存失败/);
  assert.equal(await page.evaluate(() => window.__lostSpawnCalls), 1);
  await page.waitForFunction(() => document.querySelector('#project-snapshot-state').textContent.includes('发现外部更新'));
  await page.waitForTimeout(600);
  await assert.rejects(save(), /无法确认|保存失败/);
  assert.equal(await page.evaluate(() => window.__lostSpawnCalls), 1);
  assert.equal(await page.evaluate(() => JSON.stringify(window.__fixture.projects.a.files['job-hunt-panel.json'])), original);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path.startsWith('career-data/panel-commits/')).length), 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path === 'job-hunt-panel.json').length), 0);
});

test('career materials, decisions and factual answers persist independently and can be found after reopening', async t => {
  const page = await fixture(t); await ready(page);
  await page.locator('#career-add').click();
  await page.locator('[data-career-field="title"]').fill('异步任务方案讨论');
  await page.locator('[data-career-field="provider"]').selectOption('slack');
  await page.locator('[data-career-field="url"]').fill('https://example.slack.com/archives/C123/p1234567890123456');
  await page.locator('[data-career-field="excerpt"]').fill('讨论了同步阻塞和异步恢复的取舍。');
  await page.locator('[data-career-action="confirm"]').click();
  await page.locator('#career-message').filter({ hasText: '事实已确认' }).waitFor();
  await page.locator('[data-career-action="episode"]').click();
  await page.locator('[data-career-field="myRole"]').fill('负责持久化与恢复方案设计。');
  await page.locator('[data-career-field="alternatives"]').fill('同步执行\n异步持久任务');
  await page.locator('[data-career-field="decision"]').fill('采用异步持久任务');
  await page.locator('[data-career-field="reason"]').fill('避免关闭窗口后任务丢失，并支持失败重试。');
  await page.locator('[data-career-action="confirm"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerEpisodes?.length === 1);
  await page.locator('[data-career-action="question"]').click();
  await page.locator('[data-career-field="answer"]').fill('因为窗口不应承担任务生命周期，所以我选择持久化异步任务。');
  await page.locator('[data-career-field="draftAnswer"]').fill('表达练习稿，不能代替事实回答。');
  await page.locator('[data-career-action="confirm"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa?.length === 1);
  const saved = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(saved.sourceMaterials.length, 1);
  assert.deepEqual(saved.careerEpisodes[0].sourceIds, [saved.sourceMaterials[0].id]);
  assert.deepEqual(saved.careerEpisodes[0].alternatives, ['同步执行', '异步持久任务']);
  assert.equal(saved.careerQa[0].episodeId, saved.careerEpisodes[0].id);
  assert.equal(saved.careerQa[0].status, 'confirmed');
  const reopened = await fixture(t, { projectSnapshots: { a: saved } }); await ready(reopened);
  await reopened.locator('[data-career-kind="qa"]').click();
  await reopened.locator('#career-search').fill('窗口不应');
  await reopened.locator('.career-card').click();
  assert.match(await reopened.locator('[data-career-field="answer"]').inputValue(), /窗口不应承担/);
  assert.match(await reopened.locator('[data-career-field="draftAnswer"]').inputValue(), /不能代替事实/);
  await reopened.evaluate(() => window.__fixture.switch('b')); await ready(reopened);
  assert.equal(await reopened.locator('.career-card').count(), 0);
  assert.equal(await reopened.locator('[data-career-field="answer"]').count(), 0);
});

test('failed career saves and project switches preserve the current editing buffer', async t => {
  const page = await fixture(t); await ready(page);
  await page.locator('#career-add').click();
  await page.locator('[data-career-field="title"]').fill('还未保存的决定');
  await page.locator('[data-career-field="excerpt"]').fill('这段输入在磁盘失败时也应保留。');
  await page.evaluate(() => { window.__fixture.failWrites = true; });
  await page.locator('[data-career-action="save"]').click();
  await page.locator('#career-message').filter({ hasText: '当前输入仍保留' }).waitFor();
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), '还未保存的决定');
  await page.locator('[data-career-kind="qa"]').click();
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), '还未保存的决定');
  await page.waitForTimeout(150);
  await page.evaluate(() => { window.__fixture.failWrites = false; window.__fixture.switch('b'); }); await ready(page);
  assert.equal(await page.locator('[data-career-field="title"]').count(), 0);
  await page.evaluate(() => window.__fixture.switch('a')); await ready(page);
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), '还未保存的决定');
  await page.locator('[data-career-action="save"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].sourceMaterials?.length === 1);
});

test('agent collection stays a draft and cannot confirm personal contribution', async t => {
  const page = await fixture(t); await ready(page);
  await assert.rejects(page.evaluate(() => window.__fixture.tools.save_candidate_context({ source: { provider: 'github', excerpt: 'Repository readme', status: 'confirmed' } })), /status只允许draft/);
  const saved = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ source: { provider: 'github', externalId: 'repo:example/project', url: 'https://github.com/example/project', excerpt: 'Repository readme' } }));
  assert.equal(saved.source.status, 'draft');
  assert.equal(saved.source.confirmedBy, '');
  const duplicate = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ source: { provider: 'github', externalId: 'repo:example/project', url: 'https://github.com/example/project', excerpt: 'Repository readme' } }));
  assert.equal(saved.source.id, duplicate.source.id);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].sourceMaterials.length), 1);
  await page.locator('.career-card').click();
  await page.locator('[data-career-action="read"]').click();
  await page.waitForFunction(() => window.__fixture.calls.some(call => call.method === 'agent.submitPrompt'));
  const prompt = await page.evaluate(() => window.__fixture.calls.find(call => call.method === 'agent.submitPrompt').params.prompt);
  assert.match(prompt, /career_sources/);
  assert.match(prompt, /save_candidate_context\(\{source/);
  assert.match(prompt, /作者与实际diff/);
});

test('empty new records can be cancelled and imported career drafts do not carry foreign associations', async t => {
  const page = await fixture(t); await ready(page);
  await page.locator('#career-add').click();
  await page.locator('[data-career-action="cancel"]').click();
  await page.locator('[data-career-kind="qa"]').click();
  assert.equal(await page.locator('[data-career-field="question"]').count(), 0);
  await page.locator('#draft-import-file').setInputFiles({ name: 'career-draft.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ careerDraft: { kind: 'qa', id: 'foreign-record', dirty: true, updatedAt: '2026-10-01', record: { id: 'foreign-record', episodeId: 'foreign-episode', question: '为什么当时这样做？', answer: '这是我的原始记忆。', sourceIds: ['foreign-source'] } } })) });
  await page.locator('#draft-import-dialog').waitFor({ state: 'visible' });
  await page.locator('#draft-import-apply').click();
  await page.locator('#draft-import-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('[data-career-field="question"]').inputValue(), '为什么当时这样做？');
  assert.equal(await page.locator('[data-career-field="episodeId"]').inputValue(), '');
  await page.locator('[data-career-action="save"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa?.length === 1);
  const qa = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0]);
  assert.notEqual(qa.id, 'foreign-record');
  assert.deepEqual(qa.sourceIds, []);
  assert.equal(qa.status, 'draft');
});

test('career editor fits the narrow panel and source updates withdraw reviewed dependent facts', async t => {
  const page = await fixture(t); await ready(page);
  await page.setViewportSize({ width: 420, height: 900 });
  await page.locator('#career-add').click();
  await page.locator('[data-career-field="title"]').fill('原始选择');
  await page.locator('[data-career-field="excerpt"]').fill('最初的原文');
  await page.locator('[data-career-action="confirm"]').click();
  await page.locator('[data-career-action="episode"]').click();
  await page.locator('[data-career-field="reason"]').fill('原始理由');
  await page.locator('[data-career-action="confirm"]').click();
  const sourceId = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].sourceMaterials[0].id);
  await page.evaluate(id => window.__fixture.tools.save_candidate_context({ source: { id, excerpt: '更新后与原始记忆有差异的原文' } }), sourceId);
  await page.waitForFunction(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerEpisodes[0].status === 'needs_review');
  await page.locator('[data-career-kind="sources"]').click();
  await page.locator('.career-card').click();
  await page.locator('[data-career-action="accept"]').waitFor();
  assert.equal(await page.locator('[data-career-field="excerpt"]').inputValue(), '最初的原文');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false);
  await page.locator('[data-career-action="accept"]').click();
  await page.waitForFunction(() => !window.__fixture.projects.a.files['job-hunt-panel.json'].sourceMaterials[0].pendingRevision);
  assert.equal(await page.locator('[data-career-field="excerpt"]').inputValue(), '更新后与原始记忆有差异的原文');
  if (process.env.CAREER_UI_SCREENSHOT) await page.screenshot({ path: process.env.CAREER_UI_SCREENSHOT, fullPage: true });
});

function careerQaSnapshot() {
  const question = '当时为什么选择分阶段发布？';
  const claim = '设计可恢复的保存流程，让每次修改都有清晰的来源，并在保存失败时保留输入；通过分阶段发布验证迁移、恢复和版本之间的关联，明确记录每次选择的理由、适用范围和后续复盘，帮助团队核对真实结果。';
  const evidence = { claim, status: 'verified', importance: 'core', whyItMatters: '保留真实来源与决策原因', qaIds: ['fact-a'], sources: [{ kind: 'user', label: '本人确认', locator: 'user:fixture', evidence: '已核验的原始回答' }], interviewQuestions: [{ question }] };
  return {
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: 'a' }, jobs: [],
    sourceMaterials: [], careerEpisodes: [],
    careerQa: [{ id: 'fact-a', question, answer: '原先的事实回答', category: 'decision', status: 'confirmed', confirmedBy: 'user', confirmedAt: '2026-01-01T00:00:00Z', version: 1, sourceIds: [] }],
    resume: { versionId: 'resume-a', kind: 'base', category: '工程', title: 'Resume a', markdown: '# Candidate\n\n## 项目经验\n\n- ' + claim, claimEvidence: [evidence], candidateQuestions: [{ id: 'question-a', careerQaId: 'fact-a', category: 'decision', question, answer: '原先的事实回答', status: 'answered', sourceRefs: ['user:fixture'] }] },
    versions: [{ versionId: 'older-a', kind: 'base', title: 'Earlier', markdown: '# Earlier', claimEvidence: [structuredClone(evidence)] }],
  };
}

for (const tool of ['save_resume_draft', 'save_resume_qa_answer']) {
  test(`late ${tool} cannot roll career facts into another project`, async t => {
    const initial = careerQaSnapshot();
    const page = await fixture(t, { projectSnapshots: { a: initial } }); await ready(page);
    const args = tool === 'save_resume_qa_answer'
      ? { resume_id: 'resume-a', question_id: 'question-a', answer: '这是新的事实回答，等待用户核对。', status: 'needs_source' }
      : { resume_kind: 'base', category: '工程', title: 'Updated', markdown: initial.resume.markdown, claim_evidence: initial.resume.claimEvidence,
        candidate_questions: ['当时为什么选择分阶段发布？', '本人承担了哪些职责？', '后来如何验证结果？'].map(question => ({ question, category: 'context', priority: 'high', why: '补齐事实' })) };
    await page.evaluate(({ tool, args }) => {
      window.__fixture.hold = 'workspace.writeText';
      window.__lateTool = null;
      window.__fixture.tools[tool](args).then(result => { window.__lateTool = result; }, error => { window.__lateTool = { error: error.message }; });
    }, { tool, args });
    await page.waitForFunction(() => Boolean(window.__fixture.release));
    await page.evaluate(() => { window.__oldWriteRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
    await page.evaluate(() => window.__oldWriteRelease());
    await page.waitForFunction(() => window.__lateTool !== null);
    assert.ok(await page.evaluate(() => Boolean(window.__lateTool.error)));
    const current = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'summary' }));
    assert.equal(current.counts.careerQa, 0);
    await page.evaluate(() => window.__fixture.tools.save_candidate_context({ source: { title: 'B only', provider: 'manual', excerpt: '属于当前项目的材料' } }));
    const saved = await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json']);
    assert.equal(saved.resume.versionId, 'resume-b');
    assert.equal(saved.careerQa.length, 0);
    assert.equal(saved.sourceMaterials.length, 1);
  });
}

for (const mode of ['agent', 'user']) {
  test(`${mode} legacy answers invalidate linked current and historical resume claims`, async t => {
    const page = await fixture(t, { projectSnapshots: { a: careerQaSnapshot() } }); await ready(page);
    if (mode === 'agent') {
      await page.evaluate(() => window.__fixture.tools.save_resume_qa_answer({ resume_id: 'resume-a', question_id: 'question-a', answer: 'AI 整理的补充表达，需要本人复核。', status: 'needs_source' }));
    } else {
      await page.locator('.side-nav [data-view-target="resumes"]').click();
      await page.locator('#resume-qa-panel').evaluate(node => { node.open = true; });
      await page.locator('[data-resume-qa-id="question-a"]').first().click();
      await page.locator('#resume-qa-answer').fill('本人补充确认的实际回答，解释为什么分阶段发布。');
      await page.locator('#resume-qa-status').selectOption('answered');
      await page.locator('#resume-qa-form button[value="close"]').click();
      await page.locator('#resume-qa-dialog').waitFor({ state: 'hidden' });
    }
    const saved = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
    assert.equal(saved.resume.claimEvidence[0].status, 'needs_review');
    assert.equal(saved.versions.find(item => item.versionId === 'older-a').claimEvidence[0].status, 'needs_review');
    if (mode === 'agent') {
      assert.equal(saved.careerQa[0].answer, '原先的事实回答');
      assert.ok(saved.careerQa[0].pendingRevision);
    } else assert.match(saved.careerQa[0].answer, /本人补充确认/);
  });
}

test('current session chat saves a whole knowledge version and historical facts stay readable', async t => {
  const page = await fixture(t, { strictTools: true, extraMethods: ['agent.submitPrompt'] }); await ready(page);
  await page.locator('#career-chat-start').click();
  await page.waitForFunction(() => window.__fixture.calls.some(call => call.method === 'agent.submitPrompt'));
  const prompt = await page.evaluate(() => window.__fixture.calls.find(call => call.method === 'agent.submitPrompt').params.prompt);
  assert.match(prompt, /当前session.*经历、决策原因和长期问答库/);
  assert.match(prompt, /library_version/);
  assert.match(prompt, /不强制逐条确认、不生成简历/);
  const version = await page.evaluate(async () => {
    const tools = window.__fixture.tools;
    const source = await tools.save_candidate_context({ source: { provider: 'slack', title: '项目讨论', url: 'https://example.slack.com/archives/C1/p1234567890123456', excerpt: '讨论采用异步保存' } });
    const episode = await tools.save_candidate_context({ episode: { title: '保存方案的选择', myRole: '我负责存储设计', decision: '异步保存', reason: '不阻塞窗口交互', sourceIds: [source.source.id] } });
    const qa = await tools.save_candidate_context({ qa: { question: '为什么不直接同步保存？', episodeId: episode.episode.id, answer: '我的原话：不希望窗口卡住。', draftAnswer: '为了保持交互响应，我选择异步保存。', sourceIds: [source.source.id] } });
    if (qa.qa.answer !== '我的原话：不希望窗口卡住。') throw Error('chat fact was lost');
    const preview = await tools.save_candidate_context({ library_version: { action: 'preview' } });
    if (preview.saved || preview.counts.added !== 3 || preview.unresolved.total !== 3) throw Error('wrong preview');
    return tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-chat-one', title: '异步方案讨论', summary: '保留当时的选择与原因' } });
  });
  assert.equal(version.saved, true);
  assert.equal(version.libraryVersion.sessionId, 'session-a');
  assert.equal(version.libraryVersion.counts.unresolved, 3);
  await page.evaluate(async () => {
    const tools = window.__fixture.tools;
    const qa = window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0];
    await tools.save_candidate_context({ qa: { id: qa.id, question: qa.question, answer: '后来补充的原因：先保证持久化再优化响应。' } });
  });
  const historical = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'career_qa', version_id: 'career-version-chat-one' }));
  assert.equal(historical.historical, true);
  const exact = await page.evaluate(id => window.__fixture.tools.get_job_search_context({ scope: 'career_qa', version_id: 'career-version-chat-one', qa_id: id }), historical.careerQa.items[0].id);
  assert.equal(exact.careerQa.items[0].answer, '我的原话：不希望窗口卡住。');
  const latest = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'career_qa', qa_id: window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0].id }));
  assert.match(latest.careerQa.items[0].answer, /后来补充/);
  await page.locator('#career-version-history').selectOption('career-version-chat-one');
  await page.locator('#career-version-detail').getByRole('heading', { name: '异步方案讨论', exact: true }).waitFor();
  await page.locator('.career-version-diff summary').filter({ hasText: '为什么不直接同步保存？' }).click();
  assert.match(await page.locator('#career-version-detail').innerText(), /我的原话：不希望窗口卡住/);
  await page.locator('#career-version-preview').click();
  await page.locator('#career-version-save').waitFor();
  await page.locator('#career-version-title').fill('补充持久化原因');
  await page.locator('#career-version-save').click();
  await page.locator('#career-version-message').filter({ hasText: '已保存知识库版本' }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerLibraryVersions.length), 2);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].resume.markdown), '# Resume a');
  const files = await page.evaluate(() => window.__fixture.projects.a.files);
  const reopened = await fixture(t, { strictTools: true, projectFiles: { a: files } }); await ready(reopened);
  assert.match(await reopened.locator('#career-version-summary').innerText(), /已保存 2 版/);
  await reopened.locator('#career-version-history').selectOption('career-version-chat-one');
  await reopened.locator('#career-version-detail').getByRole('heading', { name: '异步方案讨论', exact: true }).waitFor();
  if (process.env.CHAT_VERSION_UI_SCREENSHOT) {
    await reopened.setViewportSize({ width: 1000, height: 900 });
    await reopened.screenshot({ path: process.env.CHAT_VERSION_UI_SCREENSHOT, fullPage: true });
    await reopened.setViewportSize({ width: 420, height: 900 });
    assert.equal(await reopened.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    await reopened.screenshot({ path: process.env.CHAT_VERSION_UI_SCREENSHOT.replace('.png', '-mobile.png'), fullPage: true });
  }
  await reopened.evaluate(() => window.__fixture.switch('b')); await ready(reopened);
  assert.match(await reopened.locator('#career-version-summary').innerText(), /还没有保存版本/);
  assert.equal(await reopened.locator('#career-version-detail').isVisible(), false);
});

test('knowledge version save failure preserves facts and retry attaches an immutable orphan without rewriting it', async t => {
  const page = await fixture(t, { strictTools: true }); await ready(page);
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { question: '为什么选这个方案？', answer: '这是我在聊天中给出的原因。' } }));
  const result = await page.evaluate(async () => {
    const original = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      if (method === 'workspace.writeText' && params.path === 'job-hunt-panel.json') throw Error('disk unavailable');
      return original(method, params);
    };
    try { await window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-retry', title: '可重试的版本' } }); return 'unexpected'; }
    catch (error) { return error.message; }
    finally { window.codeshellPanel.call = original; }
  });
  assert.match(result, /保存失败/);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerLibraryVersions?.length || 0), 0);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0].answer), '这是我在聊天中给出的原因。');
  const saved = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-retry', title: '可重试的版本' } }));
  assert.equal(saved.saved, true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path === 'career-data/library-versions/career-version-retry.json').length), 1);
  const duplicate = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-retry', title: '可重试的版本' } }));
  assert.equal(duplicate.libraryVersion.id, saved.libraryVersion.id);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerLibraryVersions.length), 1);
  const titleConflict = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-retry', title: '不同的标题' } }).then(() => '', error => error.message));
  assert.match(titleConflict, /另一份内容/);
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { id: window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0].id, question: '为什么选这个方案？', answer: '后来的不同回答' } }));
  const contentConflict = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-retry', title: '可重试的版本' } }).then(() => '', error => error.message));
  assert.match(contentConflict, /另一份内容/);
});

test('explicit fact confirmation in chat works without a form and saving a version alone does not confirm facts', async t => {
  const page = await fixture(t, { strictTools: true }); await ready(page);
  const result = await page.evaluate(async () => {
    const tools = window.__fixture.tools;
    const draft = await tools.save_candidate_context({ qa: { question: '本人负责什么？', answer: '我独立完成持久化层。', draftAnswer: '我负责存储实现。' } });
    const version = await tools.save_candidate_context({ library_version: { action: 'save', title: '职责待核对版' } });
    const confirmed = await tools.save_candidate_context({ qa: { id: draft.qa.id, question: draft.qa.question, answer: draft.qa.answer }, confirmation: '这句话准确，我确认自己独立完成了持久化层。' });
    return { draft, version, confirmed };
  });
  assert.equal(result.draft.qa.status, 'draft');
  assert.equal(result.version.libraryVersion.counts.unresolved, 1);
  assert.equal(result.confirmed.qa.status, 'confirmed');
  assert.equal(result.confirmed.qa.answer, '我独立完成持久化层。');
  assert.equal(result.confirmed.qa.draftAnswer, '我负责存储实现。');
  assert.equal(await page.locator('[data-career-field="question"]').count(), 0);
});

test('a late chat version save cannot attach the old project history to the new project', async t => {
  const page = await fixture(t, { strictTools: true }); await ready(page);
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { question: 'A的原因？', answer: '属于A的事实' } }));
  await page.evaluate(() => {
    window.__fixture.hold = 'workspace.writeText'; window.__versionDone = null;
    window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-project-a', title: 'A的整理版' } }).then(result => { window.__versionDone = result; }, error => { window.__versionDone = { error: error.message }; });
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__oldVersionRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__oldVersionRelease());
  await page.waitForFunction(() => window.__versionDone !== null);
  assert.ok(await page.evaluate(() => Boolean(window.__versionDone.error)));
  const context = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'career_versions' }));
  assert.equal(context.careerLibraryVersions.total, 0);
  await page.evaluate(async () => {
    await window.__fixture.tools.save_candidate_context({ qa: { question: 'B的原因？', answer: '属于B的事实' } });
    await window.__fixture.tools.save_candidate_context({ library_version: { action: 'save', id: 'career-version-project-b', title: 'B的整理版' } });
  });
  const saved = await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json']);
  assert.deepEqual(saved.careerLibraryVersions.map(version => version.id), ['career-version-project-b']);
  assert.equal(saved.careerQa[0].answer, '属于B的事实');
});

test('saving an out-of-date version preview asks for a fresh preview without freezing unseen chat changes', async t => {
  const page = await fixture(t, { strictTools: true }); await ready(page);
  const initial = await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { question: '最初的原因？', answer: '原先回答' } }));
  await page.locator('#career-version-preview').click();
  await page.locator('#career-version-save').waitFor();
  await page.evaluate(id => window.__fixture.tools.save_candidate_context({ qa: { id, question: '最初的原因？', answer: '预览后补充的新回答' } }), initial.qa.id);
  await page.locator('#career-version-save').click();
  await page.locator('#career-version-message').filter({ hasText: '请重新预览后保存' }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerLibraryVersions.length), 0);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa[0].answer), '预览后补充的新回答');
});

const updatePath = 'career-data/updates/session-chat.json';
function careerUpdateFixture() {
  return { format: 'codeshell.career-update', schemaVersion: 1,
    version: { id: 'career-version-json-chat', title: '聊天生成的知识库版本', summary: '经历、决策原因和问答一起交接' },
    sources: [{ id: 'career-source-json', provider: 'user', title: '本轮聊天', excerpt: '本人说明了异步保存的选择与原因。' }],
    episodes: [{ id: 'career-episode-json', title: '异步保存的决策', myRole: '设计恢复路径', decision: '采用异步任务', reason: '不让窗口等待耗时任务', sourceIds: ['career-source-json'] }],
    qa: [{ id: 'career-qa-json', question: '为什么选择异步？', answer: '我的原话：窗口不应被保存过程卡住。', draftAnswer: '表达：让耗时任务独立运行。', episodeId: 'career-episode-json', category: 'decision', sourceIds: ['career-source-json'] }] };
}
const invokeUpdate = (page, input) => page.evaluate(career_update => window.__fixture.tools.save_candidate_context({ career_update }), input);

test('JSON from a session is previewed without writes and consumed as one knowledge version', async t => {
  const document = careerUpdateFixture();
  const page = await fixture(t, { strictTools: true, projectFiles: { a: { [updatePath]: document } } }); await ready(page);
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { question: '原有问答', answer: '保留这条资料' } }));
  const before = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(before.careerQa.some(item => item.id === 'career-qa-json'), false, 'writing a JSON file alone must not import it');
  const writesBefore = await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText').length);
  const preview = await invokeUpdate(page, { action: 'preview', path: updatePath });
  assert.equal(preview.saved, false); assert.equal(preview.counts.added, 3);
  assert.match(preview.preview_token, /^[0-9a-f]{64}$/);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText').length), writesBefore);
  const saved = await invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token });
  assert.equal(saved.saved, true); assert.equal(saved.idempotent, false);
  assert.match(saved.libraryVersion.updateSha256, /^[0-9a-f]{64}$/);
  const receipt = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'career_versions', version_id: 'career-version-json-chat' }));
  assert.equal(receipt.careerLibraryVersions.items[0].updateSha256, saved.libraryVersion.updateSha256);
  const files = await page.evaluate(() => window.__fixture.projects.a.files);
  const current = files['job-hunt-panel.json'];
  assert.equal(current.careerQa.length, 2); assert.equal(current.careerLibraryVersions.length, 1);
  assert.equal(current.careerQa.find(item => item.id === 'career-qa-json').answer, document.qa[0].answer);
  assert.equal(current.careerEpisodes[0].reason, document.episodes[0].reason);
  assert.equal(current.careerQa.find(item => item.id === 'career-qa-json').status, 'draft');
  assert.equal(current.resume.markdown, before.resume.markdown);
  const history = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'career_qa', qa_id: 'career-qa-json', version_id: 'career-version-json-chat' }));
  assert.equal(history.careerQa.items[0].draftAnswer, document.qa[0].draftAnswer);
  await page.locator('#career-version-history').selectOption(document.version.id);
  await page.locator('#career-version-detail').getByRole('heading', { name: document.version.title, exact: true }).waitFor();
  const reopened = await fixture(t, { strictTools: true, projectFiles: { a: files } }); await ready(reopened);
  assert.match(await reopened.locator('#career-version-summary').innerText(), /聊天生成的知识库版本/);
});

test('JSON preview tokens reject changed files and new chat facts before any import writes', async t => {
  const page = await fixture(t, { strictTools: true, projectFiles: { a: { [updatePath]: careerUpdateFixture() } } }); await ready(page);
  const preview = await invokeUpdate(page, { action: 'preview', path: updatePath });
  await page.evaluate(path => { window.__fixture.projects.a.files[path].qa[0].answer = '预览后的不同回答'; }, updatePath);
  await assert.rejects(invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token }), /重新preview/);
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa?.length || 0), 0);
  const fresh = await invokeUpdate(page, { action: 'preview', path: updatePath });
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { question: '预览后另存的事实', answer: '应该保留' } }));
  await assert.rejects(invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: fresh.preview_token }), /重新preview/);
  const writesBefore = await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText').length);
  await page.evaluate(path => { window.__fixture.projects.a.files[path].qa[0].status = 'confirmed'; }, updatePath);
  await assert.rejects(invokeUpdate(page, { action: 'preview', path: updatePath }), /draft|status|状态/);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText').length), writesBefore);
});

test('JSON apply rolls back all records on project-save failure and retries without duplicate history', async t => {
  const page = await fixture(t, { strictTools: true, projectFiles: { a: { [updatePath]: careerUpdateFixture() } } }); await ready(page);
  const preview = await invokeUpdate(page, { action: 'preview', path: updatePath });
  await page.evaluate(() => {
    window.__originalUpdateCall = window.codeshellPanel.call;
    window.codeshellPanel.call = (method, params) => {
      if (method === 'workspace.writeText' && params.path === 'job-hunt-panel.json') throw Error('disk unavailable');
      return window.__originalUpdateCall(method, params);
    };
  });
  await assert.rejects(invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token }), /保存失败/);
  await page.evaluate(() => { window.codeshellPanel.call = window.__originalUpdateCall; });
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].careerQa?.length || 0), 0);
  const saved = await invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token });
  assert.equal(saved.saved, true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === 'workspace.writeText' && call.params.path === 'career-data/library-versions/career-version-json-chat.json').length), 1);
  await page.evaluate(() => window.__fixture.tools.save_candidate_context({ qa: { id: 'career-qa-json', question: '为什么选择异步？', answer: '后续补充的原因，应保留' } }));
  const retried = await invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token });
  assert.equal(retried.idempotent, true);
  const current = await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json']);
  assert.equal(current.careerLibraryVersions.length, 1);
  assert.equal(current.careerQa[0].answer, '后续补充的原因，应保留');
  await page.evaluate(path => { window.__fixture.projects.a.files[path].version.title = '换个标题冒充原版本'; }, updatePath);
  await assert.rejects(invokeUpdate(page, { action: 'apply', path: updatePath, preview_token: preview.preview_token }), /另一份内容/);
});

test('a late JSON apply cannot import the previous project file into a new project', async t => {
  const page = await fixture(t, { strictTools: true, scoped: true, projectFiles: { a: { [updatePath]: careerUpdateFixture() } } }); await ready(page);
  const preview = await invokeUpdate(page, { action: 'preview', path: updatePath });
  await page.evaluate(input => {
    window.__fixture.hold = 'workspace.readText'; window.__updateResult = null;
    window.__fixture.tools.save_candidate_context({ career_update: input }).then(result => { window.__updateResult = result; }, error => { window.__updateResult = { error: error.message }; });
  }, { action: 'apply', path: updatePath, preview_token: preview.preview_token });
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => { window.__oldUpdateRelease = window.__fixture.release; window.__fixture.hold = null; window.__fixture.switch('b'); }); await ready(page);
  await page.evaluate(() => window.__oldUpdateRelease());
  await page.waitForFunction(() => window.__updateResult !== null);
  assert.match(await page.evaluate(() => window.__updateResult.error), /项目已切换/);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].careerLibraryVersions?.length || 0), 0);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].careerQa?.length || 0), 0);
});

test('external snapshot reload preserves resume input typed while workspace metadata is pending', async t => {
  const page = await fixture(t); await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-mode="edit"]').click();
  await page.evaluate(() => {
    window.__fixture.projects.a.files['job-hunt-panel.json'].profile.name = 'external-name';
    const original = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      if (method === 'workspace.info') await new Promise(resolve => { window.__reloadMetadataRelease = resolve; });
      return original(method, params);
    };
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => Boolean(window.__reloadMetadataRelease));
  await page.locator('#resume-editor').fill('# Current input made during external reload');
  await page.evaluate(() => window.__reloadMetadataRelease());
  await page.waitForFunction(() => document.querySelector('#project-snapshot-error').textContent ||
    document.querySelector('#toast').textContent.includes('检测到项目数据更新'));
  assert.equal(await page.locator('#resume-editor').inputValue(), '# Current input made during external reload');
  const pending = await backup(page);
  assert.equal(pending.current.drafts.resumeDraft.markdown, '# Current input made during external reload');
  assert.equal(await page.evaluate(() => window.__fixture.projects.a.files['job-hunt-panel.json'].profile.name), 'external-name');
});

test('candidate profile rollback after a project switch cannot overwrite the new project', async t => {
  const page = await fixture(t, { scoped: true }); await ready(page);
  await page.locator('.side-nav [data-view-target="materials"]').click();
  await page.locator('#edit-candidate-profile').click();
  await page.locator('#profile-name').fill('Old project profile request');
  await page.locator('#profile-role').fill('Engineer');
  await page.evaluate(() => { window.__fixture.hold = 'workspace.writeText'; });
  await page.locator('#save-candidate-profile').click();
  await page.waitForFunction(() => Boolean(window.__fixture.release));
  await page.evaluate(() => {
    window.__oldProfileSaveRelease = window.__fixture.release;
    window.__fixture.hold = null;
    window.__fixture.switch('b');
  });
  await ready(page);
  const before = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'candidate' }));
  assert.equal(before.profile.name, 'b');
  await page.evaluate(async () => {
    window.__oldProfileSaveRelease();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const after = await page.evaluate(() => window.__fixture.tools.get_job_search_context({ scope: 'candidate' }));
  assert.equal(after.profile.name, 'b');
  assert.deepEqual(after.resumeIndex, before.resumeIndex);
  assert.equal(await page.evaluate(() => window.__fixture.projects.b.files['job-hunt-panel.json'].resume.markdown), '# Resume b');
  await page.locator('.side-nav [data-view-target="materials"]').click();
  assert.equal(await page.locator('#profile-name').inputValue(), 'b');
  await page.locator('#edit-candidate-profile').click();
  assert.equal(await page.locator('#profile-name').isEditable(), true);
});

test("job pool combines search terms, distinguishes filtered results and keeps projects separate", async t => {
  const description = "岗位职责：负责示例功能，改善日常使用体验。任职要求：熟悉协作与测试。".repeat(8);
  const project = (company) => ({
    schemaVersion: 2, updatedAt: "2026-01-01T00:00:00Z", careerLibraryMigrationVersion: 1,
    jobs: [
      { id: "first", company, title: "Web engineer", location: "上海", status: "saved", sourceId: "boss", source: "BOSS直聘", description: description + "React" },
      { id: "second", company: "Other", title: "Designer", location: "南京", status: "inbox", source: "手动添加", description: description + "UX" },
    ],
    versions: [], profile: { name: "Example" },
  });
  const page = await fixture(t, { scoped: true, projectSnapshots: { a: project("Acme"), b: project("Beta") } });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  const search = page.locator("#job-search-query");
  const jobs = page.locator("#job-list .job-card");
  const reset = page.locator("#job-reset-filters");
  assert.equal(await jobs.count(), 2);
  await page.locator("#job-sort").selectOption("company");
  await search.fill("  上海  ACME react ");
  assert.equal(await jobs.count(), 1);
  assert.match(await jobs.first().innerText(), /Acme/iu);
  await page.locator('[data-job-status-shortcut="active"]').click();
  assert.equal(await page.locator("#job-status-filter").inputValue(), "active");
  await page.locator("#job-source-filter").selectOption("boss");
  await page.locator('[data-job-filter="90"]').click();
  await search.fill("unknown");
  assert.equal(await jobs.count(), 0);
  assert.equal(await page.locator("#empty-add-job").isVisible(), false);
  assert.match(await page.locator("#job-list").innerText(), /没有符合条件的岗位/u);
  await reset.click();
  assert.equal(await jobs.count(), 2);
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator("#job-source-filter").inputValue(), "all");
  assert.equal(await page.locator("#job-status-filter").inputValue(), "all");
  assert.equal(await page.locator('[data-job-filter="90"]').getAttribute("aria-pressed"), "false");
  assert.equal(await page.locator("#job-sort").inputValue(), "company");
  assert.equal(await reset.isVisible(), false);
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await search.fill("Acme 感兴趣");
  assert.equal(await jobs.getAttribute("data-job-id"), "first");
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  assert.equal(await search.inputValue(), "");
  assert.equal(await jobs.count(), 2);
  assert.match((await jobs.allInnerTexts()).join(" "), /Beta/iu);
  assert.equal(await page.locator("#job-detail-company").textContent(), "Beta");
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call.method === "workspace.writeText").length), 0);
});

async function inWorkspaceViewport(page, selector) {
  const bounds = await page.locator(selector).boundingBox();
  const bar = await page.locator(".side-nav").boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= bar.y + bar.height &&
    bounds.y + bounds.height <= page.viewportSize().height && bounds.x + bounds.width <= page.viewportSize().width,
    JSON.stringify({ selector, bounds, bar }));
}

test("workspace entry keeps keyboard editing and the recovered career draft reachable at 320px", async t => {
  const page = await fixture(t, { scoped: true, missingSnapshots: ["a"] });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  await inWorkspaceViewport(page, "#career-add");
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").getAttribute("id"), "skip-to-active-view");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#view-career h1:focus", { timeout: 2000 });
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").getAttribute("id"), "career-add");
  await page.keyboard.press("Enter");
  const title = '[data-career-field="title"]';
  await page.waitForSelector(title + ":focus", { timeout: 2000 });
  await inWorkspaceViewport(page, title);
  await page.keyboard.insertText("示例项目复盘");
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].careerDraft?.record.title === "示例项目复盘", null, { timeout: 2500 });
  await page.locator('.side-nav [data-view-target="today"]').click();
  await page.waitForSelector("#today-title:focus", { timeout: 2000 });
  await inWorkspaceViewport(page, "#today-title");
  await page.locator('.side-nav [data-view-target="career"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].activeView === "career", null, { timeout: 2500 });
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => window.__fixture.switch("a"));
  await ready(page);
  await inWorkspaceViewport(page, "#career-add");
  assert.match(await page.locator("#career-add").innerText(), /继续编辑/);
  await page.locator("#career-add").press("Enter");
  assert.equal(await page.locator(title + ":focus").inputValue({ timeout: 2000 }), "示例项目复盘");
  await page.locator('[data-career-action="cancel"]').press("Enter");
  assert.equal(await page.locator(":focus").getAttribute("id"), "career-add");
  await inWorkspaceViewport(page, "#career-add");
});

function terminalSnapshot(jobs = []) {
  const updatedAt = "2026-01-01T00:00:00Z";
  return {
    schemaVersion: 2, updatedAt, careerLibraryMigrationVersion: 1, jobs, versions: [],
    resume: { versionId: "resume-example", kind: "base", title: "示例简历", source: "cli",
      markdown: "# 示例简历正文", updatedAt },
  };
}

test("workspace entry shows a CLI resume immediately and respects the user's previous view", async t => {
  const page = await fixture(t, { scoped: true, projectSnapshots: { a: terminalSnapshot() } });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  assert.equal(await page.locator(".view.active").getAttribute("id"), "view-resumes");
  assert.equal(await page.locator('.side-nav [aria-current="page"]').getAttribute("data-view-target"), "resumes");
  await page.waitForFunction(() => {
    const nav = document.querySelector(".side-nav .active").getBoundingClientRect();
    return nav.x >= 0 && nav.right <= window.innerWidth;
  }, null, { timeout: 2000 });
  await inWorkspaceViewport(page, "#resume-title");
  await inWorkspaceViewport(page, '[data-resume-mode="edit"]');
  await page.locator('[data-resume-mode="edit"]').press("Enter");
  assert.equal(await page.locator("#resume-editor:focus").inputValue({ timeout: 2000 }), "# 示例简历正文");
  const editor = await page.locator("#resume-editor").boundingBox();
  const bar = await page.locator(".side-nav").boundingBox();
  assert.ok(editor.y >= bar.y + bar.height && editor.y < page.viewportSize().height,
    JSON.stringify({ editor, bar }));
  await page.locator('.side-nav [data-view-target="career"]').click();
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].activeView === "career", null, { timeout: 2500 });
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => window.__fixture.switch("a"));
  await ready(page);
  assert.equal(await page.locator(".view.active").getAttribute("id"), "view-career");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("workspace entry links each pending application to its own editor despite prior filters", async t => {
  const jobs = [
    ["留意", "saved", "2025-12-01"], ["后续", "applied", "2026-02-02"],
    ["优先", "interviewing", "2026-01-02"], ["结束", "withdrawn", "2025-11-01"],
  ].map(([company, status, nextActionAt], i) => ({
    id: "application-" + i, company, title: "岗位" + i, status,
    description: "岗位职责：负责示例功能，改善日常使用体验。任职要求：熟悉协作与测试。".repeat(8),
    application: { nextActionAt, nextAction: "联系" + company + (i === 2 ? "追踪时间与地点。".repeat(56) : "") },
  }));
  const page = await fixture(t, { scoped: true, projectSnapshots: { a: terminalSnapshot(jobs) } });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  assert.equal(await page.locator(".view.active").getAttribute("id"), "view-today");
  assert.match(await page.locator("#today-focus-title").innerText(), /优先.*岗位2/);
  assert.match(await page.locator("#today-focus-detail").innerText(), /联系优先/);
  await inWorkspaceViewport(page, "#today-focus-action");
  assert.equal(await page.locator("#today-task-list button").count(), 1);
  assert.match(await page.locator("#today-task-list").innerText(), /后续.*岗位1/);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator("#job-search-query").fill("留意");
  for (const [selector, company] of [["#today-focus-action", "优先"], ["#today-task-list button", "后续"]]) {
    await page.locator('.side-nav [data-view-target="today"]').click();
    await page.locator(selector).press("Enter");
    await page.waitForSelector("#application-next-action:focus", { timeout: 2000 });
    assert.equal(await page.locator("#application-next-action").inputValue(), jobs.find(job => job.company === company).application.nextAction);
    await inWorkspaceViewport(page, "#application-next-action");
  }
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].selectedJobId === "application-1", null, { timeout: 2500 });
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => window.__fixture.switch("a"));
  await ready(page);
  assert.equal(await page.locator(".view.active").getAttribute("id"), "view-dashboard");
  assert.equal(await page.locator("#application-next-action").inputValue(), "联系后续");
  await inWorkspaceViewport(page, "#job-detail-title");
  assert.equal(await page.locator("#job-detail-title:focus").count(), 0);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("workspace entry keeps keyboard triage usable after a search hides all incoming jobs", async t => {
  const page = await applicationFixture(t, "inbox");
  await page.locator("#job-search-query").fill("无匹配");
  await page.locator("#job-status-filter").selectOption("saved");
  assert.equal(await page.locator("#job-list .job-card").count(), 0);
  await page.locator('.side-nav [data-view-target="today"]').press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await page.locator(":focus").getAttribute("id"), "today-focus-action");
  assert.equal(await page.locator('[data-today-action="triage"]').count(), 1);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#job-status-filter").inputValue(), "inbox");
  assert.equal(await page.locator("#job-search-query").inputValue(), "");
  assert.equal(await page.locator("#job-detail-title:focus").innerText({ timeout: 2000 }), "岗位 first");
  assert.equal(await page.locator("#job-list .job-card").count(), 2);
});

async function jobNavigationFixture(t, width = 1280) {
  const jd = "岗位职责：负责示例功能，改善日常使用体验。任职要求：熟悉协作与测试。".repeat(18);
  const jobs = Array.from({ length: 22 }, (_, index) => ({
    id: "job-" + index,
    company: "Company " + index,
    title: "岗位 " + index,
    location: index === 21 ? "深圳" : "杭州",
    status: index === 21 ? "applied" : "saved",
    source: index === 21 ? "BOSS直聘" : "猎头",
    description: jd + index,
  }));
  const snapshot = {
    schemaVersion: 2, updatedAt: "2026-01-01T00:00:00Z", careerLibraryMigrationVersion: 1,
    jobs, versions: [], profile: { name: "Example" },
    jdIntakeItems: [{ id: "inbox-item", originalName: "example.txt", status: "imported", jobIds: ["job-21"] }],
  };
  const page = await fixture(t, { scoped: true, projectSnapshots: { a: snapshot } });
  await page.setViewportSize({ width, height: 800 });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  return page;
}

test("research return reveals the chosen job instead of replacing it with a matching neighbour", async t => {
  const page = await jobNavigationFixture(t);
  const search = page.locator("#job-search-query");
  await search.fill("杭州");
  await page.locator("#job-status-filter").selectOption("saved");
  await page.locator('#view-dashboard [data-view-target="research"]').click();
  await page.locator("#research-job-select").selectOption("job-21");
  await page.locator("#research-go-job-pool").click();
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 21");
  assert.equal(await page.locator("#job-list .job-card.active").getAttribute("data-job-id"), "job-21");
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator("#job-status-filter").inputValue(), "active");
  await page.waitForFunction(() => {
    const list = document.querySelector("#job-list");
    const active = list.querySelector(".job-card.active").getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    return list.scrollTop > 0 && active.top >= bounds.top - 1 && active.bottom <= bounds.bottom + 1;
  }, undefined, { timeout: 1800 });

  await search.fill("深圳");
  await page.locator("#job-source-filter").selectOption("boss");
  await page.locator("#job-detail-content").evaluate(reader => { reader.scrollTop = reader.scrollHeight; });
  await page.locator('#view-dashboard [data-view-target="research"]').click();
  await page.locator('#view-research [data-view-target="dashboard"]').click();
  assert.equal(await page.locator("#job-list .job-card.active").getAttribute("data-job-id"), "job-21");
  assert.equal(await page.locator("#job-detail-content").evaluate(reader => reader.scrollTop), 0);
  assert.equal(await search.inputValue(), "深圳");
  assert.equal(await page.locator("#job-source-filter").inputValue(), "boss");
});

test("intake deep links relax only incompatible filters, even when they currently hide every card", async t => {
  const page = await jobNavigationFixture(t);
  await page.locator("#job-sort").selectOption("company");
  await page.locator("#job-search-query").fill("Company");
  await page.locator("#job-status-filter").selectOption("saved");
  await page.locator("#job-source-filter").selectOption("recruiter");
  await page.locator('[data-job-filter="90"]').click();
  assert.equal(await page.locator("#job-list .job-card").count(), 0);
  await page.locator('#view-dashboard [data-view-target="job-inbox"]').click();
  await page.locator('[data-open-intake-job-id="job-21"]').click();
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 21");
  assert.equal(await page.locator("#job-list .job-card.active").count(), 1);
  assert.equal(await page.locator("#job-list .job-card.active").getAttribute("data-job-id"), "job-21");
  assert.equal(await page.locator("#job-search-query").inputValue(), "Company");
  assert.equal(await page.locator("#job-source-filter").inputValue(), "all");
  assert.equal(await page.locator("#job-sort").inputValue(), "company");
  assert.equal(await page.locator('[data-job-filter="90"]').getAttribute("aria-pressed"), "false");
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length), 0);
});

test("desktop job cards keep keyboard focus and each new description starts at the top", async t => {
  const page = await jobNavigationFixture(t, 821);
  const reader = page.locator("#job-detail-content");
  assert.ok(await reader.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  }) > 0);
  const card = page.locator('#job-list [data-job-id="job-15"]');
  await card.press("Enter");
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 15");
  assert.equal(await reader.evaluate(element => element.scrollTop), 0);
  assert.equal(await card.evaluate(element => element === document.activeElement), true);
  assert.equal(await page.locator(".workbench").evaluate(box => box.scrollWidth <= box.clientWidth), true);
  assert.equal(await page.locator("#job-back-to-list").isVisible(), false);
});

test("narrow job pool opens details and returns focus to the selected card without losing search", async t => {
  const page = await jobNavigationFixture(t, 320);
  await page.locator("#job-search-query").fill("Company");
  const card = page.locator('#job-list [data-job-id="job-15"]');
  await card.click();
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 15");
  await page.waitForFunction(() => document.activeElement.id === "job-detail-title", undefined, { timeout: 1300 });
  const heading = await page.locator("#job-detail-title").boundingBox();
  assert.ok(heading.y > 105 && heading.y < 700, JSON.stringify(heading));
  assert.equal(await page.locator(".job-reader-header").evaluate(header => {
    const score = header.querySelector("#match-score");
    return header.scrollWidth <= header.clientWidth && score.scrollHeight <= score.clientHeight;
  }), true);
  await page.locator("#job-back-to-list").click();
  await page.waitForFunction(() => document.activeElement.dataset.jobId === "job-15", undefined, { timeout: 1300 });
  assert.equal(await page.locator("#job-search-query").inputValue(), "Company");
  const active = await card.boundingBox();
  assert.ok(active.y > 105 && active.y + active.height <= 800, JSON.stringify(active));
  assert.equal(await page.locator(".job-detail-secondary-actions").evaluate(actions =>
    actions.scrollWidth <= actions.clientWidth), true);
});

async function applicationFixture(t, status = "saved", options = {}) {
  const project = (company) => ({
    schemaVersion: 2, updatedAt: "2026-01-01T00:00:00Z", careerLibraryMigrationVersion: 1,
    jobs: ["first", "second"].map(id => ({
      id, company, status, title: "岗位 " + id, location: "杭州",
      description: "岗位职责：负责示例功能，改善日常使用体验。任职要求：熟悉协作与测试。".repeat(8),
    })),
    jobLeads: [{ id: "lead", company, title: "线索" }],
    versions: [], profile: { name: "Example" },
  });
  const page = await fixture(t, { ...options, scoped: true, strictTools: true, projectSnapshots: { a: project("Alpha"), b: project("Beta") } });
  await ready(page);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  return page;
}

for (const action of ["triage", "progress", "delete", "lead", "reset"]) {
  test("late job " + action + " failure cannot replace a second project's jobs or disable its controls", async t => {
    const page = await applicationFixture(t, action === "triage" ? "inbox" : "saved");
    if (action === "progress") {
      await page.locator(".application-disclosure summary").click();
      await page.locator("#application-note").fill("Alpha 待保存备注");
    }
    if (action === "delete") await page.locator("#delete-job").click();
    if (action === "lead") {
      await page.locator("#job-leads-panel summary").click();
      page.once("dialog", dialog => dialog.accept());
    }
    if (action === "reset") {
      await page.locator('.side-nav [data-view-target="materials"]').click();
      await page.locator('[data-data-workspace="sync"]').click();
      await page.locator("#reset-job-hunt-project").click();
    }
    const selectors = {
      triage: "#job-detail-interest", progress: "#update-application", delete: "#confirm-delete-job",
      lead: "[data-remove-job-lead-id]", reset: "#confirm-reset-job-hunt",
    };
    await page.evaluate(() => { window.__fixture.hold = "workspace.writeText"; });
    await page.locator(selectors[action]).click({ timeout: 2500 });
    await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 3000 });
    await page.evaluate(() => {
      window.__fixture.hold = null;
      window.__fixture.switch("b");
    });
    await ready(page);
    await page.locator('.side-nav [data-view-target="dashboard"]').click();
    assert.equal(await page.locator("#job-detail-company").textContent(), "Beta");
    const enabled = await page.locator("#update-application").isEnabled();
    await page.evaluate(async () => {
      window.__fixture.failWrites = true;
      window.__fixture.release();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(await page.locator("#job-detail-company").textContent(), "Beta");
    assert.equal(enabled, true);
    assert.match(await page.locator("#job-lead-list").textContent(), /Beta/u);
    assert.equal(await page.locator("#application-note").inputValue(), "");
    assert.equal(await page.evaluate(() =>
      window.__fixture.calls.filter(c => c.id === "b" && c.method === "workspace.writeText").length), 0);
  });
}

async function refreshResidentJob(page, change) {
  await page.evaluate(change => {
    const host = window.__fixture;
    const root = host.projects.a.files["job-hunt-panel.json"];
    const index = root.jobs.findIndex(job => job.id === "second");
    if (change === "remove") root.jobs.splice(index, 1);
    if (change === "replace") root.jobs[index].title = "同一编号的另一岗位";
    if (change === "link") root.jobResearch = [{ id: "linked", jobId: "second" }];
    root.jobs.reverse();
    root.profile.name = change;
    host.tick();
  }, change);
  await page.waitForFunction(change => document.querySelector("#profile-name").value === change,
    change, { timeout: 2500 });
}

for (const [width, change] of [[320, "remove"], [390, "replace"]]) {
  test("resident job reader disarms Enter when the focused job changes at " + width + "px", async t => {
    const page = await applicationFixture(t, "inbox", { lifecycle: true });
    await page.setViewportSize({ width, height: 640 });
    const search = page.locator("#job-search-query");
    await search.fill("Alpha");
    await page.locator('#job-list [data-job-id="second"]').press("Enter");
    await page.locator("#job-detail-ignore").press("Tab");
    assert.equal(await page.locator("#job-detail-interest:focus").count(), 1);
    await refreshResidentJob(page, "reorder");
    assert.equal(await page.locator("#job-detail-interest:focus").count(), 1);
    await refreshResidentJob(page, change);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#job-search-query:focus").count(), 1);
    assert.equal(await search.inputValue(), "Alpha");
    await inWorkspaceViewport(page, "#job-search-query");
    assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  });
}

test("resident job list follows keyboard focus by ID through reorder and removal", async t => {
  const page = await applicationFixture(t, "inbox", { lifecycle: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.locator('#job-list [data-job-id="first"]').press("Tab");
  const second = '#job-list [data-job-id="second"]';
  assert.equal(await page.locator(second + ":focus").count(), 1);
  await refreshResidentJob(page, "reorder");
  assert.equal(await page.locator(second + ":focus").count(), 1);
  await inWorkspaceViewport(page, second);
  assert.equal(await page.locator("#job-detail-id").textContent(), "first");
  await refreshResidentJob(page, "remove");
  assert.equal(await page.locator("#job-search-query:focus").count(), 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

for (const change of ["replace", "link"]) {
  test("resident job confirmation blocks a stale delete after CLI " + change, async t => {
    const page = await applicationFixture(t, "saved", { lifecycle: true });
    await page.setViewportSize({ width: 390, height: 640 });
    await page.locator('#job-list [data-job-id="second"]').press("Enter");
    await page.locator("#delete-job").press("Enter");
    const confirm = page.locator("#confirm-delete-job");
    await confirm.focus();
    await refreshResidentJob(page, "reorder");
    assert.equal(await confirm.isEnabled(), true);
    await refreshResidentJob(page, change);
    await page.keyboard.press("Enter");
    assert.equal(await confirm.isDisabled(), true);
    assert.match(await page.locator("#delete-job-impact-summary:focus").textContent({ timeout: 1500 }), /重新核对/);
    await page.keyboard.press("Escape");
    await page.locator("#delete-job").press("Enter");
    assert.equal(await confirm.isEnabled(), true);
    assert.match(await page.locator(change === "replace" ? "#delete-job-target" : "#delete-job-impact-summary").textContent(),
      change === "replace" ? /另一岗位/ : /1 份公司情报/);
    assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  });
}

for (const change of ["replace report", "move reports", "rebind set", "reorder"]) {
  test("resident job deletion checks linked records with unchanged counts on " + change, async t => {
    const page = await applicationFixture(t, "saved", { lifecycle: true });
    await page.setViewportSize({ width: 390, height: 640 });
    await page.evaluate(() => {
      const host = window.__fixture;
      const root = host.projects.a.files["job-hunt-panel.json"];
      root.jobs.push({ ...root.jobs[0], id: "third", title: "岗位 third" });
      root.jobResearch = [{ id: "r1", jobId: "first" }, { id: "r2", jobId: "second" }, { id: "r3", jobId: "second" }];
      root.interviewSets = [{ id: "joint", jobIds: ["second", "first"], sourceMode: "aggregate", title: "联合题单" }];
      root.mockInterviewSessions = [
        { id: "timed", interviewSetId: "", status: "in_progress" },
        { id: "joined", interviewSetId: "joint", status: "in_progress" },
      ];
      root.profile.name = "准备删除";
      host.tick();
    });
    await page.waitForFunction(() => document.querySelector("#profile-name").value === "准备删除", undefined, { timeout: 2500 });
    await page.locator('#job-list [data-job-id="second"]').press("Enter");
    await page.locator("#delete-job").press("Enter");
    const confirm = page.locator("#confirm-delete-job");
    await confirm.focus();
    assert.match(await page.locator("#delete-job-impact-summary").textContent(), /2 份公司情报.*1 套联合题单/);
    await page.evaluate(change => {
      const host = window.__fixture;
      const root = host.projects.a.files["job-hunt-panel.json"];
      if (change === "replace report") root.jobResearch[1].id = "new-report";
      if (change === "move reports") {
        root.jobResearch[1].jobId = "first";
        root.jobResearch[0].jobId = "second";
      }
      if (change === "rebind set") root.interviewSets[0].jobIds = ["second", "third"];
      root.jobResearch.reverse();
      root.interviewSets[0].jobIds.reverse();
      root.profile.name = change;
      host.tick();
    }, change);
    await page.waitForFunction(change => document.querySelector("#profile-name").value === change, change, { timeout: 2500 });
    await page.keyboard.press("Enter");
    if (change !== "reorder") {
      assert.equal(await confirm.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
      return;
    }
    await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jobs.length === 2,
      undefined, { timeout: 2500 });
    const saved = await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"]);
    assert.deepEqual(saved.jobResearch.map(r => r.id), ["r1"]);
    assert.deepEqual(saved.interviewSets[0].jobIds, ["first"]);
    assert.deepEqual(saved.mockInterviewSessions.map(s => s.id).sort(), ["joined", "timed"]);
  });
}

test("interrupted Space and pointer releases cannot delete a job after the panel hides", async t => {
  const page = await applicationFixture(t, "saved", { lifecycle: true, hostContext: { visible: true } });
  await page.locator("#delete-job").press("Enter");
  const confirm = page.locator("#confirm-delete-job");
  const dialog = page.locator("#delete-job-dialog");
  await confirm.focus();
  await page.keyboard.down("Space");
  await page.evaluate(() => window.__fixture.setVisible(false));
  await page.keyboard.up("Space");
  assert.equal(await dialog.isVisible(), true);
  await page.evaluate(() => window.__fixture.setVisible(true));
  await confirm.hover();
  await page.mouse.down();
  await page.evaluate(() => {
    window.__fixture.setVisible(false);
    window.__fixture.setVisible(true);
  });
  await page.mouse.up();
  assert.equal(await dialog.isVisible(), true);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);

  // Repeated visible snapshots do not interrupt a new, deliberate confirmation.
  await page.mouse.down();
  await page.evaluate(() => window.__fixture.setVisible(true));
  await page.mouse.up();
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jobs.length === 1,
    undefined, { timeout: 2500 });
  assert.deepEqual(await page.evaluate(() => window.__fixture.calls.filter(c =>
    c.method === "workspace.writeText").map(c => c.id)), ["a"]);
});

test("a held Session button cannot finish in the host input or after the panel resumes", async t => {
  const host = await fixture(t, { embedded: true, scoped: true, lifecycle: true, hostContext: { visible: true } });
  await host.locator("iframe").evaluate(frame => { frame.width = 320; });
  const panel = host.frame({ name: "panel" });
  await ready(panel);
  await panel.locator("#open-session-bridge").press("Enter");
  const input = panel.locator("#session-instruction");
  const send = panel.locator("#send-session-instruction");
  await input.fill("只留在本项目的草稿");
  await send.evaluate(button => {
    window.__fixture.sendClicks = 0;
    button.addEventListener("click", event => {
      event.stopImmediatePropagation();
      window.__fixture.sendClicks++;
    }, { capture: true });
  });
  const clicks = () => panel.evaluate(() => window.__fixture.sendClicks);
  await send.hover();
  await host.mouse.down();
  await host.locator("#host-input").focus();
  await host.mouse.up();
  assert.equal(await clicks(), 0);
  assert.equal(await host.locator("#host-input:focus").count(), 1);
  await send.focus();
  await host.keyboard.down("Space");
  await panel.evaluate(() => { window.__fixture.setVisible(false); window.__fixture.setVisible(true); });
  await host.keyboard.up("Space");
  assert.equal(await clicks(), 0);
  assert.equal(await input.inputValue(), "只留在本项目的草稿");
  await host.keyboard.down("Enter");
  assert.equal(await clicks(), 1);
  await panel.evaluate(() => { window.__fixture.setVisible(false); window.__fixture.setVisible(true); });
  await host.keyboard.down("Enter"); // OS repeat spanning a tab switch
  await host.keyboard.up("Enter");
  assert.equal(await clicks(), 1);
  await send.press("Space");
  await send.click();
  await input.press("Control+Enter");
  assert.equal(await clicks(), 4);
  assert.equal(await panel.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "agent.submitPrompt"].includes(c.method))), false);
});

test("switching projects closes the pending job deletion even if both projects use the same job ID", async t => {
  const page = await applicationFixture(t);
  await page.locator("#delete-job").click();
  assert.equal(await page.locator("#delete-job-dialog").isVisible(), true);
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  assert.equal(await page.locator("#delete-job-dialog").isVisible(), false);
});

for (const committed of [false, true]) {
  test("late application tool " + (committed ? "success" : "failure") + " cannot roll back a re-opened project", async t => {
    const page = await applicationFixture(t);
    await page.evaluate(committed => {
      if (committed) window.__fixture.holdRootAck = true;
      else window.__fixture.hold = "workspace.writeText";
      window.__jobSave = window.__fixture.tools.update_application_progress({
        job_id: "first", status: "applied", note: "Alpha 已投递",
      }).then(() => "unexpected success", error => error.code || error.message);
    }, committed);
    await page.waitForFunction(committed => Boolean(committed ? window.__fixture.releaseRootAck : window.__fixture.release),
      committed, { timeout: 3000 });
    await page.evaluate(() => {
      window.__fixture.hold = null;
      window.__fixture.switch("b");
    });
    await ready(page);
    await page.evaluate(committed => {
      if (!committed) window.__fixture.projects.a.files["job-hunt-panel.json"].jobs[0].status = "interviewing";
      window.__fixture.switch("a");
    }, committed);
    await ready(page);
    await page.locator('.side-nav [data-view-target="dashboard"]').click();
    const status = page.locator("#job-detail-status");
    const expected = committed ? "已投递" : "面试中";
    assert.equal(await status.textContent(), expected);
    assert.equal(await page.evaluate(committed => {
      if (committed) window.__fixture.releaseRootAck();
      else {
        window.__fixture.failWrites = true;
        window.__fixture.release();
      }
      return window.__jobSave;
    }, committed), "PROJECT_CHANGED");
    assert.equal(await status.textContent(), expected);
    assert.equal(await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jobs[0].status),
      committed ? "applied" : "interviewing");
    assert.equal(await page.evaluate(() =>
      window.__fixture.calls.filter(c => c.id === "b" && c.method === "workspace.writeText").length), 0);
  });
}

test("application edits survive job filtering and failed saves until explicitly saved", async t => {
  const page = await applicationFixture(t);
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  const action = page.locator("#application-next-action");
  const date = page.locator("#application-next-action-at");
  const stage = page.locator("#application-stage");
  const save = page.locator("#update-application");
  await stage.selectOption("applied");
  await action.fill("跟进岗位一");
  await date.fill("2027-01-15");
  await note.fill("仅在当前页面保留的备注");
  assert.equal(await page.locator("#application-draft").isVisible(), true);
  await page.locator("#job-search-query").fill("second");
  assert.equal(await note.inputValue(), "");
  assert.equal(await page.locator("#application-draft").isVisible(), false);
  await note.fill("岗位二的独立备注");
  await page.locator("#job-search-query").fill("first");
  assert.equal(await note.inputValue(), "仅在当前页面保留的备注");
  assert.equal(await stage.inputValue(), "applied");
  assert.equal(await date.inputValue(), "2027-01-15");
  assert.equal(await action.inputValue(), "跟进岗位一");
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length), 0);
  await page.evaluate(() => { window.__fixture.failWrites = true; });
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled);
  assert.equal(await note.inputValue(), "仅在当前页面保留的备注");
  assert.equal(await page.locator("#job-detail-status").textContent(), "感兴趣");
  await page.evaluate(() => { window.__fixture.failWrites = false; });
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled);
  assert.equal(await note.inputValue(), "");
  assert.equal(await page.locator("#job-detail-status").textContent(), "已投递");
  assert.match(await page.locator("#application-history").textContent(), /仅在当前页面保留的备注/u);
  assert.equal(await page.locator("#application-draft").isVisible(), false);
  await page.locator("#job-search-query").fill("second");
  assert.equal(await note.inputValue(), "岗位二的独立备注");
  assert.equal(await page.evaluate(() => JSON.stringify(window.__fixture.projects).includes("岗位二的独立备注")), false);
});

test("a pending application stage save keeps the filtered selection through sorting and navigation", async t => {
  const page = await applicationFixture(t, "applied");
  await page.locator("#job-search-query").fill("已投递");
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  await note.fill("仅第一条的未保存备注");
  await page.locator("#application-stage").selectOption("interviewing");
  await page.evaluate(() => { window.__fixture.hold = "workspace.writeText"; });
  await page.locator("#update-application").click();
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.locator("#job-sort").selectOption("company");
  assert.equal(await page.locator("#job-list .job-card.active").getAttribute("data-job-id"), "first");
  for (const view of ["resumes", "dashboard"]) await page.locator(`.side-nav [data-view-target="${view}"]`).click();
  assert.equal(await page.locator("#job-detail-id").textContent(), "first");
  assert.equal(await note.inputValue(), "仅第一条的未保存备注");
  await page.evaluate(() => {
    const host = window.__fixture;
    host.hold = null;
    host.failWrites = true;
    host.release();
  });
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled, undefined, { timeout: 2500 });
  assert.equal(await page.locator("#job-detail-id").textContent(), "first");
  assert.equal(await note.inputValue(), "仅第一条的未保存备注");
});

test("application edits keep untouched fields current and are discarded on request or project switch", async t => {
  const page = await applicationFixture(t);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  const draft = page.locator("#application-draft");
  await note.fill("本页未保存的备注");
  await page.evaluate(() => window.__fixture.tools.update_application_progress({
    job_id: "first", status: "interviewing", next_action: "准备面试",
  }));
  assert.equal(await note.inputValue(), "本页未保存的备注");
  assert.equal(await page.locator("#application-stage").inputValue(), "interviewing");
  assert.equal(await page.locator("#application-next-action").inputValue(), "准备面试");
  assert.equal(await page.locator("#job-detail-content").evaluate(box => box.scrollWidth <= box.clientWidth), true);
  await page.locator("#discard-application-draft").click();
  assert.equal(await note.inputValue(), "");
  assert.equal(await note.evaluate(input => document.activeElement === input), true);
  assert.equal(await draft.isVisible(), false);
  await note.fill("本页未保存的备注");
  for (const id of ["b", "a"]) {
    await page.evaluate(id => window.__fixture.switch(id), id);
    await ready(page);
    await page.locator('.side-nav [data-view-target="dashboard"]').click();
    assert.equal(await note.inputValue(), "");
    assert.equal(await draft.isVisible(), false);
  }
  assert.equal(await page.evaluate(() =>
    JSON.stringify([window.__fixture.projects, window.__fixture.calls, localStorage]).includes("本页未保存的备注")), false);
});

async function externalApplicationChange(page, patch, { hold = false } = {}) {
  await page.evaluate(({ patch, hold }) => {
    const host = window.__fixture;
    if (hold) host.hold = "workspace.info";
    const root = host.projects.a.files["job-hunt-panel.json"];
    Object.assign(root.jobs[0], patch);
    root.profile.name = "CLI 版本";
    window.dispatchEvent(new Event("focus"));
  }, { patch, hold });
  if (hold) {
    await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2000 });
  }
}

async function waitForExternalUpdate(page) {
  await page.waitForFunction(() =>
    document.querySelector("#profile-name").value === "CLI 版本" ||
    !document.querySelector("#project-sync-conflict").hidden, undefined, { timeout: 2500 });
}

test("live project refresh keeps per-job notes alongside new CLI progress and respects the current filter", async t => {
  const page = await applicationFixture(t);
  await page.locator("#job-status-filter").selectOption("saved");
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  await note.fill("未发送的第一条");
  await externalApplicationChange(page, { status: "interviewing", application: { nextAction: "CLI 的下一步" } });
  await waitForExternalUpdate(page);
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), false);
  assert.equal(await page.locator("#job-status-filter").inputValue(), "saved");
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 second");
  assert.equal(await page.locator("#job-search-query:focus").count(), 1);
  assert.equal(await note.inputValue(), "");
  await page.locator("#job-status-filter").selectOption("interviewing");
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 first");
  assert.equal(await note.inputValue(), "未发送的第一条");
  assert.equal(await page.locator("#application-next-action").inputValue(), "CLI 的下一步");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  await page.locator("#update-application").click();
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled);
  const saved = await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"]);
  assert.equal(saved.profile.name, "CLI 版本");
  assert.equal(saved.jobs[0].status, "interviewing");
  assert.equal(saved.jobs[0].application.nextAction, "CLI 的下一步");
  assert.equal(saved.jobs[0].application.history[0].note, "未发送的第一条");
});

test("live project refresh uses the filters and selection made while the CLI snapshot was loading", async t => {
  const page = await applicationFixture(t);
  await externalApplicationChange(page, { location: "深圳" }, { hold: true });
  await page.locator("#job-status-filter").selectOption("saved");
  await page.locator("#job-search-query").fill("second");
  await page.locator("#job-sort").selectOption("company");
  await page.locator(".application-disclosure summary").click();
  await page.locator("#application-note").fill("第二条备注");
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  await waitForExternalUpdate(page);
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), false);
  assert.equal(await page.locator("#profile-name").inputValue(), "CLI 版本");
  assert.equal(await page.locator("#job-status-filter").inputValue(), "saved");
  assert.equal(await page.locator("#job-search-query").inputValue(), "second");
  assert.equal(await page.locator("#job-sort").inputValue(), "company");
  assert.equal(await page.locator("#job-detail-title").textContent(), "岗位 second");
  assert.equal(await page.locator("#application-note").inputValue(), "第二条备注");
});

test("live project conflict protects both competing actions and opens the visible sync details", async t => {
  const page = await applicationFixture(t);
  await page.locator(".application-disclosure summary").click();
  const action = page.locator("#application-next-action");
  await action.fill("本地跟进");
  await externalApplicationChange(page, { application: { nextAction: "CLI 跟进" } });
  await waitForExternalUpdate(page);
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), true);
  assert.match(await page.locator("#project-sync-conflict-detail").textContent(), /投递/u);
  assert.equal(await action.inputValue(), "本地跟进");
  await page.locator("#review-project-conflict").click();
  assert.equal(await page.locator("#project-details").isVisible(), true);
  assert.equal(await page.locator("#project-snapshot-error").isVisible(), true);
  await page.locator("#save-project-snapshot").click();
  assert.match(await page.locator("#toast").textContent(), /外部内容已更新/u);
  assert.match(await page.locator("#project-sync-conflict-detail").textContent(), /投递/u);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  page.once("dialog", d => d.dismiss());
  await page.locator("#reload-project-conflict").click();
  assert.equal(await action.inputValue(), "本地跟进");
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), true);
  page.once("dialog", d => d.accept());
  await page.locator("#reload-project-conflict").click();
  await page.locator("#project-sync-conflict").waitFor({ state: "hidden", timeout: 2500 });
  assert.equal(await action.inputValue(), "CLI 跟进");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("live project conflict remains recoverable after a failed forced reload", async t => {
  const page = await fixture(t, { scoped: true });
  await ready(page);
  await page.locator("#career-add").click();
  const title = page.locator('[data-career-field="title"]');
  await title.fill("当前页面的独立输入");
  await page.evaluate(() => {
    window.__fixture.projects.a.files["job-hunt-panel.json"].profile.name = "CLI 版本";
    window.dispatchEvent(new Event("focus"));
  });
  await waitForExternalUpdate(page);
  const banner = page.locator("#project-sync-conflict");
  const bounds = await banner.boundingBox();
  assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize().height, JSON.stringify(bounds));
  await page.evaluate(() => {
    const files = window.__fixture.projects.a.files;
    window.__goodFile = files["job-hunt-panel.json"];
    files["job-hunt-panel.json"] = "{broken";
  });
  page.once("dialog", d => d.accept());
  await page.locator("#reload-project-conflict").click();
  await page.waitForFunction(() => document.querySelector("#project-snapshot-error").textContent.includes("读取"),
    undefined, { timeout: 2500 });
  assert.equal(await banner.isVisible(), true);
  assert.equal(await title.inputValue(), "当前页面的独立输入");
  await page.evaluate(() => { window.__fixture.projects.a.files["job-hunt-panel.json"] = window.__goodFile; });
  page.once("dialog", d => d.accept());
  await page.locator("#reload-project-conflict").click();
  await banner.waitFor({ state: "hidden", timeout: 2500 });
  assert.equal(await page.locator("#profile-name").inputValue(), "CLI 版本");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("live project reload does not apply an earlier discard decision to typing during the read", async t => {
  const page = await applicationFixture(t);
  await page.locator(".application-disclosure summary").click();
  await page.locator("#application-next-action").fill("本地跟进");
  await externalApplicationChange(page, { application: { nextAction: "外部跟进" } });
  await waitForExternalUpdate(page);
  const reload = page.locator("#reload-project-conflict");
  await page.evaluate(() => { window.__fixture.hold = "workspace.info"; });
  page.once("dialog", d => d.accept());
  await reload.click();
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  assert.equal(await reload.isEnabled(), false);
  await page.locator("#application-note").fill("读取期间的新输入");
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  await page.waitForFunction(() => !document.querySelector("#reload-project-conflict").disabled);
  assert.match(await page.locator("#project-sync-conflict-detail").textContent(), /新的编辑/u);
  assert.equal(await page.locator("#application-note").inputValue(), "读取期间的新输入");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

for (const replacement of ["removed job", "reused ID", "restored project"]) {
  test("live project refresh protects unsaved notes after external changes — " + replacement, async t => {
    const page = await applicationFixture(t);
    await page.locator(".application-disclosure summary").click();
    await page.locator("#application-note").fill("仅属于原岗位");
    await page.evaluate(mode => {
      const file = window.__fixture.projects.a.files["job-hunt-panel.json"];
      if (mode === "removed job") file.jobs.shift();
      if (mode === "reused ID") file.jobs[0].company = "New company";
      if (mode === "restored project") file.snapshotRestoreId = "g-" + "2".repeat(32);
      file.profile.name = "CLI 版本";
      window.dispatchEvent(new Event("focus"));
    }, replacement);
    await waitForExternalUpdate(page);
    assert.equal(await page.locator("#project-sync-conflict").isVisible(), true);
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await page.locator("#update-application").click();
    assert.match(await page.locator("#project-sync-conflict-detail").textContent(), /投递/u);
    assert.equal(await page.locator("#application-note").inputValue(), "仅属于原岗位");
    assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  });
}

test("live project reload keeps an unsynced resume recoverable until a valid replacement is ready", async t => {
  const page = await fixture(t, { scoped: true });
  await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-mode="edit"]').click();
  await page.locator("#resume-editor").fill("# 未同步的简历");
  await page.evaluate(() => {
    const root = window.__fixture.projects.a.files["job-hunt-panel.json"];
    root.resume.markdown = "# CLI 的简历";
    window.dispatchEvent(new Event("focus"));
  });
  const banner = page.locator("#project-sync-conflict");
  await banner.waitFor({ state: "visible", timeout: 2500 });
  await page.evaluate(() => {
    const files = window.__fixture.projects.a.files;
    window.__validResumeFile = files["job-hunt-panel.json"];
    delete files["job-hunt-panel.json"];
  });
  page.once("dialog", d => d.accept());
  await page.locator("#reload-project-conflict").click();
  await page.waitForFunction(() => document.querySelector("#project-snapshot-error").textContent.includes("读取"),
    undefined, { timeout: 2500 });
  assert.equal(await banner.isVisible(), true);
  assert.equal(await page.locator("#resume-editor").inputValue(), "# 未同步的简历");
  assert.equal((await backup(page)).current.drafts.resumeDraft.markdown, "# 未同步的简历");
  await page.evaluate(() => { window.__fixture.projects.a.files["job-hunt-panel.json"] = window.__validResumeFile; });
  page.once("dialog", d => d.accept());
  await page.locator("#reload-project-conflict").click();
  await banner.waitFor({ state: "hidden", timeout: 2500 });
  assert.equal(await page.locator("#resume-editor").inputValue(), "# CLI 的简历");
  assert.equal((await backup(page)).current.drafts.resumeDraft.markdown, "");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("live project refresh does not accept a corrupt jobs field as an empty job pool", async t => {
  const page = await applicationFixture(t);
  await page.evaluate(() => {
    const root = window.__fixture.projects.a.files["job-hunt-panel.json"];
    root.jobs = "partial output";
    root.profile.name = "CLI 版本";
    window.dispatchEvent(new Event("focus"));
  });
  await waitForExternalUpdate(page);
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), true);
  assert.equal(await page.locator("#job-list .job-card").count(), 2);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("idle project switches keep distinct drafts without accumulating duplicate recovery copies", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, pdfTasks: true, audioTasks: true });
  await ready(page);
  const change = async id => {
    await page.evaluate(id => window.__fixture.switch(id), id);
    await ready(page);
  };
  const records = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("job-hunt-critical-drafts-v2:")).length);
  for (let i = 0; i < 10; i++) await change(i % 2 ? "a" : "b");
  assert.equal(await records(), 0);
  const saved = await backup(page);
  assert.equal(saved.detached.length, 2);
  assert.deepEqual(saved.detached.map(item => item.drafts.interviewDraft.answer).sort(), ["draft-a", "draft-b"]);
  const counts = await page.evaluate(() => {
    const host = window.__fixture;
    return [host.listenerCount(), host.watchCount(), host.pollCount(),
      host.calls.filter(call => call.method === "tasks.list").length,
      host.calls.filter(call => call.method === "workspace.writeText" ||
        call.method === "storage.compareAndSet" && call.params.key !== "job-hunt-draft-owner-v1").length];
  });
  assert.deepEqual(counts, [1, 1, 0, 11, 0]);
  // Switch back before project B's first read finishes. This visit must not
  // manufacture an empty draft or shadow a write from another window.
  await page.evaluate(() => { window.__fixture.hold = "workspace.readText"; window.__fixture.switch("b"); });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2000 });
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch("a"); window.__fixture.release(); });
  await ready(page);
  assert.equal(await records(), 0);
  await page.locator("#career-add").click();
  await page.locator('[data-career-field="title"]').fill("Example new draft");
  for (const id of ["b", "a", "b", "a"]) await change(id);
  assert.equal(await records(), 1);
  assert.equal(await page.locator('[data-career-field="title"]').inputValue(), "Example new draft");
  assert.equal((await backup(page)).detached.length, 3);
});

test("idle task polling shares one project list and suspends across hide, cache and context changes", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, pdfTasks: true, audioTasks: true, runningTasks: true });
  await ready(page);
  const counts = () => page.evaluate(() => {
    const host = window.__fixture;
    return [host.watchCount(), host.pollCount(), host.calls.filter(c => c.method === "tasks.list").length];
  });
  assert.deepEqual(await counts(), [1, 1, 1]);
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => {
      const host = window.__fixture;
      host.hide(true);
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      host.hide(false);
      window.dispatchEvent(new Event("focus"));
      host.poll();
    });
    assert.deepEqual(await counts(), [0, 0, 1 + i]);
    await page.evaluate(() => {
      const host = window.__fixture;
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      window.dispatchEvent(new Event("focus"));
      host.poll();
    });
    assert.deepEqual(await counts(), [1, 1, 2 + i]);
  }
  await page.evaluate(() => { window.__fixture.hide(true); window.__fixture.switch("b"); });
  await ready(page);
  assert.deepEqual(await counts(), [0, 0, 5]);
  await page.evaluate(() => window.__fixture.hide(false));
  assert.deepEqual(await counts(), [1, 1, 6]);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })));
  assert.deepEqual(await counts(), [0, 0, 6]);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => ["workspace.writeText", "tasks.start",
    "tasks.cancel", "tasks.retry", "credentials.connections.list", "resources.open"].includes(c.method))), false);
});

test("idle task polling abandons a late list before fetching receipts and catches up exactly once on return", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, pdfTasks: true, audioTasks: true, runningTasks: true });
  await ready(page);
  await page.evaluate(() => {
    const host = window.__fixture;
    const { audio, pdf } = host.projects.a.tasks;
    audio.status = "cancelled";
    pdf.status = "succeeded"; pdf.completedAt = 1000;
    const sha256 = "a".repeat(64), assetId = "asset-" + sha256;
    pdf.result = { artifacts: [{ role: "pdf", bytes: 321, sha256, assetId, mimeType: "application/pdf", asset: { id: assetId } }] };
    host.hold = "tasks.list";
    host.poll();
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2000 });
  const counts = () => page.evaluate(() => {
    const host = window.__fixture;
    return [host.pollCount(), ...["tasks.list", "tasks.get", "workspace.writeText"].map(method => host.calls.filter(c =>
      c.method === method && (method !== "workspace.writeText" || c.params.path === "job-hunt-panel.json")).length)];
  });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.hide(true); host.hold = null; host.release();
  });
  assert.deepEqual(await counts(), [0, 2, 2, 0]);
  await page.evaluate(() => { window.__fixture.hide(false); window.dispatchEvent(new Event("focus")); });
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].resume.pdfExports?.length === 1,
    undefined, { timeout: 2500 });
  assert.deepEqual(await counts(), [0, 3, 4, 1]);
});

test("idle task polling does not replay a failed PDF receipt until a manual retry", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, pdfTasks: true, audioTasks: true, runningTasks: true });
  await ready(page);
  await page.evaluate(() => {
    const host = window.__fixture;
    const jobs = host.projects.a.tasks;
    const sha256 = "b".repeat(64), assetId = "asset-" + sha256;
    jobs.finished = { ...structuredClone(jobs.pdf), id: "finished", status: "succeeded", completedAt: 2000,
      result: { artifacts: [{ role: "pdf", bytes: 321, sha256, assetId, mimeType: "application/pdf", asset: { id: assetId } }] } };
    host.failWrites = true;
    host.poll();
  });
  const status = page.locator('.resume-pdf-tasks [role="status"]');
  await page.waitForFunction(() => document.querySelector('.resume-pdf-tasks [role="status"]').textContent.includes("失败"),
    undefined, { timeout: 2000 });
  await page.evaluate(() => { window.__fixture.failWrites = false; });
  for (let i = 0; i < 3; i++) await page.evaluate(() => window.__fixture.poll());
  const writes = () => page.evaluate(() => window.__fixture.calls.filter(c =>
    c.method === "workspace.writeText" && c.params.path === "job-hunt-panel.json").length);
  assert.equal(await writes(), 1);
  assert.match(await status.textContent(), /失败/);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-workspace="files"]').click();
  await page.locator(".resume-pdf-tasks").getByRole("button", { name: "刷新任务" }).click();
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].resume.pdfExports?.length === 1,
    undefined, { timeout: 2500 });
  assert.equal(await writes(), 2);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "tasks.retry")), false);
});

async function recordEditorFixture(t, kind) {
  const project = name => ({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, jobs: [], profile: { name },
    resume: { versionId: "current", title: name + "当前", kind: "base", markdown: "# " + name },
    versions: ["one", "two"].map(versionId => ({
      versionId, title: name + "版本 " + versionId, kind: "base", markdown: "# 示例 " + versionId,
    })),
    questionBank: ["one", "two"].map(id => ({
      id, question: name + "项目 " + id + " 的问题应当怎样回答？", status: "inbox", notes: name + "笔记",
      category: "技术", competency: "沟通", sourceRefs: ["user:fixture"],
    })),
  });
  const page = await fixture(t, { scoped: true, lifecycle: true, projectSnapshots: { a: project("甲"), b: project("乙") } });
  const question = kind === "question";
  const openList = async () => {
    await ready(page);
    await page.locator(question ? '.side-nav [data-view-target="interviews"]' : '.side-nav [data-view-target="resumes"]').click();
    await page.locator(question ? '[data-interview-workspace="bank"]' : '[data-resume-workspace="versions"]').click();
  };
  const refresh = async change => {
    await page.evaluate(({ question, change }) => {
      const host = window.__fixture;
      host.setVisible(false);
      const root = host.projects.a.files["job-hunt-panel.json"];
      const records = question ? root.questionBank : root.versions;
      if (change === "reorder") records.reverse();
      const index = records.findIndex(item => (question ? item.id : item.versionId) === "one");
      if (change === "remove") records.splice(index, 1);
      if (change === "rename") records[index][question ? "question" : "title"] = "其他窗口更新后的记录";
      root.profile.name = change;
      host.setVisible(true);
    }, { question, change });
    await page.waitForFunction(change => document.querySelector("#profile-name").value === change, change, { timeout: 2500 });
  };
  await page.setViewportSize({ width: 375, height: 720 });
  await openList();
  return {
    page, openList, refresh,
    search: page.locator(question ? "#question-bank-search" : "#resume-version-search"),
    action: page.locator(question ? '[data-edit-bank-question-id="one"]' : '[data-delete-resume-version-id="one"]'),
    confirm: page.locator(question ? '#question-bank-form button[value="save"]' : "#confirm-delete-resume-version"),
    writes: () => page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").map(c => c.id)),
  };
}

for (const kind of ["question", "resume"]) {
  test("resident " + kind + " list keeps keyboard focus by ID and returns to search on removal", async t => {
    const { action, search, refresh, writes } = await recordEditorFixture(t, kind);
    await action.focus();
    await refresh("reorder");
    assert.ok(await action.evaluate(button => document.activeElement === button));
    await search.fill("one");
    await action.focus();
    await refresh("remove");
    assert.equal(await search.inputValue(), "one");
    assert.equal(await action.count(), 0);
    assert.ok(await search.evaluate(input => document.activeElement === input));
    assert.deepEqual(await writes(), []);
  });

  for (const change of ["rename", "remove", "switch"]) {
    test("resident " + kind + " dialog blocks stale confirmation after " + change, async t => {
      const { page, action, confirm, refresh, writes } = await recordEditorFixture(t, kind);
      await action.click();
      const notes = page.locator("#question-bank-notes");
      if (kind === "question") await notes.fill("本地输入仍在编辑");
      if (change === "switch") {
        await page.evaluate(() => window.__fixture.switch("b"));
        await ready(page);
        assert.equal(await page.locator("dialog[open]").count(), 0);
      } else {
        await refresh(change);
        assert.equal(await confirm.isDisabled(), true);
        if (kind === "question") {
          assert.equal(await notes.inputValue(), "本地输入仍在编辑");
          assert.ok(await notes.evaluate(input => document.activeElement === input));
          assert.equal(await page.locator('#question-bank-form button[value="practice"]').isDisabled(), true);
          assert.match(await page.locator("#question-bank-dialog-title").textContent(), /修改|删除/);
        } else assert.match(await page.locator("#delete-resume-version-impact").textContent(), /变化|其他窗口删除/);
      }
      // Neither Enter nor a delayed confirmation may bypass a disabled or closed dialog.
      if (kind === "question") await page.locator("#question-bank-form").evaluate(form => form.requestSubmit());
      else await confirm.dispatchEvent("click");
      assert.deepEqual(await writes(), []);
      if (change !== "switch") assert.equal(await page.locator("dialog[open]").count(), 1);
    });
  }
}

test("resident question edit saves only the original ID after an unrelated reorder", async t => {
  const { page, action, confirm, refresh, writes } = await recordEditorFixture(t, "question");
  await action.click();
  await page.locator("#question-bank-notes").fill("只属于第一道题");
  await refresh("reorder");
  await confirm.click({ timeout: 1800 });
  await page.locator("#question-bank-dialog").waitFor({ state: "hidden", timeout: 2500 });
  assert.deepEqual(await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"]
    .questionBank.map(item => [item.id, item.notes])), [["two", "甲笔记"], ["one", "只属于第一道题"]]);
  assert.deepEqual(await writes(), ["a"]);
});

for (const kind of ["question", "resume", "restore", "practice", "mastery"]) {
  test("resident " + kind + " ignores a late save failure after a project switch", async t => {
    const bank = ["question", "practice", "mastery"].includes(kind);
    const { page, openList, action, confirm, writes } = await recordEditorFixture(t, bank ? "question" : "resume");
    const direct = {
      restore: '[data-open-resume-version-id="one"]',
      practice: '[data-practice-bank-question-id="one"]',
      mastery: '[data-toggle-bank-mastery-id="one"]',
    }[kind];
    if (!direct) await action.click();
    if (kind === "question") await page.locator("#question-bank-notes").fill("旧项目编辑");
    await page.evaluate(() => { window.__fixture.hold = "workspace.writeText"; });
    await (direct ? page.locator(direct) : confirm).click();
    await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
    await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.switch("b"); });
    await ready(page);
    assert.equal(await page.locator("dialog[open]").count(), 0);
    await openList();
    await page.evaluate(async () => {
      window.__fixture.failWrites = true;
      window.__fixture.release();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const titles = await page.locator(bank ? "#question-bank-list h3" : "#resume-version-list h2").allTextContents();
    assert.ok(titles.length && titles.every(title => title.startsWith("乙")), JSON.stringify(titles));
    assert.equal(await action.isEnabled(), true);
    assert.deepEqual(await writes(), ["a"]);
  });
}

// Chromium emits real composing input events via CDP, including an input *before* compositionend.
async function inputMethod(page) {
  const client = await page.context().newCDPSession(page);
  return {
    compose: text => client.send("Input.imeSetComposition", {
      text, selectionStart: text.length, selectionEnd: text.length,
    }),
    commit: text => client.send("Input.insertText", { text }),
    async enter229() {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
      await client.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    },
  };
}

async function cancelOverSelection(ime, field, direction = "backward") {
  const original = await field.inputValue();
  await field.evaluate((input, direction) => input.setSelectionRange(2, 4, direction), direction);
  await ime.compose("pinyin");
  await ime.compose("pin");
  assert.equal(await field.inputValue(), original.slice(0, 2) + "pin" + original.slice(4));
  await ime.compose("");
  const restored = await field.evaluate(input =>
    [input.value, input.selectionStart, input.selectionEnd, input.selectionDirection]);
  assert.deepEqual(restored, [original, 2, 4, direction]);
}

test("desktop searches and strict tools preserve complete Unicode IDs without clipping pasted text", async t => {
  const ascii = "job-" + "a".repeat(96);
  const prefix = "job-" + "😺".repeat(48);
  const full = prefix + "😺".repeat(48);
  const ids = [ascii, prefix, full, 'job-"甲"'];
  const project = {
    schemaVersion: 2, careerLibraryMigrationVersion: 1,
    jobs: ids.map((id, i) => ({
      id, company: "示例" + i, title: "岗位" + i, status: "saved", location: "模拟地",
      description: "岗位职责：负责示例功能。任职要求：协作与测试。".repeat(12) + "PRIVATE_" + i,
    })),
    versions: ids.map((versionId, i) => ({ versionId, kind: "base", title: "简历" + i, markdown: "# PRIVATE_" + i })),
  };
  const page = await fixture(t, { scoped: true, strictTools: true, projectSnapshots: { a: project } });
  await ready(page);
  await page.setViewportSize({ width: 320, height: 660 });
  for (const scope of ["job", "resume"]) {
    const job = scope === "job";
    await page.locator(job ? '.side-nav [data-view-target="dashboard"]' : '.side-nav [data-view-target="resumes"]').click();
    if (!job) await page.locator('[data-resume-workspace="versions"]').click();
    const input = page.locator(job ? "#job-search-query" : "#resume-version-search");
    const read = id => page.evaluate(args => window.__fixture.tools.get_job_search_context(args), { scope, [scope + "_id"]: id });
    for (const id of [" ".repeat(20) + ascii + "x", prefix + "错号", full + "尾", JSON.stringify(ids[3])]) {
      await input.fill("");
      await page.keyboard.insertText(id);
      await input.press("Enter");
      assert.equal(await input.inputValue(), id);
      assert.equal(await input.evaluate(el => document.activeElement === el), true);
      await assert.rejects(read(id), /100|未找到/);
    }
    for (const [i, id] of ids.entries()) {
      await input.fill("");
      await page.keyboard.insertText(id);
      await input.press("Enter");
      const target = page.locator(job ? "#job-detail-title:focus" : ".resume-version-card:focus");
      assert.ok((await target.textContent({ timeout: 1500 })).includes((job ? "岗位" : "简历") + i));
      const record = (await read(id))[scope];
      assert.ok((record.description ?? record.markdown).endsWith("PRIVATE_" + i));
    }
  }
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

for (const kind of ["job", "resume"]) test("IME candidate keys preserve the CLI " + kind + " ID lookup", async t => {
  const page = kind === "job" ? await applicationFixture(t) : await fixture(t, { scoped: true });
  await ready(page);
  if (kind === "resume") {
    await page.locator('.side-nav [data-view-target="resumes"]').click();
    await page.locator('[data-resume-workspace="versions"]').click();
  }
  const input = page.locator(kind === "job" ? "#job-search-query" : "#resume-version-search");
  const id = kind === "job" ? "second" : "resume-a";
  const ime = await inputMethod(page);
  await input.fill(id);
  await cancelOverSelection(ime, input, kind === "job" ? "forward" : "backward");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await ime.enter229();
  assert.equal(await input.evaluate(field => document.activeElement === field), true);
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter" });
  await input.dispatchEvent("compositionend");
  assert.equal(await input.evaluate(field => document.activeElement === field), true);
  await ime.compose("zhong");
  for (const key of ["ArrowDown", "ArrowUp", "Escape"]) await page.keyboard.press(key);
  await ime.compose("");
  assert.equal(await input.inputValue(), id);
  await input.press("Enter");
  const target = kind === "job" ? "#job-detail-title" : ".resume-version-card";
  assert.equal(await page.locator(target + ":focus").count(), 1);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("IME confirmation does not submit a career title or replace its recoverable draft with pinyin", async t => {
  const page = await fixture(t, { scoped: true });
  await ready(page);
  await page.locator("#career-add").click();
  await page.locator('[data-career-field="excerpt"]').fill("仅用于测试的材料");
  const title = page.locator('[data-career-field="title"]');
  await title.fill("保留原文内容");
  const ime = await inputMethod(page);
  await cancelOverSelection(ime, title, "forward");
  await ime.compose("zhong");
  await title.press("Enter");
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"]?.careerDraft?.record?.title === "保留原文内容",
    undefined, { timeout: 2500 });
  assert.equal(await title.evaluate(field => document.activeElement === field), true);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("zhong")), false);
  await ime.commit("中");
  await ime.enter229();
  assert.equal(await title.inputValue(), "保留中内容");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  await title.press("Enter");
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].sourceMaterials?.[0]?.title === "保留中内容",
    undefined, { timeout: 2500 });
});

test("IME cancellation restores the selected resume text without writing or replacing another project", async t => {
  const project = markdown => ({
    schemaVersion: 2, updatedAt: "2026-01-01T00:00:00Z", careerLibraryMigrationVersion: 1,
    jobs: [], versions: [], profile: {}, resume: { versionId: "base", kind: "base", title: "示例", markdown },
  });
  const page = await fixture(t, { scoped: true, projectSnapshots: {
    a: project("保留原文内容"), b: project("保留内容"),
  } });
  await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-mode="edit"]').click();
  const editor = page.locator("#resume-editor");
  const ime = await inputMethod(page);
  await editor.focus();
  await cancelOverSelection(ime, editor);
  await page.waitForTimeout(650);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
  await ime.compose("xin");
  await ime.commit("新词");
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].resume.markdown === "保留新词内容",
    undefined, { timeout: 2500 });
  await editor.evaluate(field => field.setSelectionRange(2, 4, "backward"));
  await ime.compose("pin");
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await editor.dispatchEvent("compositionend", { data: "" });
  assert.equal(await editor.inputValue(), "保留内容");
  await page.waitForTimeout(650);
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length), 1);
});

test("IME cancellation retains application notes across filters and still allows explicit deletion", async t => {
  const page = await applicationFixture(t);
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  await note.fill("保留原文内容");
  await cancelOverSelection(await inputMethod(page), note);
  const search = page.locator("#job-search-query");
  await search.fill("second");
  await search.fill("first");
  assert.equal(await note.inputValue(), "保留原文内容");
  await note.focus();
  await note.evaluate(field => field.setSelectionRange(2, 4, "forward"));
  await note.press("Backspace");
  assert.equal(await note.inputValue(), "保留内容");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("IME cancellation makes no resume revision and the final Chinese text saves exactly once", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true });
  await ready(page);
  await page.locator('.side-nav [data-view-target="resumes"]').click();
  await page.locator('[data-resume-mode="edit"]').click();
  const editor = page.locator("#resume-editor");
  await editor.press("End");
  const ime = await inputMethod(page);
  const writes = () => page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length);
  await ime.compose("zhong");
  await page.evaluate(() => {
    window.__fixture.setVisible(false);
    window.__fixture.setVisible(true);
  });
  await page.waitForTimeout(650); // Let both the draft and the 500ms snapshot deadlines pass.
  assert.equal(await editor.inputValue(), "# Resume azhong");
  assert.equal(await writes(), 0);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("zhong")), false);
  await ime.compose("");
  assert.equal(await editor.inputValue(), "# Resume a");
  await page.waitForTimeout(650);
  assert.equal(await writes(), 0);
  await ime.compose("zhong");
  await ime.commit("中");
  await ime.enter229();
  assert.equal(await editor.inputValue(), "# Resume a中");
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].resume.markdown === "# Resume a中",
    undefined, { timeout: 2500 });
  assert.equal(await writes(), 1);
  await editor.press("Enter");
  assert.equal(await editor.inputValue(), "# Resume a中\n");
});

test("IME Enter and Escape keep interview and session drafts open without submitting", async t => {
  const page = await fixture(t, { scoped: true, audioTasks: true });
  await ready(page);
  const ime = await inputMethod(page);
  await page.locator("#open-session-bridge").click();
  await page.evaluate(() => {
    window.__fixture.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      window.__fixture.sendClicks++;
    }, { capture: true });
  });
  const instruction = page.locator("#session-instruction");
  await instruction.fill("保留原文内容");
  await cancelOverSelection(ime, instruction);
  assert.equal(await page.locator("#session-instruction-count").textContent(), "6 / 2000");
  await ime.compose("zhong");
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.__fixture.sendClicks), 0);
  assert.equal(await instruction.isVisible(), true);
  await ime.commit("中");
  await instruction.press("Escape");
  await page.locator('.side-nav [data-view-target="interviews"]').click();
  await page.locator("#quick-practice-interview-question").click();
  const answer = page.locator("#panel-interview-answer");
  await answer.fill("待补充的回答");
  await cancelOverSelection(ime, answer);
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"]?.interviewDraft?.answer === "待补充的回答",
    undefined, { timeout: 2500 });
  await answer.press("End");
  await ime.compose("zhong");
  for (const key of ["Control+Enter", "Enter", "Escape"]) await page.keyboard.press(key);
  assert.equal(await answer.isVisible(), true);
  await ime.commit("中");
  assert.equal(await answer.inputValue(), "待补充的回答中");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "tasks.start", "agent.submitPrompt"].includes(c.method))), false);
});

const preloaded = page => page.waitForFunction(() => document.querySelector(".app-shell").inert &&
  document.querySelector("#draft-storage-status").textContent.includes("已预读"), undefined, { timeout: 3000 });

test("startup preloads the sharded job list and draft with no writes and opens before the revision check finishes", async t => {
  const { root, shards } = prepareProjectSnapshotDocuments({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "预载甲" },
    jobs: Array.from({ length: 4 }, (_, index) => ({
      id: "job-" + index, company: "待处理甲机构", title: "测试工程师", status: "saved", description: "x".repeat(10000),
    })),
  }, {}, { safeBytes: 32768, shardTargetBytes: 16384 });
  assert.ok(shards.length > 1);
  const page = await fixture(t, {
    lifecycle: true, scoped: true, hostContext: { visible: false }, savedView: "dashboard",
    projectSnapshots: { a: root }, projectFiles: { a: Object.fromEntries(shards.map(shard => [shard.path, shard.content])) },
  });
  await preloaded(page);
  assert.equal(await page.locator("#profile-name").inputValue(), "预载甲");
  assert.match(await page.locator("#view-dashboard").textContent(), /待处理甲机构/);
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    const reads = host.calls.map(c => c.method === "storage.getSnapshot" ? c.params.key : c.method);
    host.hold = "workspace.readText";
    host.setVisible(true);
    return [reads.sort(), localStorage.length];
  }), [["job-hunt-draft-owner-v1", "job-hunt-state-v1", "workspace.info", "workspace.list", "workspace.readText",
    ...shards.map(() => "workspace.readText")], 0]);
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  assert.equal(await page.locator(".app-shell").evaluate(el => el.inert), false);
  assert.match(await page.locator("#view-dashboard").textContent(), /待处理甲机构/);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, "draft-a");
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    host.hold = null; host.release();
    return [host.calls.filter(c => c.method === "storage.getSnapshot").length,
      host.calls.filter(c => c.method === "storage.compareAndSet").map(c => c.params.key),
      host.calls.filter(c => c.method === "workspace.info").length, host.listenerCount(), host.watchCount(),
      host.calls.filter(c => c.method === "workspace.readText").map(c => c.params.path)];
  }), [2, ["job-hunt-draft-owner-v1"], 1, 1, 1, ["job-hunt-panel.json", ...shards.map(shard => shard.path), "job-hunt-panel.json"]]);
});

test("a transient preload failure retries once on first display, with no hidden writes", async t => {
  const page = await fixture(t, { lifecycle: true, hostContext: { visible: false }, failRead: true });
  await page.waitForFunction(() => document.querySelector("#draft-storage-status").textContent.includes("disk unavailable"));
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    const before = host.calls.map(c => c.method);
    host.failRead = false;
    host.setVisible(true); host.setVisible(true);
    return before;
  }), ["storage.getSnapshot", "storage.getSnapshot"]);
  await ready(page);
  assert.equal((await backup(page)).current.drafts.interviewDraft.answer, "draft-a");
  assert.equal(await page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.info").length), 1);
});

test("preloading an old project postpones migrations, account queries and discovery until it is opened", async t => {
  const page = await fixture(t, { lifecycle: true, hostContext: { visible: false }, schemaVersion: 1,
    savedView: "channels", extraMethods: ["credentials.cookies.list", "automations.list"] });
  await preloaded(page);
  assert.deepEqual(await page.evaluate(() => window.__fixture.calls.filter(c =>
    !["workspace.info", "workspace.list", "workspace.readText", "storage.getSnapshot"].includes(c.method))), []);
  await page.evaluate(() => window.__fixture.setVisible(true));
  await ready(page);
  await page.waitForFunction(() => ["workspace.writeText", "credentials.cookies.list", "automations.list"].every(method =>
    window.__fixture.calls.some(c => c.method === method)), undefined, { timeout: 3000 });
});

test("revoking trust discards a hidden preload and invalidates late reads across equal paths and sessions", async t => {
  const page = await fixture(t, { lifecycle: true, scoped: true, hostContext: { visible: false, sessionId: "same" } });
  await preloaded(page);
  assert.equal(await page.locator("#profile-name").inputValue(), "a");
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    const calls = host.calls.length;
    host.switch("a", { trusted: false });
    host.setVisible(true);
    window.dispatchEvent(new Event("focus"));
    return [host.calls.length - calls, document.querySelector("#profile-name").value === "a", host.watchCount()];
  }), [0, false, 0]);
  await page.evaluate(() => {
    const host = window.__fixture;
    host.hold = "workspace.readText";
    host.switch("a", { trusted: true, visible: false });
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.switch("a", { trusted: false });
    host.hold = null;
    host.switch("b", { trusted: true });
    host.release();
  });
  await preloaded(page);
  assert.equal(await page.locator("#profile-name").inputValue(), "b");
  await page.evaluate(() => window.__fixture.setVisible(true));
  await ready(page);
  const result = await backup(page);
  assert.equal(result.current.drafts.interviewDraft.answer, "draft-b");
  assert.deepEqual(result.detached, []);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    c.id === "a" && !["workspace.info", "workspace.list", "workspace.readText", "storage.getSnapshot"].includes(c.method))), false);
});

test("Host visibility pauses snapshot and task polling independently from the document", async t => {
  const page = await fixture(t, { lifecycle: true, scoped: true, hostContext: { visible: false },
    audioTasks: true, pdfTasks: true, runningTasks: true });
  await preloaded(page);
  assert.deepEqual(await page.evaluate(() => window.__fixture.calls.filter(c =>
    !["workspace.info", "workspace.list", "workspace.readText", "storage.getSnapshot"].includes(c.method))), []);
  const counts = () => page.evaluate(() => {
    const host = window.__fixture;
    return [host.watchCount(), host.pollCount(),
      host.calls.filter(c => c.method === "workspace.readText" && c.params.path === "job-hunt-panel.json").length,
      host.calls.filter(c => c.method === "tasks.list").length];
  });
  assert.deepEqual(await page.evaluate(() => [document.hidden, document.hasFocus()]), [false, true]);
  assert.deepEqual(await counts(), [0, 0, 1, 0], "load initial data without starting background polling");
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(false);
    host.tick(); host.poll();
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    host.projects.a.files["job-hunt-panel.json"].profile.name = "CLI while hidden";
    host.hide(true);
    host.setVisible(true);
  });
  assert.deepEqual(await counts(), [0, 0, 1, 0], "a hidden document still blocks host resume");
  await page.evaluate(() => window.__fixture.hide(false));
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "CLI while hidden" &&
    window.__fixture.pollCount() === 1, undefined, { timeout: 2500 });
  assert.deepEqual(await counts(), [1, 1, 3, 1]);
  await page.evaluate(() => { window.__fixture.setVisible(true); window.__fixture.setVisible(true); });
  assert.deepEqual(await counts(), [1, 1, 3, 1], "duplicate context snapshots have no polling cost");
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(false);
    host.hide(true); host.hide(false);
    host.tick(); host.poll();
  });
  assert.deepEqual(await counts(), [0, 0, 3, 1], "document visibility never overrides a hidden Host");
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(); host.setVisible();
    host.poll();
  });
  assert.deepEqual(await counts(), [1, 1, 4, 2], "legacy contexts omit visible and resume once");
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "tasks.start", "tasks.cancel", "tasks.retry"].includes(c.method))), false);
});

test("Host visibility restored during startup triggers just one check after activation", async t => {
  const page = await fixture(t, { lifecycle: true, scoped: true, deferInitial: true });
  await page.waitForFunction(() => Boolean(window.__fixture.releaseInitial), undefined, { timeout: 2500 });
  await page.evaluate(() => {
    const host = window.__fixture;
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      const result = await call(method, params);
      if (method === "workspace.readText" && params.path === "job-hunt-panel.json") {
        window.codeshellPanel.call = call;
        await new Promise(resolve => { host.release = resolve; });
      }
      return result;
    };
    host.setVisible(false);
    host.releaseInitial();
  });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.projects.a.files["job-hunt-panel.json"].profile.name = "CLI during startup";
    host.setVisible(true); host.setVisible(true); host.release();
  });
  await ready(page);
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "CLI during startup",
    undefined, { timeout: 2500 });
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    return [host.listenerCount(), host.watchCount(), host.calls.filter(c =>
      c.method === "workspace.readText" && c.params.path === "job-hunt-panel.json").length];
  }), [1, 1, 3]);
});

test("a rapid Host hide and show skips remaining stale shards and adopts only the newest CLI snapshot", async t => {
  const page = await fixture(t, { lifecycle: true, scoped: true });
  await ready(page);
  const { root, shards } = prepareProjectSnapshotDocuments({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "old CLI change" },
    jobs: Array.from({ length: 4 }, (_, index) => ({
      id: "job-" + index, title: "模拟岗位", status: "saved", description: "x".repeat(10000),
    })),
  }, {}, { safeBytes: 32768, shardTargetBytes: 16384 });
  assert.ok(shards.length > 1);
  await page.evaluate(({ root, shards }) => {
    const host = window.__fixture;
    const files = host.projects.a.files;
    files["job-hunt-panel.json"] = root;
    for (const shard of shards) files[shard.path] = shard.content;
    const call = window.codeshellPanel.call;
    window.codeshellPanel.call = async (method, params) => {
      const result = await call(method, params);
      if (method === "workspace.readText" && params.path === shards[0].path)
        await new Promise(resolve => { host.release = resolve; });
      return result;
    };
    host.tick();
  }, { root, shards });
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(false);
    host.projects.a.files["job-hunt-panel.json"] = {
      schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "latest CLI change" }, jobs: [],
    };
    host.setVisible(true); host.setVisible(true); host.release();
  });
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "latest CLI change",
    undefined, { timeout: 2500 });
  assert.deepEqual(await page.evaluate(() => {
    const host = window.__fixture;
    const reads = host.calls.filter(c => c.method === "workspace.readText");
    return [host.watchCount(), reads.filter(c => c.params.path?.includes("panel-shards")).length,
      reads.filter(c => c.params.path === "job-hunt-panel.json").length];
  }), [1, 1, 5]);
});

test("Host-hidden shortcuts leave the focused draft intact and a foreground save can finish while hidden", async t => {
  const page = await fixture(t, { lifecycle: true, scoped: true });
  await ready(page);
  await page.locator('.side-nav [data-view-target="materials"]').click();
  await page.locator("#edit-candidate-profile").click();
  await page.locator("#profile-role").fill("模拟岗位");
  const name = page.locator("#profile-name");
  await name.fill("我的未提交草稿");
  await name.evaluate(input => {
    input.setSelectionRange(1, 4, "backward");
    window.__fixture.setVisible(false);
  });
  assert.deepEqual(await name.evaluate(input => [document.hidden, document.hasFocus(), document.activeElement === input]),
    [false, true, true]);
  assert.equal(await name.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "s", metaKey: true, bubbles: true, cancelable: true,
  }))), true);
  await page.evaluate(() => { window.__fixture.setVisible(true); window.__fixture.setVisible(true); });
  assert.deepEqual(await name.evaluate(input => [input.value, input.selectionStart, input.selectionEnd,
    input.selectionDirection, document.activeElement === input]), ["我的未提交草稿", 1, 4, "backward", true]);
  const writes = () => page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length);
  assert.equal(await writes(), 0);
  await page.evaluate(() => { window.__fixture.hold = "workspace.writeText"; });
  await name.press("Control+s");
  await page.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await page.evaluate(() => {
    const host = window.__fixture;
    host.setVisible(false); host.hold = null; host.release();
  });
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].profile.name === "我的未提交草稿",
    undefined, { timeout: 2500 });
  assert.equal(await writes(), 1);
});

test("resident panel ignores forwarded saves outside focus, while hidden and in the page cache", async t => {
  const host = await fixture(t, { scoped: true, lifecycle: true, embedded: true });
  const panel = host.frame({ name: "panel" });
  await ready(panel);
  await panel.locator('.side-nav [data-view-target="materials"]').click();
  await panel.locator("#edit-candidate-profile").click();
  await panel.locator("#profile-role").fill("模拟岗位");
  const name = panel.locator("#profile-name");
  await name.fill("未提交的草稿");
  await name.evaluate(input => input.setSelectionRange(1, 4, "backward"));
  const forwardedSave = () => name.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "s", ctrlKey: true, cancelable: true, bubbles: true,
  })));
  const writes = () => panel.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length);
  await host.locator("#host-input").focus();
  assert.equal(await panel.evaluate(() => document.hasFocus()), false);
  assert.equal(await forwardedSave(), true, "a blurred panel must not consume the host's shortcut");
  assert.equal(await host.locator("#host-input:focus").count(), 1);
  await name.focus();
  await panel.evaluate(() => window.__fixture.hide(true));
  assert.equal(await forwardedSave(), true);
  await panel.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.__fixture.hide(false);
  });
  assert.equal(await forwardedSave(), true);
  await panel.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(await writes(), 0);
  assert.deepEqual(await name.evaluate(input => [input.value, input.selectionStart, input.selectionEnd,
    input.selectionDirection, document.activeElement === input]), ["未提交的草稿", 1, 4, "backward", true]);

  // An explicit save already started in the foreground must finish even if the panel then hides.
  await panel.evaluate(() => { window.__fixture.hold = "workspace.writeText"; });
  await name.press("Control+s");
  await panel.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
  await panel.evaluate(() => { window.__fixture.hide(true); window.__fixture.hold = null; window.__fixture.release(); });
  await panel.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].profile.name === "未提交的草稿",
    undefined, { timeout: 2500 });
  assert.equal(await writes(), 1);
});

test("a visible career editor leaves typing and selection with the host across a delayed reload", async t => {
  const host = await fixture(t, {
    embedded: true, scoped: true, lifecycle: true, deferInitial: true, hostContext: { visible: true },
    projectSnapshots: { a: {
      schemaVersion: 2, careerLibraryMigrationVersion: 1,
      sourceMaterials: [{ id: "sample", title: "合成标题", author: "示例作者", provider: "manual", excerpt: "原文", status: "draft" }],
    } },
  });
  await host.locator("iframe").evaluate(frame => { frame.width = 320; });
  const panel = host.frame({ name: "panel" });
  const outside = host.locator("#host-input");
  const leave = async () => {
    await outside.fill("宿主待替换内容");
    await outside.evaluate(input => input.setSelectionRange(2, 5, "backward"));
  };
  const selection = input => input.evaluate(field =>
    [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]);
  const writes = () => panel.evaluate(() =>
    window.__fixture.calls.filter(c => c.method === "storage.compareAndSet").length);
  await leave();
  await panel.waitForFunction(() => Boolean(window.__fixture.releaseInitial), undefined, { timeout: 2500 });
  await panel.evaluate(() => window.__fixture.releaseInitial());
  await ready(panel);
  assert.equal(await host.locator("#host-input:focus").count(), 1);
  const title = panel.locator('[data-career-field="title"]');
  const author = panel.locator('[data-career-field="author"]');
  const excerpt = panel.locator('[data-career-field="excerpt"]');
  await panel.locator('[data-career-record="sample"]').press("Enter");
  await title.fill("我的标题草稿");
  await title.evaluate(input => input.setSelectionRange(1, 4, "backward"));
  await panel.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].careerDraft?.record.title === "我的标题草稿",
    undefined, { timeout: 2500 });
  const saved = await writes();
  await leave();
  await panel.evaluate(() => { for (let i = 0; i < 5; i++) window.__fixture.setVisible(true); });
  await host.waitForTimeout(180); // Let the draft debounce elapse after native change on blur.
  assert.equal(await writes(), saved, "leaving an already saved field must not publish a new draft");

  const startReload = async text => {
    await panel.evaluate(text => {
      const fixture = window.__fixture;
      fixture.projects.a.files["job-hunt-panel.json"].sourceMaterials[0].excerpt = text;
      fixture.tick();
    }, text);
    await panel.locator("#project-sync-conflict").waitFor({ timeout: 2500 });
    await panel.evaluate(() => { window.__fixture.hold = "workspace.readText"; window.__fixture.release = null; });
    host.once("dialog", dialog => dialog.accept());
    await panel.locator("#reload-project-conflict").press("Enter");
    await panel.waitForFunction(() => Boolean(window.__fixture.release), undefined, { timeout: 2500 });
    await leave();
  };
  const finishReload = async text => {
    await panel.evaluate(() => {
      const fixture = window.__fixture;
      fixture.setVisible(true); fixture.setVisible(true);
      fixture.hold = null;
      fixture.release();
    });
    await panel.locator("#project-sync-conflict").waitFor({ state: "hidden", timeout: 2500 });
    assert.equal(await excerpt.inputValue(), text);
  };
  await startReload("外部更新");
  await finishReload("外部更新");
  assert.deepEqual(await panel.evaluate(() => [document.hidden, document.hasFocus()]), [false, false]);
  assert.deepEqual(await selection(outside), ["宿主待替换内容", 2, 5, "backward"]);
  await host.keyboard.insertText("新");
  assert.equal(await outside.inputValue(), "宿主新内容");
  await title.focus();
  assert.deepEqual(await selection(title), ["我的标题草稿", 1, 4, "backward"]);

  await startReload("再次更新");
  await author.focus();
  await author.evaluate(input => input.setSelectionRange(0, 2));
  await finishReload("再次更新");
  await host.keyboard.insertText("新");
  assert.equal(await author.inputValue(), "新作者");
  assert.equal(await title.inputValue(), "我的标题草稿");

  await startReload("替换后的正文");
  await excerpt.focus();
  await excerpt.evaluate(input => input.setSelectionRange(0, 3, "backward"));
  await finishReload("替换后的正文");
  assert.equal(await title.evaluate(input => input === document.activeElement), false);
  assert.equal(await excerpt.evaluate(input => input.selectionStart === input.selectionEnd), true);
  assert.equal(await panel.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "agent.submitPrompt"].includes(c.method))), false);
});

test("resident ID lookups and a CLI refresh leave focus in the host input", async t => {
  const host = await fixture(t, { scoped: true, lifecycle: true, embedded: true });
  const panel = host.frame({ name: "panel" });
  await ready(panel);
  const outside = host.locator("#host-input");
  const checkEnter = async (selector, id) => {
    const search = panel.locator(selector);
    await search.fill(id);
    await outside.focus();
    await search.dispatchEvent("keydown", { key: "Enter" });
    assert.equal(await host.locator("#host-input:focus").count(), 1);
  };
  await panel.locator('.side-nav [data-view-target="resumes"]').click();
  await panel.locator('[data-resume-workspace="versions"]').click();
  await checkEnter("#resume-version-search", "resume-a");
  await panel.evaluate(() => {
    const host = window.__fixture;
    host.hide(true);
    const root = host.projects.a.files["job-hunt-panel.json"];
    root.profile.name = "CLI 更新";
    root.jobs = [{ id: "job-example", title: "合成岗位", company: "示例", status: "saved",
      description: "岗位职责：负责示例功能，改善日常使用体验。任职要求：熟悉协作与测试。".repeat(8) }];
    host.hide(false);
  });
  await panel.waitForFunction(() => document.querySelector("#profile-name").value === "CLI 更新", undefined, { timeout: 2500 });
  assert.equal(await host.locator("#host-input:focus").count(), 1);
  await panel.locator('.side-nav [data-view-target="dashboard"]').click();
  await checkEnter("#job-search-query", "job-example");
  await panel.locator("#delete-job").focus();
  await outside.focus();
  await panel.evaluate(() => {
    const host = window.__fixture;
    host.projects.a.files["job-hunt-panel.json"].jobs = [];
    host.tick();
  });
  await panel.waitForFunction(() => document.querySelector("#delete-job").disabled, undefined, { timeout: 2500 });
  assert.equal(await host.locator("#host-input:focus").count(), 1);
  assert.equal(await panel.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

async function interviewFixture(t) {
  const page = await fixture(t, { scoped: true, lifecycle: true, audioTasks: true });
  const answer = page.locator("#panel-interview-answer");
  const start = async (button = "#quick-ten-minute-interview") => {
    await ready(page);
    await page.locator('.side-nav [data-view-target="interviews"]').click();
    await page.locator(button).click();
  };
  const waitForAnswer = () => page.waitForFunction(() =>
    !document.querySelector("#panel-interview-stage").hidden && !document.querySelector("#panel-interview-answer").disabled,
  undefined, { timeout: 2500 });
  return { page, answer, start, waitForAnswer };
}

for (const change of ["replace question", "remove question", "replace answer", "remove session", "reorder"]) {
  test("resident interview protects the active answer on CLI " + change, async t => {
    const { page, answer, start, waitForAnswer } = await interviewFixture(t);
    await start(change === "remove session" ? "#quick-ten-minute-interview" : "#quick-practice-interview-question");
    await waitForAnswer();
    if (change === "replace answer") {
      await answer.fill("本地已保存的回答");
      await answer.press("Control+Enter");
      await page.locator("#panel-interview-next-question").waitFor({ timeout: 2500 });
      await waitForAnswer();
    }
    const draft = "仅针对原题的未提交回答";
    await answer.fill(draft);
    await answer.evaluate(input => input.setSelectionRange(2, 6, "backward"));
    const writes = () => page.evaluate(() => window.__fixture.calls.filter(c => c.method === "workspace.writeText").length);
    const before = await writes();
    await page.evaluate(change => {
      const host = window.__fixture;
      host.setVisible(false);
      const root = host.projects.a.files["job-hunt-panel.json"];
      const question = root.questionBank[0];
      root.profile.name = "外部更新";
      if (change === "replace question") question.question = "设计一个完全不同的业务流程，需要注意哪些问题？";
      if (change === "remove question") root.questionBank = [];
      if (change === "replace answer") question.practiceAttempts[0].answer = "其他窗口的新回答";
      if (change === "remove session") root.mockInterviewSessions = [];
      if (change === "reorder") root.questionBank.unshift({ ...question, id: "other", question: "请描述另一种业务流程的设计思路？" });
      host.setVisible(true);
    }, change);
    await page.waitForFunction(() => document.querySelector("#profile-name").value === "外部更新" ||
      !document.querySelector("#project-sync-conflict").hidden, undefined, { timeout: 2500 });
    assert.equal(await answer.isVisible(), true);
    assert.deepEqual(await answer.evaluate(input => [input.value, document.activeElement === input,
      input.selectionStart, input.selectionEnd, input.selectionDirection]), [draft, true, 2, 6, "backward"]);
    assert.equal(await page.locator("#panel-interview-question").textContent(), "请说明项目数据的完整恢复策略？");
    assert.equal(await page.locator("#submit-panel-interview-answer").isDisabled(), change !== "reorder");
    await answer.press("Control+Enter");
    if (change === "reorder") {
      await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].questionBank[1].practiceAttempts?.length,
        undefined, { timeout: 2500 });
      assert.deepEqual(await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"].questionBank.map(
        item => [item.id, item.practiceAttempts?.[0]?.answer || ""])), [["other", ""], ["question-a", draft]]);
      return;
    }
    assert.match(await page.locator("#panel-interview-hint").textContent(), /重新读取/);
    assert.equal(await writes(), before);
    await answer.press("Escape");
    page.once("dialog", dialog => dialog.accept());
    await page.locator("#reload-project-conflict").click();
    await page.waitForFunction(expected => {
      const saved = window.__fixture.projects.a.storage["job-hunt-state-v1"].interviewDraft;
      return document.querySelector("#profile-name").value === "外部更新" &&
        saved?.answer === expected && !saved.questionId && !saved.practiceSessionId;
    }, draft, { timeout: 2500 });
    assert.equal(await writes(), before);
    if (change !== "remove question") {
      await page.locator("#quick-practice-interview-question").click();
      assert.equal(await answer.inputValue(), change === "replace answer" ? "其他窗口的新回答" : "");
    }
  });
}

test("resident interview keeps a switched project's draft separate from a reused question ID", async t => {
  const { page, start, answer } = await interviewFixture(t);
  await start("#quick-practice-interview-question");
  await answer.fill("甲原题的未提交回答");
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => window.__fixture.switch("a"));
  await start("#quick-practice-interview-question");
  assert.equal(await answer.inputValue(), "甲原题的未提交回答");
  await page.evaluate(() => window.__fixture.switch("b"));
  await ready(page);
  await page.evaluate(() => {
    const host = window.__fixture;
    host.projects.a.files["job-hunt-panel.json"].questionBank[0].question = "另一道题需要怎样分析新的业务案例？";
    host.switch("a");
  });
  await start("#quick-practice-interview-question");
  assert.equal(await answer.inputValue(), "");
  assert.match(await page.locator("#draft-storage-status").textContent(), /草稿备份/);
  await page.waitForFunction(() => window.__fixture.projects.a.storage["job-hunt-state-v1"].interviewDraft?.answer === "甲原题的未提交回答",
    undefined, { timeout: 2500 });
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("resident interview resumes the first draft after Escape but still removes a truly empty session", async t => {
  const { page, start, answer, waitForAnswer } = await interviewFixture(t);
  await start();
  await waitForAnswer();
  await answer.fill("这是未保存的首题回答");
  await answer.press("Escape");
  assert.equal(await page.locator("#continue-interview-session").isVisible(), true);
  await page.locator("#continue-interview-session").click();
  assert.equal(await answer.inputValue(), "这是未保存的首题回答");
  await answer.fill("");
  await answer.press("Escape");
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].mockInterviewSessions.length === 0,
    undefined, { timeout: 2500 });
});

for (const action of ["start", "complete", "close empty", "stop"]) {
  test("resident interview ignores a late " + action + " receipt after switching projects", async t => {
    const { page, answer, start, waitForAnswer } = await interviewFixture(t);
    await ready(page);
    if (action !== "start") {
      await start();
      await waitForAnswer();
      if (action !== "close empty") {
        await answer.fill("甲项目已保存的回答");
        await answer.press("Control+Enter");
        await page.locator("#panel-interview-next-question").waitFor({ timeout: 2500 });
        await waitForAnswer();
      }
    }
    await page.evaluate(() => { window.__fixture.holdRootAck = true; });
    if (action === "start") await start();
    else if (action === "complete") await page.locator("#panel-interview-next-question").click();
    else {
      await answer.press("Escape");
      if (action === "stop") {
        await page.locator('[data-interview-workspace="history"]').click();
        await page.locator("[data-abandon-mock-session-id]").click();
      }
    }
    await page.waitForFunction(() => !!window.__fixture.releaseRootAck, undefined, { timeout: 2500 });
    await page.evaluate(() => window.__fixture.switch("b"));
    await start();
    await waitForAnswer();
    const sessionId = await page.evaluate(() => window.__fixture.projects.b.files["job-hunt-panel.json"].mockInterviewSessions[0].id);
    await page.evaluate(() => window.__fixture.releaseRootAck());
    await answer.fill("乙项目自己的回答");
    await answer.press("Control+Enter");
    await page.waitForFunction(() => window.__fixture.projects.b.files["job-hunt-panel.json"].questionBank[0].practiceAttempts?.length,
      undefined, { timeout: 2500 });
    const sessions = await page.evaluate(() => ["a", "b"].map(id =>
      window.__fixture.projects[id].files["job-hunt-panel.json"].mockInterviewSessions));
    const status = { start: "in_progress", complete: "completed", stop: "abandoned" }[action];
    assert.deepEqual(sessions[0].map(item => item.status), status ? [status] : []);
    assert.deepEqual(sessions[1].map(item => [item.id, item.questionIds, item.answeredQuestionIds]),
      [[sessionId, ["question-b"], ["question-b"]]]);
  });
}

test("resident panel leaves instructions and interview answers unsubmitted until the panel is visible again", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, audioTasks: true });
  await ready(page);
  await page.locator("#open-session-bridge").click();
  const instruction = page.locator("#session-instruction");
  await instruction.fill("待修改的提示词");
  await page.evaluate(() => {
    const host = window.__fixture;
    host.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      host.sendClicks++;
    }, { capture: true });
    host.hide(true);
  });
  await instruction.dispatchEvent("keydown", { key: "Enter", metaKey: true });
  await instruction.dispatchEvent("keydown", { key: "Escape" });
  assert.equal(await page.evaluate(() => window.__fixture.sendClicks), 0);
  assert.equal(await instruction.isVisible(), true);
  await page.evaluate(() => window.__fixture.hide(false));
  await instruction.press("Meta+Enter");
  assert.equal(await page.evaluate(() => window.__fixture.sendClicks), 1);
  await instruction.press("Escape");
  await page.locator('.side-nav [data-view-target="interviews"]').click();
  await page.locator("#quick-practice-interview-question").click();
  const answer = page.locator("#panel-interview-answer");
  await answer.fill("这是未完成的模拟回答");
  await page.evaluate(() => window.__fixture.hide(true));
  assert.equal(await answer.evaluate(input => input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", ctrlKey: true, cancelable: true, bubbles: true,
  }))), true);
  await page.evaluate(() => window.__fixture.hide(false));
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "tasks.start", "agent.submitPrompt"].includes(c.method))), false);
  assert.equal(await answer.inputValue(), "这是未完成的模拟回答");
  await answer.press("Control+Enter");
  await page.waitForFunction(() => window.__fixture.projects.a.files["job-hunt-panel.json"].questionBank[0]
    .practiceAttempts?.length === 1, undefined, { timeout: 2500 });
});

test("resident panel restarts one watcher after a cached page returns, without losing the current editor", async t => {
  const page = await applicationFixture(t, "saved", { lifecycle: true, audioTasks: true });
  const counts = () => page.evaluate(() => [window.__fixture.listenerCount(), window.__fixture.watchCount()]);
  assert.deepEqual(await counts(), [1, 1]);
  for (const next of ["b", "a", "a"]) {
    await page.evaluate(id => window.__fixture.switch(id), next);
    await ready(page);
  }
  assert.deepEqual(await counts(), [1, 1]);
  await page.locator('.side-nav [data-view-target="dashboard"]').click();
  await page.locator(".application-disclosure summary").click();
  await page.locator("#application-note").fill("返回后继续填写");
  await page.locator("#application-note").evaluate(input => input.setSelectionRange(1, 4, "backward"));
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.__fixture.projects.a.files["job-hunt-panel.json"].profile.name = "CLI cached change";
  });
  assert.deepEqual(await counts(), [1, 0]);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  assert.deepEqual(await counts(), [1, 1]);
  assert.equal(await page.locator(".interview-cloud-audio").count(), 1);
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "CLI cached change",
    undefined, { timeout: 2500 });
  await page.evaluate(() => {
    window.__fixture.projects.a.files["job-hunt-panel.json"].profile.name = "Update after restore";
    window.__fixture.tick();
  });
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "Update after restore",
    undefined, { timeout: 2500 });
  assert.deepEqual(await page.locator("#application-note").evaluate(input => [input.value, input.selectionStart,
    input.selectionEnd, input.selectionDirection, document.activeElement === input]), ["返回后继续填写", 1, 4, "backward", true]);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c =>
    ["workspace.writeText", "tasks.start", "resources.recordAudio"].includes(c.method))), false);
});

test("resident panel ignores a stale background read and checks the CLI winner when shown again", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true });
  await ready(page);
  await page.evaluate(() => {
    const original = window.codeshellPanel.call;
    const host = window.__fixture;
    let first = true;
    window.codeshellPanel.call = async (method, params) => {
      const result = await original(method, params);
      if (first && method === "workspace.readText" && params.path === "job-hunt-panel.json") {
        first = false;
        await new Promise(resolve => { host.resumeOldRead = resolve; });
      }
      return result;
    };
    host.tick();
  });
  await page.waitForFunction(() => Boolean(window.__fixture.resumeOldRead), undefined, { timeout: 2500 });
  const suspended = await page.evaluate(() => {
    const host = window.__fixture;
    host.hide(true);
    const reads = host.calls.length;
    window.dispatchEvent(new Event("focus"));
    host.tick();
    host.projects.a.files["job-hunt-panel.json"].profile.name = "CLI while hidden";
    return [host.watchCount(), host.calls.length - reads];
  });
  assert.deepEqual(suspended, [0, 0]);
  await page.evaluate(() => {
    window.__fixture.hide(false);
    window.dispatchEvent(new Event("focus"));
    window.__fixture.resumeOldRead();
  });
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "CLI while hidden",
    undefined, { timeout: 2500 });
  assert.equal(await page.evaluate(() => window.__fixture.watchCount()), 1);
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), false);
});

for (const changed of [false, true]) {
  test("resident panel recovers an interrupted save check without overwriting " +
    (changed ? "a changed project" : "the saved version"), async t => {
    const page = await applicationFixture(t);
    await page.locator(".application-disclosure summary").click();
    await page.locator("#application-note").fill("离线时的新备注");
    await page.evaluate(() => { window.__fixture.readOffline = true; });
    await page.locator("#update-application").click();
    await page.waitForFunction(() => document.querySelector("#project-snapshot-error").textContent.includes("workspace offline"),
      undefined, { timeout: 2500 });
    assert.equal(await page.locator("#application-note").inputValue(), "离线时的新备注");
    await page.evaluate(changed => {
      const host = window.__fixture;
      if (changed) host.projects.a.files["job-hunt-panel.json"].jobs[0].status = "interviewing";
      host.readOffline = false;
      window.dispatchEvent(new Event("online"));
    }, changed);
    await page.waitForFunction(() => document.querySelector("#project-snapshot-error").hidden ||
      !document.querySelector("#project-sync-conflict").hidden, undefined, { timeout: 2000 });
    assert.equal(await page.locator("#project-sync-conflict").isVisible(), changed);
    assert.equal(await page.locator("#application-note").inputValue(), "离线时的新备注");
    assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
    await page.locator("#update-application").click();
    if (changed) {
      assert.equal(await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jobs[0].status), "interviewing");
      assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
    } else {
      await page.waitForFunction(() => !document.querySelector("#update-application").disabled);
      const history = await page.evaluate(() => window.__fixture.projects.a.files["job-hunt-panel.json"].jobs[0].application.history);
      assert.equal(history.length, 1);
      assert.equal(history[0].note, "离线时的新备注");
    }
  });
}

test("resident panel warns on close for unsaved application edits even when filtered out", async t => {
  const page = await applicationFixture(t);
  const warns = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  assert.equal(await warns(), false);
  await page.locator(".application-disclosure summary").click();
  await page.locator("#application-note").fill("还没提交");
  await page.locator("#job-search-query").fill("second");
  assert.equal(await warns(), true);
  await page.locator("#job-search-query").fill("first");
  await page.locator("#discard-application-draft").click();
  assert.equal(await warns(), false);
});

test("resident panel retries a failed initial connection once without adding another context listener", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, contextOffline: true });
  await page.waitForFunction(() => document.querySelector("#draft-storage-status").textContent.includes("context offline"));
  assert.equal(await page.locator(".app-shell").evaluate(shell => shell.inert), true);
  await page.evaluate(() => {
    window.__fixture.contextOffline = false;
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "a", undefined, { timeout: 2500 });
  await ready(page);
  assert.deepEqual(await page.evaluate(() => [
    window.__fixture.listenerCount(), window.__fixture.watchCount(), window.__fixture.getContextCalls,
  ]), [1, 1, 2]);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});

test("resident panel coalesces repeated same-project reconnect signals after an offline poll", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  await page.evaluate(() => { window.__fixture.readOffline = true; window.__fixture.tick(); });
  await page.waitForFunction(() => document.querySelector("#workspace-label").textContent.includes("读取中断"),
    undefined, { timeout: 2000 });
  assert.ok(await page.locator("#workspace-label").isVisible(), "read interruptions must be visible on narrow panels");
  assert.ok(await page.locator("#workspace-status").evaluate(status => {
    const rect = status.getBoundingClientRect();
    const label = status.parentElement.getBoundingClientRect();
    return rect.width > 0 && rect.left >= label.left && rect.right <= label.right;
  }), "the narrow header keeps the full interrupted-read message visible");
  const count = await page.evaluate(() => {
    const host = window.__fixture;
    host.readOffline = false;
    host.hold = "workspace.readText";
    const before = host.calls.length;
    host.switch("a");
    host.switch("a");
    window.dispatchEvent(new Event("online"));
    window.dispatchEvent(new Event("focus"));
    return host.calls.slice(before).filter(c => c.method === "workspace.readText").length;
  });
  assert.equal(count, 1);
  await page.evaluate(() => { window.__fixture.hold = null; window.__fixture.release(); });
  await page.waitForFunction(() => document.querySelector("#workspace-label").textContent.includes("已连接"),
    undefined, { timeout: 2000 });
  assert.deepEqual(await page.evaluate(() => [window.__fixture.listenerCount(), window.__fixture.watchCount()]), [1, 1]);
});

test("resident panel checks the real project after an offline first snapshot read", async t => {
  const page = await fixture(t, { scoped: true, lifecycle: true, readOffline: true });
  await ready(page);
  assert.match(await page.locator("#project-snapshot-error").textContent(), /workspace offline/u);
  await page.evaluate(() => {
    const host = window.__fixture;
    host.projects.a.files["job-hunt-panel.json"].profile.name = "CLI while disconnected";
    host.readOffline = false;
    window.dispatchEvent(new Event("online"));
  });
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "CLI while disconnected",
    undefined, { timeout: 2000 });
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), false);
  assert.equal(await page.evaluate(() => window.__fixture.calls.some(c => c.method === "workspace.writeText")), false);
});
