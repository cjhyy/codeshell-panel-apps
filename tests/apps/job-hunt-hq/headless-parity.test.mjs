import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cp, readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createNodeWorkspaceScope } from "../../../apps/job-hunt-hq/app/tools/node-workspace-scope.mjs";
import { hydrateProjectSnapshotDocuments, prepareProjectSnapshotDocuments, projectSnapshotShardDescriptors } from "../../../apps/job-hunt-hq/app/snapshot-sharding-model.mjs";
import { writeProjectSnapshotDocuments } from "../../../apps/job-hunt-hq/app/snapshot-storage.mjs";
import { normalizeResumeRecord } from "../../../apps/job-hunt-hq/app/resume-model.mjs";
import { candidateInput, cli, fileInventory, normalizeInvocation, resumeInput, run, snapshotPath, tempProject } from "./fixtures/headless-runtime.mjs";

const root = fileURLToPath(new URL("../../../apps/job-hunt-hq/app/", import.meta.url));
let browser, server, url;
before(async () => {
  server = createServer(async (request, response) => {
    const path = resolve(root, "." + new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html"));
    if (!path.startsWith(root.replace(/\/$/, "") + sep)) return response.writeHead(403).end();
    try {
      response.writeHead(200, { "Content-Type": ({ ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" })[extname(path)] || "application/octet-stream" });
      response.end(await readFile(path));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(done => server.close(done));
});

async function readSnapshot(project) {
  const root = JSON.parse(await readFile(join(project, snapshotPath), "utf8"));
  const documents = new Map();
  for (const descriptor of projectSnapshotShardDescriptors(root)) documents.set(descriptor.path, JSON.parse(await readFile(join(project, descriptor.path), "utf8")));
  const hydrated = hydrateProjectSnapshotDocuments(root, documents);
  // The index identifies physical immutable files; it is not business data.
  // Both paths are asserted to use shards below, while their generation names,
  // lengths and invocation metadata naturally differ.
  delete hydrated.artifactStorage;
  return hydrated;
}

async function panel(t, project, contextOptions = {}) {
  const scope = await createNodeWorkspaceScope(project);
  const context = await browser.newContext(contextOptions);
  t.after(() => context.close());
  await context.route("**/*", route => route.request().url().startsWith(url + "/") ? route.continue() : route.abort());
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const host = { failWrites: false, calls: [], storage: new Map() };
  const storageSnapshot = key => {
    if (!host.storage.has(key)) return { exists: false, value: null, revision: null };
    const value = structuredClone(host.storage.get(key));
    return { exists: true, value, revision: "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex") };
  };
  await page.exposeFunction("__hostCall", async (method, params = {}) => {
    host.calls.push({ method, params: structuredClone(params) });
    if (method === "storage.getSnapshot") return storageSnapshot(params.key);
    if (method === "storage.compareAndSet") {
      const updated = storageSnapshot(params.key).revision === params.expectedRevision;
      if (updated) host.storage.set(params.key, structuredClone(params.value));
      return { updated, snapshot: storageSnapshot(params.key) };
    }
    if (method === "workspace.writeText" && host.failWrites) throw new Error("fixture write unavailable");
    if (method.startsWith("workspace.")) return scope.call(method, params);
    throw new Error(`Unexpected Host method: ${method}`);
  });
  await page.addInitScript(project => {
    const tools = {};
    const context = { cwd: project, sessionId: "fixture-session", trusted: true, busy: false, availableMethods: ["storage.getSnapshot", "storage.compareAndSet", "workspace.info", "workspace.list", "workspace.readText", "workspace.writeText"], projectScope: { version: 1, environmentId: "fixture", projectId: "fixture-project", rootId: "fixture-root" } };
    const listeners = [];
    window.__headless = {
      tools, context,
      setVisible(visible) {
        context.visible = visible;
        listeners.forEach(callback => callback({ ...context }));
      },
    };
    window.codeshellPanel = {
      getContext: async () => context,
      on(event, callback) { if (event === "context.changed") listeners.push(callback); },
      registerTool(name, handler) { tools[name] = handler; },
      call(method, params) { return window.__hostCall(method, params); },
    };
  }, project);
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector(".app-shell").inert && document.querySelector("#draft-storage-status").textContent !== "正在连接草稿存储…", { timeout: 20000 });
  return { page, host };
}
const invoke = (page, name, args) => page.evaluate(({ name, args }) => window.__headless.tools[name](args), { name, args });

for (const sharded of [false, true]) test(`registered Panel Tools and standalone CLI persist the same ${sharded ? "sharded" : "direct"} resume workflow`, async t => {
  const panelProject = await tempProject(t), cliProject = await tempProject(t);
  await cli(["init", "--project", panelProject]);
  if (sharded) {
    const scope = await createNodeWorkspaceScope(panelProject);
    const previousSnapshot = await scope.call("workspace.readText", { path: snapshotPath });
    const versions = Array.from({ length: 18 }, (_, index) => normalizeResumeRecord({
      versionId: `history-fixture-${index}`, title: `Historical fixture ${index}`,
      kind: "base", category: `Historical category ${index}`,
      markdown: "# Historical fixture\n\n## Experience\n\n- " + "Historical public fixture detail. ".repeat(800),
      updatedAt: "2025-01-01T00:00:00Z",
    }));
    const prepared = prepareProjectSnapshotDocuments({ ...JSON.parse(previousSnapshot.content), versions });
    assert.ok(prepared.shards.length > 1, "fixture must use actual shard files");
    await writeProjectSnapshotDocuments(prepared, { scope, previousSnapshot });
  }
  await cp(panelProject, cliProject, { recursive: true });
  const { page, host } = await panel(t, panelProject);
  for (const [name, args] of [["save_candidate_context", candidateInput], ["save_resume_draft", resumeInput]]) {
    const panelResult = await invoke(page, name, args);
    const cliResult = (await run(cliProject, name, args)).json;
    assert.equal(panelResult.projectSaved, true);
    assert.equal(cliResult.ok, true);
    if (sharded) for (const project of [panelProject, cliProject]) {
      assert.ok(JSON.parse(await readFile(join(project, snapshotPath), "utf8")).artifactStorage.shards.length > 1);
    }
    assert.deepEqual(normalizeInvocation(await readSnapshot(panelProject)), normalizeInvocation(await readSnapshot(cliProject)), name);
  }
  const panelBefore = await readSnapshot(panelProject), cliBefore = await readSnapshot(cliProject);
  assert.equal(panelBefore.resume.source, "panel");
  assert.equal(cliBefore.resume.source, "cli");
  assert.equal(panelBefore.resume.sessionId, "fixture-session");
  assert.equal(cliBefore.resume.sessionId, "fixture-session");
  const args = resume_id => ({ resume_id, question_id: "qa-decision", status: "answered", answer: "I chose immutable files to preserve concurrent readers.", source_refs: ["user:resume-qa:qa-decision"], suggested_change: "Candidate confirmed an immutable generation design." });
  await invoke(page, "save_resume_qa_answer", args(panelBefore.resume.versionId));
  await run(cliProject, "save_resume_qa_answer", args(cliBefore.resume.versionId));
  const panelAfter = await readSnapshot(panelProject), cliAfter = await readSnapshot(cliProject);
  assert.deepEqual(normalizeInvocation(panelAfter), normalizeInvocation(cliAfter), "QA answer equality includes private facts, evidence and current version references");
  assert.equal(panelAfter.resume.markdown, panelBefore.resume.markdown, "private answers do not silently rewrite the public resume");
  assert.equal(panelAfter.resume.candidateQuestions.find(item => item.id === "qa-decision").category, "decision");

  const revision = { ...resumeInput, title: "Fixture Revised Base Resume" };
  await invoke(page, "save_resume_draft", revision);
  await run(cliProject, "save_resume_draft", revision);
  const panelRevised = await readSnapshot(panelProject), cliRevised = await readSnapshot(cliProject);
  assert.deepEqual(normalizeInvocation(panelRevised), normalizeInvocation(cliRevised), "archived versions and lineage remain equal after another generation");
  assert.notEqual(panelRevised.resume.versionId, panelAfter.resume.versionId);
  assert.equal(panelRevised.resume.parentVersionId, panelAfter.resume.versionId);
  assert.ok(panelRevised.versions.some(record => record.versionId === panelAfter.resume.versionId));
  assert.equal(panelRevised.resume.candidateQuestions.find(item => item.id === "qa-decision").answer, args("").answer, "a new draft retains the candidate's confirmed answer");

  const beforeRead = await fileInventory(panelProject), priorWrites = host.calls.filter(item => item.method === "workspace.writeText").length;
  const panelRead = await invoke(page, "get_job_search_context", { scope: "candidate" });
  const cliRead = (await run(panelProject, "get_job_search_context", { scope: "candidate" })).json.result;
  const { project: cliMetadata, ...cliContext } = cliRead;
  const { project: panelMetadata, ...panelContext } = panelRead;
  assert.equal(cliMetadata.hasSnapshot, true);
  assert.equal(panelMetadata.hasSnapshot, true);
  assert.equal(Object.hasOwn(panelMetadata, "snapshotSemanticKey"), false, "private comparison bytes must not inflate bounded context reads");
  assert.deepEqual(cliContext, panelContext, "read-only context parity includes selections, policies and pagination; adapter project status is separate metadata");
  assert.deepEqual(await fileInventory(panelProject), beforeRead);
  assert.equal(host.calls.filter(item => item.method === "workspace.writeText").length, priorWrites);
});

test("the project CLI example selects the read-only help command at 320px without disclosing the directory", async t => {
  const project = await tempProject(t);
  const { example } = (await cli(["--help"], { cwd: project })).json.result;
  assert.deepEqual(example, ["run", "get_job_search_context", "--counts"]);
  const { page, host } = await panel(t, project);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  const details = page.locator("#project-details > summary");
  assert.match(await details.innerText(), /CLI/);
  await details.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const command = page.getByRole("textbox", { name: /只读命令/ });
  assert.equal(await command.count(), 1);
  assert.match(await page.locator("#project-cli-help").innerText(), /仅在求职面板的常驻 CLI 内运行/);
  assert.equal(await command.evaluate(field => {
    const rect = field.getBoundingClientRect();
    return document.activeElement === field && field.readOnly &&
      field.scrollWidth <= field.clientWidth && field.scrollHeight <= field.clientHeight &&
      rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
      rect.top >= document.querySelector(".side-nav").getBoundingClientRect().bottom;
  }), true);
  assert.equal(await command.evaluate(field => field.value.slice(field.selectionStart, field.selectionEnd)), example.join(" "));
  assert.equal(await page.locator("#project-directory-path").textContent(), "");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  assert.equal(await command.evaluate(field => field === document.activeElement), false);
  assert.equal(host.calls.some(({ method }) => method === "workspace.writeText"), false);
  assert.deepEqual(await fileInventory(project), {});
});

test("the project CLI example stays selected after repeated clicks and taps but allows word and drag selection", async t => {
  const project = await tempProject(t);
  const { page } = await panel(t, project, { hasTouch: true });
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  await page.locator("#project-details > summary").press("Enter");
  const command = page.locator("#project-cli-counts");
  const text = await command.inputValue();
  const selection = () => command.evaluate(async field => {
    await new Promise(requestAnimationFrame);
    return field.value.slice(field.selectionStart, field.selectionEnd);
  });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 640 });
    await command.evaluate(field => field.scrollIntoView({ block: "center", behavior: "instant" }));
    for (const action of ["click", "tap"]) {
      await page.locator("#project-directory > summary").focus();
      for (const offset of [20, 30]) {
        await command[action]({ position: { x: offset, y: 16 } });
        assert.equal(await selection(), text, `${width}px ${action} at ${offset}`);
      }
    }
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert.equal(await selection(), text);
    const { x, y } = await command.boundingBox();
    await page.mouse.dblclick(x + 20, y + 16);
    assert.equal(await selection(), "run");
    await page.mouse.click(x + 20, y + 16);
    assert.equal(await selection(), text);
    await page.mouse.move(x + 20, y + 16);
    await page.mouse.down();
    await page.mouse.move(x + 98, y + 16, { steps: 8 });
    await page.mouse.up();
    const part = await selection();
    assert.ok(part.includes("get") && part.length < text.length, "dragging keeps the selected substring");
  }
  assert.deepEqual(await fileInventory(project), {});
});

test("the project CLI example remains reachable when focus moves during the first profile edit frame", async t => {
  const { page } = await panel(t, await tempProject(t));
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  const focused = await page.locator("#edit-candidate-profile").evaluate(async edit => {
    edit.click();
    const sync = document.querySelector('[data-data-workspace="sync"]');
    sync.focus();
    await new Promise(requestAnimationFrame);
    return document.activeElement === sync;
  });
  assert.equal(focused, true, "a later selection must survive the first frame of profile editing");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#project-details > summary").isVisible(), true);
});

test("the project CLI example never submits the Session or saves or discards a separate profile draft", async t => {
  const project = await tempProject(t);
  await writeFile(join(project, snapshotPath), JSON.stringify({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "示例", role: "测试" },
  }));
  const { page, host } = await panel(t, project);
  host.failWrites = true;
  let confirmations = 0;
  page.on("dialog", async dialog => { confirmations++; await dialog.dismiss(); });
  await page.evaluate(() => {
    window.__headless.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      window.__headless.sendClicks++;
    }, { capture: true });
  });
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator("#edit-candidate-profile").press("Enter");
  const name = page.locator("#profile-name");
  assert.equal(await name.evaluate(input => document.activeElement === input &&
    input.value.slice(input.selectionStart, input.selectionEnd) === input.value), true);
  await name.fill("未保存的示例");
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  await page.locator("#project-details > summary").press("Enter");
  const command = page.locator("#project-cli-counts");
  // Locator.press can send keys to the previous focus if a hidden target cannot take it.
  const focus = async target => {
    assert.equal(await target.isVisible(), true);
    await target.focus();
    assert.equal(await target.evaluate(input => input === document.activeElement), true);
  };
  await focus(command);
  await page.keyboard.press("Escape");
  await page.locator("#open-session-bridge").press("Enter");
  const instruction = page.locator("#session-instruction");
  assert.equal(await instruction.evaluate(input => input === document.activeElement), true);
  await focus(command);
  for (const key of ["Control+Enter", "Meta+Enter", "Control+s", "Meta+s"]) {
    await page.keyboard.press(key);
    assert.equal(await command.evaluate(input => input === document.activeElement), true, key);
  }
  assert.equal(await page.evaluate(() => window.__headless.sendClicks), 0);
  assert.equal(confirmations, 0);
  assert.equal(await page.locator("#profile-name").inputValue(), "未保存的示例");
  assert.equal(await page.locator("#candidate-profile-note").getAttribute("data-state"), "dirty");
  assert.equal(host.calls.some(({ method }) => method === "workspace.writeText"), false);
  await focus(instruction);
  await page.keyboard.press("Meta+Enter");
  assert.equal(await page.evaluate(() => window.__headless.sendClicks), 1);
  await focus(command);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#session-bridge").isHidden(), true);
});

test("a second-page CLI ID selects only its job or resume on a narrow panel and stays safe after removal", async t => {
  const folder = "跨团队岗位和定制简历的长期项目-上海组";
  const project = join(await tempProject(t), folder);
  await mkdir(project);
  const title = "平台工程师（跨团队协作与分布式系统性能优化）".repeat(3);
  const jobs = Array.from({ length: 12 }, (_, i) => ({
    id: "job-target-" + i, company: "北岸数字基础设施研发中心".repeat(4), title, status: "saved",
    description: "岗位职责：优化客户端体验。任职要求：有跨团队协作经验。".repeat(18) +
      (i === 0 ? "参考 job-target-5" : ""),
  }));
  const versions = Array.from({ length: 12 }, (_, i) => ({
    versionId: "resume-" + i, title, kind: "base", markdown: "# 示例简历 " + i,
  }));
  const data = { schemaVersion: 2, careerLibraryMigrationVersion: 1, jobs, versions,
    resume: versions[0], selectedJobId: jobs[0].id };
  await writeFile(join(project, snapshotPath), JSON.stringify(data));
  const command = ["run", "get_job_search_context", "--summary"];
  const first = (await cli(command, { cwd: project })).json.result;
  const second = (await cli([...command, "--cursor", String(first.jobs.nextCursor)], { cwd: project })).json.result;
  const jobId = second.jobs.items[0].id, resumeId = second.resumes.items[0].id;
  const { page, host } = await panel(t, project);
  await page.setViewportSize({ width: 320, height: 680 });
  const returnToLookup = async (input, id, focus) => {
    await page.evaluate(() => window.__headless.setVisible(false));
    await page.evaluate(() => window.__headless.setVisible(true));
    assert.equal(await input.inputValue(), id);
    assert.equal(await page.locator(focus + ":focus").count(), 1);
    const label = page.locator("#workspace-label");
    assert.ok(await label.isVisible(), "the project name remains visible after resuming");
    assert.equal(await label.getAttribute("title"), folder, "the full folder name is available without its parent path");
    assert.equal((await label.textContent()).trim().replace(/\s+/gu, " "), folder + " · 已连接");
    assert.ok(await label.evaluate(node => {
      const box = node.getBoundingClientRect();
      const name = node.querySelector("#workspace-name").firstChild;
      const suffix = document.createRange();
      suffix.setStart(name, name.length - 3);
      suffix.setEnd(name, name.length);
      const tail = suffix.getBoundingClientRect();
      return tail.width > 0 && tail.left >= box.left && tail.right <= box.right + 1 &&
        box.top >= 0 && box.bottom <= document.querySelector(".topbar").getBoundingClientRect().bottom &&
        box.left >= document.querySelector(".brand").getBoundingClientRect().right &&
        box.right <= document.querySelector(".top-actions").getBoundingClientRect().left &&
        document.documentElement.scrollWidth <= innerWidth;
    }), "the distinguishing suffix stays visible between the brand and activity button");
  };
  const go = view => page.locator(`.side-nav [data-view-target="${view}"]`).click();
  await go("dashboard");
  const search = page.locator("#job-search-query");
  await search.fill(jobId);
  assert.deepEqual(await page.locator("#job-list .job-card").evaluateAll(cards => cards.map(c => c.dataset.jobId)), [jobId]);
  await page.locator("#job-status-filter").selectOption("applied");
  assert.equal(await page.locator("#job-list .job-card").count(), 0);
  await search.press("Enter");
  await page.waitForSelector("#job-detail-title:focus", { timeout: 2000 });
  assert.equal(await page.locator("#job-detail-content").getAttribute("data-reader-job-id"), jobId);
  assert.equal(await page.locator("#job-detail-id").textContent(), jobId);
  await returnToLookup(search, jobId, "#job-detail-title");
  assert.ok(await page.locator(".job-detail-hero").evaluate(node => node.scrollWidth <= node.clientWidth));

  await go("resumes");
  await page.locator('[data-resume-workspace="versions"]').click();
  const versionSearch = page.locator("#resume-version-search");
  await versionSearch.fill(resumeId);
  await versionSearch.press("Enter");
  const card = page.locator("#resume-version-list .resume-version-card");
  assert.equal(await card.count(), 1);
  assert.equal(await card.locator(".record-id").textContent(), resumeId);
  assert.ok(await card.evaluate(node => node === document.activeElement));
  assert.ok(await card.locator("button").evaluateAll(buttons => buttons.every(button =>
    button.offsetHeight >= 36 && button.getBoundingClientRect().right <= window.innerWidth)));
  assert.ok(await card.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal(await card.locator("[data-open-resume-version-id]").getAttribute("data-open-resume-version-id"), resumeId);
  assert.equal(await page.locator("#resume-editor").inputValue(), versions[0].markdown, "lookup does not restore another resume");
  await page.setViewportSize({ width: 390, height: 680 });
  await returnToLookup(versionSearch, resumeId, ".resume-version-card");
  await page.setViewportSize({ width: 320, height: 680 });

  data.jobs = jobs.filter(job => job.id !== jobId);
  data.versions = versions.filter(v => v.versionId !== resumeId);
  await writeFile(join(project, snapshotPath), JSON.stringify(data));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.locator("#resume-version-list [role=status]").waitFor({ timeout: 2600 });
  assert.equal(await versionSearch.inputValue(), resumeId);
  assert.equal(await page.locator("#resume-version-list button").count(), 0);
  await go("dashboard");
  assert.equal(await search.inputValue(), jobId);
  await search.press("Enter");
  assert.ok(await page.locator("#job-list [role=status]").evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.top > document.querySelector(".side-nav").getBoundingClientRect().bottom &&
      rect.bottom <= window.innerHeight;
  }));
  assert.equal(await page.locator("#job-list .job-card").count(), 0);
  assert.equal(await page.locator("#job-detail-content").isVisible(), false);
  assert.ok(await page.locator("#update-application").isDisabled());
  assert.ok(await page.locator("#delete-job").isDisabled());
  await search.fill("id:参考");
  assert.equal(await page.locator("#job-list .job-card").count(), 0);
  await search.fill("参考");
  assert.equal(await page.locator("#job-list .job-card").getAttribute("data-job-id"), "job-target-0");
  assert.equal(await readFile(join(project, snapshotPath), "utf8"), JSON.stringify(data));
  assert.equal(host.calls.some(c => c.method === "workspace.writeText" || c.method === "agent.submitPrompt"), false);
});

test("CLI summary puts exact IDs before longer prefixes and opens the same records at 320px", async t => {
  const project = await tempProject(t);
  const indexes = [10, 11, 12, 13, 14, 15, 1];
  const jobs = indexes.map(n => ({
    id: "岗位 " + n, company: "北岸", title: "同名工程师", status: "saved",
    description: "岗位职责：优化客户端体验。任职要求：有跨团队协作经验。".repeat(18) + "PRIVATE_MARKER",
  }));
  const versions = indexes.map(n => ({
    versionId: "简历 " + n, title: "北岸 同名简历", kind: "base", markdown: "# PRIVATE_MARKER " + n,
  }));
  await writeFile(join(project, snapshotPath), JSON.stringify({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, jobs, versions,
    resume: versions[0], selectedJobId: jobs[0].id, selectedBaseResumeId: versions[0].versionId,
  }));
  const before = await fileInventory(project);
  const { page, host } = await panel(t, project);
  await page.setViewportSize({ width: 320, height: 640 });
  const read = async (query, cursor = 0) => {
    const receipt = await cli(["run", "get_job_search_context", "--summary", "--search", query, "--cursor", String(cursor)], { cwd: project });
    assert.doesNotMatch(receipt.stdout + receipt.stderr, /PRIVATE_MARKER/);
    return receipt.json.result;
  };
  for (const [field, prefix] of [["jobs", "岗位"], ["resumes", "简历"]]) {
    const query = "　" + prefix + " 1 ";
    const first = (await read(query))[field];
    assert.equal(first.total, 7);
    assert.equal(first.nextCursor, 5);
    const second = (await read(query, first.nextCursor))[field];
    assert.equal(second.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items].map(item => item.id),
      [1, 10, 11, 12, 13, 14, 15].map(n => prefix + " " + n));
    const job = field === "jobs";
    await page.locator(job ? '.side-nav [data-view-target="dashboard"]' : '.side-nav [data-view-target="resumes"]').click();
    if (!job) await page.locator('[data-resume-workspace="versions"]').click();
    const input = page.locator(job ? "#job-search-query" : "#resume-version-search");
    await input.fill(first.items[0].id);
    await input.press("Enter");
    const target = page.locator(job ? "#job-detail-id" : ".resume-version-card:focus .record-id");
    assert.equal(await target.textContent({ timeout: 2000 }), prefix + " 1");
    await assert.rejects(invoke(page, "get_job_search_context", job
      ? { scope: "job", job_id: "　 " } : { scope: "resume", resume_id: "　 " }), /不能为空白/);
  }
  assert.equal(host.calls.some(call => call.method === "workspace.writeText"), false);
  assert.deepEqual(await fileInventory(project), before);
});

async function filteredJobPanel(t) {
  const project = await tempProject(t);
  const data = { schemaVersion: 2, careerLibraryMigrationVersion: 1, selectedJobId: "job-0",
    jobs: [0, 1].map(i => ({
      id: "job-" + i, company: "北岸", title: "Frontend " + i, status: "applied",
      description: "岗位职责：优化客户端体验。任职要求：有跨团队协作经验。".repeat(12),
    })),
  };
  await writeFile(join(project, snapshotPath), JSON.stringify(data));
  const { page, host } = await panel(t, project);
  await page.setViewportSize({ width: 320, height: 680 });
  const go = view => page.locator(`.side-nav [data-view-target="${view}"]`).click();
  const search = page.locator("#job-search-query");
  const checkResults = async (query, ids) => {
    const args = ["run", "get_job_search_context", "--summary", "--search", query];
    assert.deepEqual((await cli(args, { cwd: project })).json.result.jobs.items.map(job => job.id), ids);
    assert.equal(await search.inputValue(), query);
    assert.deepEqual(await page.locator("#job-list .job-card").evaluateAll(cards => cards.map(c => c.dataset.jobId)), ids);
    assert.deepEqual(await page.locator("#job-list .job-card.active").evaluateAll(cards => cards.map(c => c.dataset.jobId)), ids.slice(0, 1));
    assert.equal(await page.locator("#job-detail-content").getAttribute("data-reader-job-id"), ids[0] || "");
  };
  await go("dashboard");
  return { project, data, page, host, go, search, checkResults };
}

test("CLI job replacement and deletion preserve the Session draft without silently reusing its target", async t => {
  const { project, data, page, host } = await filteredJobPanel(t);
  const open = page.locator("#open-session-bridge");
  const input = page.locator("#session-instruction");
  const preview = page.locator("#session-prompt-preview");
  const send = page.locator("#send-session-instruction");
  const rebind = page.locator("#session-quick-actions button");
  const draft = "只用于原岗位的未发送草稿";
  await page.evaluate(() => {
    window.__headless.sendClicks = 0;
    document.querySelector("#send-session-instruction").addEventListener("click", event => {
      event.stopImmediatePropagation();
      window.__headless.sendClicks++;
    }, { capture: true });
  });
  const refresh = async name => {
    await page.evaluate(() => window.__headless.setVisible(false));
    data.profile = { name };
    await writeFile(join(project, snapshotPath), JSON.stringify(data));
    await page.evaluate(() => window.__headless.setVisible(true));
    await page.waitForFunction(name => document.querySelector("#profile-name").value === name, name, { timeout: 2500 });
  };
  await open.press("Enter");
  await input.fill(draft);
  await input.evaluate(field => field.setSelectionRange(2, 6, "backward"));
  data.jobs[1].title = "其他岗位";
  await refresh("无关变更");
  assert.equal(await send.isEnabled(), true);
  assert.match(await preview.textContent(), /"job_id":"job-0"/);
  data.jobs[0].company = "替换公司";
  await refresh("原 ID 换岗");
  assert.equal(await send.isDisabled(), true);
  assert.deepEqual(await input.evaluate(field => [field.value, field.selectionStart, field.selectionEnd,
    field.selectionDirection, document.activeElement === field]), [draft, 2, 6, "backward", true]);
  assert.doesNotMatch(await preview.textContent(), /job-0/);
  await page.keyboard.press("Control+Enter");
  assert.match(await rebind.innerText(), /替换公司.*job-0/);
  await rebind.press("Enter");
  assert.equal(await send.isEnabled(), true);
  assert.match(await preview.textContent(), /替换公司/);
  assert.equal(await input.inputValue(), draft);
  await input.press("Escape");
  data.jobs.shift();
  data.selectedJobId = "job-1";
  await refresh("原岗位已删除");
  await open.press("Enter");
  assert.equal(await send.isDisabled(), true);
  assert.equal(await input.inputValue(), draft);
  assert.doesNotMatch(await preview.textContent(), /job-0|job-1/);
  await page.keyboard.press("Meta+Enter");
  assert.match(await rebind.innerText(), /其他岗位.*job-1/);
  await rebind.press("Enter");
  assert.match(await preview.textContent(), /"job_id":"job-1"/);
  assert.equal(await input.inputValue(), draft);
  assert.equal(await page.evaluate(() => window.__headless.sendClicks), 0);
  assert.equal(host.calls.some(call => ["workspace.writeText", "agent.submitPrompt"].includes(call.method)), false);
});

test("a profile conflict holds the job instruction until the external target can be checked", async t => {
  const { project, data, page } = await filteredJobPanel(t);
  await page.locator("#open-session-bridge").press("Enter");
  const input = page.locator("#session-instruction");
  const send = page.locator("#send-session-instruction");
  await input.fill("不应自动换岗的草稿");
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator("#edit-candidate-profile").press("Enter");
  await page.locator("#profile-name").fill("未保存的姓名");
  await page.evaluate(() => window.__headless.setVisible(false));
  data.jobs.shift();
  data.selectedJobId = "job-1";
  data.profile = { name: "外部姓名" };
  await writeFile(join(project, snapshotPath), JSON.stringify(data));
  await page.evaluate(() => window.__headless.setVisible(true));
  const conflict = page.locator("#project-sync-conflict");
  await conflict.waitFor({ timeout: 2500 });
  assert.equal(await page.locator("#profile-name").inputValue(), "未保存的姓名");
  assert.equal(await send.isDisabled(), true);
  assert.match(await page.locator("#session-context-detail").textContent(), /同步冲突/);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#reload-project-conflict").press("Enter");
  await conflict.waitFor({ state: "hidden", timeout: 2500 });
  assert.equal(await page.locator("#profile-name").inputValue(), "外部姓名");
  assert.equal(await input.inputValue(), "不应自动换岗的草稿");
  assert.equal(await send.isDisabled(), true);
  assert.match(await page.locator("#session-quick-actions").textContent(), /job-1/);
});

test("CLI keyword results still match the actionable job after off-page edits and removal", async t => {
  const { project, data, page, host, go, search, checkResults } = await filteredJobPanel(t);
  const query = "北岸 FRONTEND 0";
  await search.fill(query);
  await checkResults(query, ["job-0"]);
  const refreshWhileAway = async name => {
    await go("resumes");
    data.profile = { name };
    await writeFile(join(project, snapshotPath), JSON.stringify(data));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(name => document.querySelector("#profile-name").value === name, name, { timeout: 3000 });
    await go("dashboard");
  };
  data.jobs[0].title = "平台开发";
  data.jobs[1].title = "Frontend 0";
  await refreshWhileAway("模拟更新");
  await checkResults(query, ["job-1"]);
  data.jobs.pop();
  await refreshWhileAway("模拟删除");
  await checkResults(query, []);
  assert.equal(await page.locator("#job-detail-content").isVisible(), false);
  assert.equal(await page.locator("#update-application").isDisabled(), true);
  assert.equal(await page.locator("#delete-job").isDisabled(), true);
  assert.equal(host.calls.some(c => c.method === "workspace.writeText" || c.method === "agent.submitPrompt"), false);
});

test("CLI stage keywords keep the original application draft on failure and advance the list only on success", async t => {
  const { page, host, search, checkResults } = await filteredJobPanel(t);
  const query = "北岸 FRONTEND 已投递";
  await search.fill(query);
  await checkResults(query, ["job-0", "job-1"]);
  await page.locator(".application-disclosure summary").click();
  const note = page.locator("#application-note");
  await note.fill("只属于第一条的合成备注");
  await page.locator("#application-stage").selectOption("interviewing");
  const save = page.locator("#update-application");
  host.failWrites = true;
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled, undefined, { timeout: 3000 });
  await checkResults(query, ["job-0", "job-1"]);
  assert.equal(await note.inputValue(), "只属于第一条的合成备注");
  host.failWrites = false;
  await save.click();
  await page.waitForFunction(() => !document.querySelector("#update-application").disabled, undefined, { timeout: 3000 });
  await checkResults(query, ["job-1"]);
  assert.equal(await note.inputValue(), "");
  for (const keyword of ["面试中", "interviewing"]) {
    await search.fill(keyword);
    await checkResults(keyword, ["job-0"]);
  }
  assert.match(await page.locator("#application-history").textContent(), /只属于第一条的合成备注/);
});

test("CLI updates refresh untouched profile inputs and preserve real edits on return", async t => {
  const project = await tempProject(t);
  const replace = (name, role) => writeFile(join(project, snapshotPath), JSON.stringify({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name, role },
  }));
  await replace("初始姓名", "初始方向");
  const { page, host } = await panel(t, project);
  await page.locator('.side-nav [data-view-target="materials"]').press("Enter");
  await page.locator("#edit-candidate-profile").press("Enter");
  const name = page.locator("#profile-name");
  const visible = value => page.evaluate(value => window.__headless.setVisible(value), value);
  await visible(false);
  await replace("外部更新姓名", "新方向");
  await visible(true);
  await page.waitForFunction(() => document.querySelector("#side-profile-name").textContent === "外部更新姓名",
    undefined, { timeout: 2500 });
  assert.equal(await name.inputValue(), "外部更新姓名");
  assert.equal(await name.evaluate(input => input === document.activeElement &&
    input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
  assert.equal(await page.locator("#profile-role").inputValue(), "新方向");
  assert.equal(await page.locator("#candidate-profile-note").getAttribute("data-state"), "stable");
  await name.fill("未提交的姓名");
  await name.evaluate(input => input.setSelectionRange(1, 4, "backward"));
  await visible(false);
  await replace("第二次外部更新", "另一方向");
  const latest = await fileInventory(project);
  await visible(true);
  await page.locator("#project-sync-conflict").waitFor({ timeout: 2500 });
  assert.deepEqual(await name.evaluate(input => [input.value, input.selectionStart, input.selectionEnd,
    input.selectionDirection, document.activeElement === input]), ["未提交的姓名", 1, 4, "backward", true]);
  await page.locator('[data-data-workspace="sync"]').press("Enter");
  await page.locator("#project-details > summary").press("Enter");
  await page.locator("#sync-project-context").press("Enter");
  assert.equal(await name.inputValue(), "未提交的姓名");
  assert.equal(host.calls.some(call => call.method === "workspace.writeText"), false);
  assert.deepEqual(await fileInventory(project), latest);
});

test("CLI updates reload a clean Panel and preserve a dirty Panel through conflict", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  await run(project, "save_candidate_context", candidateInput);
  await run(project, "save_resume_draft", resumeInput);
  const { page, host } = await panel(t, project);
  assert.equal(await page.locator(".view.active").getAttribute("id"), "view-resumes");
  assert.equal(await page.locator("#resume-title").innerText(), resumeInput.title);
  const edit = await page.locator('[data-resume-mode="edit"]').boundingBox();
  assert.ok(edit && edit.y > 0 && edit.y + edit.height <= page.viewportSize().height);
  const updatedCandidate = { ...candidateInput, profile: { ...candidateInput.profile, name: "Externally Updated Candidate" } };
  await run(project, "save_candidate_context", updatedCandidate);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#profile-name").value === "Externally Updated Candidate");
  assert.equal((await invoke(page, "get_job_search_context", { scope: "candidate" })).profile.name, "Externally Updated Candidate");

  host.failWrites = true;
  await page.evaluate(() => {
    const editor = document.querySelector("#resume-editor");
    editor.value = "# Private unsaved local edit\n\nThis text must remain recoverable.";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector("#project-snapshot-error").textContent.includes("fixture write unavailable"));
  const winner = { ...candidateInput, profile: { ...candidateInput.profile, name: "CLI Winner" } };
  await run(project, "save_candidate_context", winner);
  const committed = await readFile(join(project, snapshotPath), "utf8");
  host.failWrites = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#project-snapshot-state").textContent.includes("发现外部更新"));
  assert.match(await page.locator("#resume-editor").inputValue(), /Private unsaved local edit/);
  await page.locator('.side-nav [data-view-target="materials"]').click();
  await page.locator('[data-data-workspace="sync"]').click();
  await page.evaluate(() => { document.querySelector("#project-details").open = true; });
  await page.locator("#save-project-snapshot").click();
  await page.locator("#toast").filter({ hasText: "仍未能写入项目" }).waitFor();
  await page.waitForFunction(() => document.querySelector("#project-snapshot-state").textContent.includes("发现外部更新"));
  assert.equal(await readFile(join(project, snapshotPath), "utf8"), committed);
  assert.equal((await readSnapshot(project)).profile.name, "CLI Winner");
});


for (const sharded of [false, true]) test(`career library Tools and CLI preserve the same ${sharded ? "sharded" : "direct"} facts, immutable versions and legacy resume state`, async t => {
  const panelProject = await tempProject(t), cliProject = await tempProject(t);
  await cli(["init", "--project", panelProject]);
  await run(panelProject, "save_candidate_context", candidateInput);
  await run(panelProject, "save_resume_draft", resumeInput);
  if (sharded) {
    const scope = await createNodeWorkspaceScope(panelProject);
    const previousSnapshot = await scope.call("workspace.readText", { path: snapshotPath });
    const root = await readSnapshot(panelProject);
    root.jobResearch = Array.from({ length: 30 }, (_, index) => ({ id: `unrelated-research-${index}`, report: "Preserved unrelated research. ".repeat(1600) }));
    const prepared = prepareProjectSnapshotDocuments(root);
    assert.ok(prepared.shards.length > 1);
    await writeProjectSnapshotDocuments(prepared, { scope, previousSnapshot });
  }
  await cp(panelProject, cliProject, { recursive: true });
  const original = await readSnapshot(panelProject);
  const { page } = await panel(t, panelProject);
  const facts = [
    { source: { id: "career-source-parity", provider: "slack", connectionId: "synthetic-connection", externalId: "synthetic-thread", title: "Synthetic source", excerpt: "Private synthetic source text." }, confirmation: "I confirm this synthetic source." },
    { episode: { id: "career-episode-parity", title: "Synthetic decision", decision: "Use immutable files", reason: "Protect readers", tradeoffs: "Extra files", sourceIds: ["career-source-parity"] }, confirmation: "I confirm this synthetic experience." },
    { qa: { id: "career-qa-parity", episodeId: "career-episode-parity", category: "decision", question: "Why immutable files?", answer: "My factual decision was to protect concurrent readers.", draftAnswer: "An independently editable expression.", sourceIds: ["career-source-parity"] }, confirmation: "I confirm this actual synthetic answer." },
  ];
  const equalState = async label => {
    const left = normalizeInvocation(await readSnapshot(panelProject));
    const right = normalizeInvocation(await readSnapshot(cliProject));
    // Integrity hashes cover timestamps. Both histories are verified by the
    // historical read below; equality here compares their complete domain data.
    for (const state of [left, right]) for (const version of state.careerLibraryVersions) delete version.sha256;
    assert.deepEqual(left, right, label);
    assert.equal(left.resume.markdown, original.resume.markdown, "private career changes never rewrite the public resume");
    assert.deepEqual(left.jobResearch, original.jobResearch, "unrelated shards survive every adapter write");
    if (sharded) for (const project of [panelProject, cliProject]) assert.ok(JSON.parse(await readFile(join(project, snapshotPath), "utf8")).artifactStorage.shards.length > 1);
  };
  for (const input of facts) {
    const tool = await invoke(page, "save_candidate_context", input);
    const command = (await run(cliProject, "save_candidate_context", input)).json;
    assert.equal(tool.projectSaved, true); assert.equal(command.ok, true);
    await equalState(Object.keys(input)[0]);
  }
  const beforePreview = await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]);
  const previewInput = { library_version: { action: "preview" } };
  const toolPreview = await invoke(page, "save_candidate_context", previewInput);
  const cliPreview = (await run(cliProject, "save_candidate_context", previewInput)).json.result;
  assert.equal(toolPreview.preview, true); assert.equal(cliPreview.preview, true);
  assert.deepEqual(toolPreview.counts, cliPreview.counts);
  assert.deepEqual(await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]), beforePreview, "version previews are byte-for-byte read-only");
  const versionInput = { library_version: { action: "save", id: "career-version-parity", title: "Synthetic conversational version" } };
  await invoke(page, "save_candidate_context", versionInput);
  await run(cliProject, "save_candidate_context", versionInput);
  await equalState("immutable named version");
  const historicalInput = { scope: "career_qa", qa_id: "career-qa-parity", version_id: "career-version-parity" };
  const toolHistory = await invoke(page, "get_job_search_context", historicalInput);
  const cliHistory = (await run(cliProject, "get_job_search_context", historicalInput)).json.result;
  assert.equal(toolHistory.historical, true); assert.equal(cliHistory.historical, true);
  assert.deepEqual(normalizeInvocation(toolHistory.careerQa), normalizeInvocation(cliHistory.careerQa));
  assert.equal(toolHistory.careerQa.items[0].answer, facts[2].qa.answer);

  const updatePath = "career-data/updates/parity.json";
  const update = { format: "codeshell.career-update", schemaVersion: 1,
    version: { id: "career-version-batch-parity", title: "Second synthetic discussion" }, sources: [], episodes: [],
    qa: [{ id: "career-qa-batch", question: "What remains unknown?", answer: "We have no measured production result.", draftAnswer: "An AI expression is not factual confirmation." }],
  };
  for (const project of [panelProject, cliProject]) {
    await mkdir(join(project, "career-data/updates"), { recursive: true });
    await writeFile(join(project, updatePath), JSON.stringify(update));
  }
  const beforeBatchPreview = await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]);
  const batchInput = { career_update: { action: "preview", path: updatePath } };
  const toolBatch = await invoke(page, "save_candidate_context", batchInput);
  const cliBatch = (await run(cliProject, "save_candidate_context", batchInput)).json.result;
  assert.deepEqual(await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]), beforeBatchPreview);
  await invoke(page, "save_candidate_context", { career_update: { action: "apply", path: updatePath, preview_token: toolBatch.preview_token } });
  await run(cliProject, "save_candidate_context", { career_update: { action: "apply", path: updatePath, preview_token: cliBatch.preview_token } });
  await equalState("JSON batch apply with version");
  const afterApply = await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]);
  await invoke(page, "save_candidate_context", { career_update: { action: "apply", path: updatePath, preview_token: toolBatch.preview_token } });
  await run(cliProject, "save_candidate_context", { career_update: { action: "apply", path: updatePath, preview_token: cliBatch.preview_token } });
  assert.deepEqual(await Promise.all([fileInventory(panelProject), fileInventory(cliProject)]), afterApply, "successful apply replay never overwrites subsequent edits");

  const legacy = { ...candidateInput, profile: { ...candidateInput.profile, name: "Compatible complete candidate update" } };
  await invoke(page, "save_candidate_context", legacy);
  await run(cliProject, "save_candidate_context", legacy);
  await equalState("legacy complete candidate still preserves career library");
  const saved = await readSnapshot(cliProject);
  assert.equal(saved.careerQa.find(item => item.id === "career-qa-batch").status, "draft");
  assert.equal(saved.careerLibraryVersions.length, 2);
});

async function careerSession(t) {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const source = id => ({ id: "career-source-" + id, title: "Source " + id, provider: "manual", excerpt: "Original " + id });
  const publish = (id, fields = {}) => run(project, "save_candidate_context", { source: { ...source(id), ...fields } });
  await publish("a");
  await publish("b");
  const { page } = await panel(t, project);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.locator('[data-career-record="career-source-a"]').click();
  const title = page.locator('[data-career-field="title"]');
  const excerpt = page.locator('[data-career-field="excerpt"]');
  const save = page.locator('[data-career-action="save"]');
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const reload = async () => {
    await refresh();
    const banner = page.locator("#project-sync-conflict");
    await banner.waitFor({ timeout: 2500 });
    page.once("dialog", dialog => dialog.accept());
    await page.locator("#reload-project-conflict").click();
    await banner.waitFor({ state: "hidden", timeout: 2500 });
  };
  const read = async id => (await readSnapshot(project)).sourceMaterials.find(record => record.id === "career-source-" + id);
  return { project, page, publish, title, excerpt, save, refresh, reload, read };
}

test("a CLI edit to a different source preserves desktop typing, selection and both saves", async t => {
  const { project, page, publish, title, save, refresh, read } = await careerSession(t);
  await title.fill("Keyboard draft");
  await title.evaluate(input => input.setSelectionRange(2, 6));
  await publish("b", { title: "New source B", excerpt: "Saved from CLI" });
  const afterCli = await fileInventory(project);
  await refresh();
  await page.locator('[data-career-record="career-source-b"]').filter({ hasText: "New source B" }).waitFor({ timeout: 2500 });
  assert.equal(await page.locator("#project-sync-conflict").isVisible(), false);
  assert.deepEqual(await title.evaluate(input => [document.activeElement === input, input.selectionStart, input.selectionEnd]), [true, 2, 6]);
  assert.deepEqual(await fileInventory(project), afterCli);
  await page.keyboard.insertText("AB");
  await save.press("Enter");
  await page.locator("#career-message").filter({ hasText: "已保存到项目" }).waitFor({ timeout: 2500 });
  assert.equal((await read("a")).title, "KeABrd draft");
  assert.equal((await read("b")).excerpt, "Saved from CLI");
});

test("a confirmed reload keeps both a desktop title edit and the new CLI source text", async t => {
  const { page, publish, title, excerpt, save, reload, read } = await careerSession(t);
  await title.fill("Only the title changed here");
  await publish("a", { excerpt: "External text to preserve" });
  await reload();
  assert.equal(await title.inputValue(), "Only the title changed here");
  assert.equal(await excerpt.inputValue(), "External text to preserve");
  await save.press("Enter");
  await page.locator("#career-message").filter({ hasText: "已保存到项目" }).waitFor({ timeout: 2500 });
  const record = await read("a");
  assert.equal(record.title, "Only the title changed here");
  assert.equal(record.excerpt, "External text to preserve");
});

test("same-field CLI conflicts survive reload until the user reviews the project value", async t => {
  const { project, page, publish, title, excerpt, save, reload, read } = await careerSession(t);
  await title.fill("Keep my title");
  await excerpt.fill("Local excerpt");
  await publish("a", { excerpt: "Conflicting CLI text" });
  const afterCli = await fileInventory(project);
  await reload();
  assert.equal(await page.locator("#career-conflict:focus").count(), 1);
  await save.press("Enter");
  const review = page.locator("#career-conflict");
  await review.waitFor({ timeout: 2000 });
  assert.match(await review.textContent(), /Conflicting CLI text/);
  assert.equal(await excerpt.inputValue(), "Local excerpt");
  assert.deepEqual(await fileInventory(project), afterCli);
  await page.reload();
  await review.waitFor({ timeout: 2500 });
  await review.locator('[data-career-action="use-project"]').press("Enter");
  assert.equal(await title.inputValue(), "Keep my title");
  assert.equal(await excerpt.inputValue(), "Conflicting CLI text");
  assert.deepEqual(await fileInventory(project), afterCli);
  await save.press("Enter");
  await page.locator("#career-message").filter({ hasText: "已保存到项目" }).waitFor({ timeout: 2500 });
  assert.equal((await read("a")).title, "Keep my title");
  assert.equal((await read("a")).excerpt, "Conflicting CLI text");
});

test("same-field CLI conflict review keeps local input without writing until keyboard save", async t => {
  const { project, page, publish, title, excerpt, save, reload, read } = await careerSession(t);
  await excerpt.fill("My chosen text");
  await publish("a", { title: "New external title", excerpt: "A different excerpt" });
  const afterCli = await fileInventory(project);
  await reload();
  await page.locator('[data-career-action="use-local"]').press("Enter");
  assert.equal(await title.inputValue(), "New external title");
  assert.equal(await excerpt.inputValue(), "My chosen text");
  assert.deepEqual(await fileInventory(project), afterCli);
  await save.press("Enter");
  await page.locator("#career-message").filter({ hasText: "已保存到项目" }).waitFor({ timeout: 2500 });
  const saved = await read("a");
  assert.equal(saved.title, "New external title");
  assert.equal(saved.excerpt, "My chosen text");
  assert.ok(saved.history.some(entry => entry.content.excerpt === "A different excerpt"));
});

test("a CLI refresh keeps the keyboard on the same source card when the list is reordered", async t => {
  const { page, publish, refresh } = await careerSession(t);
  const card = page.locator('[data-career-record="career-source-a"]');
  await card.focus();
  await publish("b", { title: "Another title", excerpt: "Another statement" });
  await refresh();
  await page.locator('[data-career-record="career-source-b"]').filter({ hasText: "Another title" }).waitFor({ timeout: 2500 });
  assert.equal(await card.evaluate(button => button === document.activeElement), true);
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('[data-career-field="title"]:focus').inputValue({ timeout: 2000 }), "Source a");
});

test("external CLI career facts reload a clean Panel but never overwrite an unsaved career editor", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const { page } = await panel(t, project);
  const source = { id: "career-source-external", provider: "manual", title: "External synthetic source", excerpt: "First durable fact." };
  await run(project, "save_candidate_context", { source });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.locator('[data-career-record="career-source-external"]').waitFor();
  const loaded = await invoke(page, "get_job_search_context", { scope: "career_sources", source_id: source.id });
  assert.equal(loaded.sourceMaterials.items[0].excerpt, source.excerpt);
  await page.locator('[data-career-record="career-source-external"]').click();
  await page.locator('[data-career-field="excerpt"]').fill("Unsaved private editor text must remain recoverable.");
  await run(project, "save_candidate_context", { source: { ...source, excerpt: "A competing CLI fact wins on disk." } });
  const winner = await fileInventory(project);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector("#project-snapshot-state").textContent.includes("发现外部更新"));
  assert.equal(await page.locator('[data-career-field="excerpt"]').inputValue(), "Unsaved private editor text must remain recoverable.");
  await page.locator('[data-career-action="save"]').click();
  await page.locator("#career-message").filter({ hasText: "保存失败" }).waitFor();
  assert.deepEqual(await fileInventory(project), winner, "the stale Panel cannot replace the CLI winner or its shards");
});

test("opening a migrated library and saving unrelated Tool or manual records preserves original oversized facts and extensions", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const scope = await createNodeWorkspaceScope(project);
  const previousSnapshot = await scope.call("workspace.readText", { path: snapshotPath });
  const originalSource = { id: "career-source-older-extended", provider: "manual", title: "Older raw source",
    excerpt: "Original long fact. ".repeat(1000), extension: { owner: "an-older-importer", verbatim: "Preserve this extension exactly." },
  };
  const prepared = prepareProjectSnapshotDocuments({ ...JSON.parse(previousSnapshot.content), careerLibraryMigrationVersion: 1, sourceMaterials: [originalSource] });
  await writeProjectSnapshotDocuments(prepared, { scope, previousSnapshot });
  const { page } = await panel(t, project);
  await invoke(page, "save_candidate_context", candidateInput);
  assert.deepEqual((await readSnapshot(project)).sourceMaterials, [originalSource]);
  await page.locator("#career-add").click();
  await page.locator('[data-career-field="title"]').fill("New manual synthetic source");
  await page.locator('[data-career-field="excerpt"]').fill("A separate new fact must not truncate older data.");
  await page.locator('[data-career-action="save"]').click();
  await page.locator("#career-message").filter({ hasText: "已保存" }).waitFor();
  assert.deepEqual((await readSnapshot(project)).sourceMaterials.find(item => item.id === originalSource.id), originalSource);
});

test("Tool and CLI reject schema-valid astral facts that exceed storage capacity without changing any project bytes", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const { page } = await panel(t, project);
  const input = { source: { provider: "manual", excerpt: "😀".repeat(8001) } };
  const before = await fileInventory(project);
  await assert.rejects(invoke(page, "save_candidate_context", input), /超过/);
  const command = await run(project, "save_candidate_context", input, { expectedExit: 2 });
  assert.match(command.json.error.message, /超过/);
  assert.deepEqual(await fileInventory(project), before);
});

for (const sharded of [false, true]) test(`shared job research CLI/Panel parity and evidence UI (${sharded ? "sharded" : "direct"})`, async t => {
  const { jobInput, researchInput, ctx } = await import("./fixtures/job-research-data.mjs");
  const { prepareJobOpportunities, saveJobResearch } = await import("../../../apps/job-hunt-hq/app/ops/jobs.mjs");
  const panelProject = await tempProject(t), cliProject = await tempProject(t);
  await cli(["init", "--project", panelProject]);
  const scope = await createNodeWorkspaceScope(panelProject);
  const previousSnapshot = await scope.call("workspace.readText", { path: snapshotPath });
  let snapshot = prepareJobOpportunities(JSON.parse(previousSnapshot.content), { jobs: [jobInput] }, ctx).snapshot;
  snapshot.jobs[0].status = "saved";
  snapshot.jobs[0].verification = { state: "verified_live", lastCheckedAt: ctx.now, checkedUrl: "https://example.invalid/jobs/1", sourceKind: "official", method: "browser-visible", evidenceExcerpt: "We are hiring TypeScript engineers." };
  snapshot.jobs[0].changeLog = [{ at: ctx.now, fields: ["description"], via: "save" }];
  snapshot.jobs[0].exclusion = { reasonCode: "location", note: "夹具排除标记" };
  snapshot = saveJobResearch(snapshot, researchInput, ctx).snapshot;
  if (sharded) snapshot.versions = Array.from({ length: 18 }, (_, index) => normalizeResumeRecord({ versionId: `history-jobs-${index}`, title: `History ${index}`, kind: "base", category: `History ${index}`, markdown: "# History\n\n" + "Public fixture evidence. ".repeat(900), updatedAt: "2025-01-01T00:00:00Z" }));
  await writeProjectSnapshotDocuments(prepareProjectSnapshotDocuments(snapshot), { scope, previousSnapshot });
  await cp(panelProject, cliProject, { recursive: true });
  const { page } = await panel(t, panelProject);
  const { id, ...input } = jobInput;
  for (const [name, args] of [["save_job_opportunities", { jobs: [input] }], ["save_job_research", researchInput]]) {
    assert.equal((await invoke(page, name, args)).projectSaved, true);
    assert.equal((await run(cliProject, name, args)).json.ok, true);
    assert.deepEqual(normalizeInvocation(await readSnapshot(panelProject)), normalizeInvocation(await readSnapshot(cliProject)), name);
  }
  // A later CLI receipt must survive browser normalization and the next Panel save.
  const receipt = { state: "verified_live", lastCheckedAt: ctx.now, checkedUrl: "https://example.invalid/jobs/1", sourceKind: "official", method: "browser-visible", evidenceExcerpt: "We are hiring TypeScript engineers." };
  await run(panelProject, "save_job_opportunities", { jobs: [{ ...input, verification: receipt }] });
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".app-shell").inert && document.querySelector("#draft-storage-status").textContent !== "正在连接草稿存储…", { timeout: 20000 });
  assert.equal((await invoke(page, "save_job_research", researchInput)).projectSaved, true);
  const saved = await readSnapshot(panelProject);
  assert.equal(saved.jobs[0].verification.state, "verified_live");
  assert.equal(saved.jobs[0].exclusion.reasonCode, "location");
  if (sharded) assert.ok(JSON.parse(await readFile(join(panelProject, snapshotPath), "utf8")).artifactStorage.shards.length > 0);
  await page.locator('[data-view-target="today"]').first().click();
  await page.locator("#open-job-digest").click();
  await page.locator("#today-job-digest").waitFor({ state: "visible" });
  assert.match(await page.locator("#today-job-digest").textContent(), /岗位研究日报/);
  assert.match(await page.locator("#today-job-digest").textContent(), /无法个性化/);
  await page.locator('.nav-item[data-view-target="dashboard"]').click();
  await page.locator('[data-view-target="research"]:visible').first().click();
  assert.match(await page.locator("#job-research-evidence").textContent(), /来源/);
  assert.match(await page.locator("#job-research-evidence").textContent(), /无法个性化/);
});
