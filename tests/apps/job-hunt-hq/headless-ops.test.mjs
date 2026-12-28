import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createNodeWorkspaceScope } from "../../../apps/job-hunt-hq/app/tools/node-workspace-scope.mjs";
import { main as invokeCli } from "../../../apps/job-hunt-hq/app/tools/job-hunt.mjs";
import { writeCareerLibraryVersion } from "../../../apps/job-hunt-hq/app/career-library-version-store.mjs";
import { hydrateProjectSnapshotDocuments, prepareProjectSnapshotDocuments, projectSnapshotShardDescriptors } from "../../../apps/job-hunt-hq/app/snapshot-sharding-model.mjs";
import { writeProjectSnapshotDocuments } from "../../../apps/job-hunt-hq/app/snapshot-storage.mjs";
import { applyOp, emptyProjectSnapshot } from "../../../apps/job-hunt-hq/app/snapshot-codec.mjs";
import { jobHuntOperations } from "../../../apps/job-hunt-hq/app/ops/index.mjs";
import { candidateInput, cli, cliPath, fileInventory, resumeInput, run, snapshotPath, tempProject } from "./fixtures/headless-runtime.mjs";

const exec = promisify(execFile);

test("CLI runs through a symbolic directory alias and emits the same operation JSON", async t => {
  const project = await tempProject(t);
  const packageAlias = join(project, "package-alias");
  await symlink(dirname(dirname(dirname(cliPath))), packageAlias, process.platform === "win32" ? "junction" : "dir");
  const direct = await exec(process.execPath, [cliPath, "ops"], { cwd: project });
  assert.equal(JSON.parse(direct.stdout).ok, true);
  assert.equal(direct.stderr, "");
  for (const flags of [[], ["--preserve-symlinks-main"]]) {
    const aliased = await exec(process.execPath, [...flags, join(packageAlias, "app/tools/job-hunt.mjs"), "ops"], { cwd: project });
    assert.equal(aliased.stdout, direct.stdout, "a path alias must execute rather than silently exit");
    assert.equal(aliased.stderr, "");
  }
});

test("async CLI imports never execute main with another, absent or unreadable entry path", async t => {
  const project = await tempProject(t);
  const driver = join(project, "import-driver.mjs");
  const moduleUrl = pathToFileURL(cliPath).href;
  await writeFile(driver, `
    const mode = process.argv[2];
    if (mode === "absent") process.argv.splice(1);
    if (mode === "missing") process.argv[1] = ${JSON.stringify(join(project, "missing-entry.mjs"))};
    if (mode === "invalid") process.argv[1] = "\\0";
    const cli = await import(${JSON.stringify(moduleUrl)});
    if (typeof cli.main !== "function") throw new Error("CLI export missing");
    process.stdout.write("imported\\n");
  `);
  for (const mode of ["driver", "absent", "missing", "invalid"]) {
    const imported = await exec(process.execPath, ["--unhandled-rejections=strict", driver, mode], { cwd: project });
    assert.equal(imported.stdout, "imported\n", mode);
    assert.equal(imported.stderr, "", mode);
  }
});

async function snapshot(project) {
  const root = JSON.parse(await readFile(join(project, snapshotPath), "utf8"));
  const documents = new Map();
  for (const descriptor of projectSnapshotShardDescriptors(root)) documents.set(descriptor.path, JSON.parse(await readFile(join(project, descriptor.path), "utf8")));
  return hydrateProjectSnapshotDocuments(root, documents);
}

test("CLI lists the shared manifest operations and reading an absent project never initializes it", async t => {
  const project = await tempProject(t);
  const manifest = JSON.parse(await readFile(new URL("../../../apps/job-hunt-hq/.codeshell-panel/panel.json", import.meta.url), "utf8"));
  const result = (await cli(["ops"], { cwd: project })).json;
  assert.equal(result.ok, true);
  assert.deepEqual(result.result.map(item => item.name).sort(), ["get_job_search_context", "save_candidate_context", "save_resume_draft", "save_resume_qa_answer", "save_job_opportunities", "save_job_research", "get_job_research_digest"].sort());
  for (const item of result.result) {
    const declared = manifest.agent.tools.find(tool => tool.name === item.name);
    assert.ok(item.description, `${item.name} has focused console help`);
    assert.deepEqual(item.inputSchema, (declared || jobHuntOperations[item.name]).inputSchema);
    assert.equal(item.readOnly, declared ? declared.readOnly : !jobHuntOperations[item.name].mutates);
  }
  const missing = await run(project, "get_job_search_context", { scope: "candidate" }, { expectedExit: 1 });
  assert.equal(missing.json.ok, false);
  assert.deepEqual(await fileInventory(project), {});
});

const countsCommand = ["run", "get_job_search_context", "--counts"];
const summaryCommand = ["run", "get_job_search_context", "--summary"];

test("CLI help and ops give a file-free, read-only start confined to the selected directory", async t => {
  const project = await tempProject(t);
  const nested = join(project, "empty directory");
  await mkdir(nested);
  await writeFile(join(project, snapshotPath), JSON.stringify({
    schemaVersion: 2, profile: { name: "private-name" },
    jobs: [{ id: "job-1", title: "private-title" }], selectedJobId: "job-1",
  }));
  const before = await fileInventory(project);
  const { example } = (await cli(["--help"], { cwd: nested })).json.result;
  assert.deepEqual(example, countsCommand);
  const { result: tools } = (await cli(["ops"], { cwd: nested })).json;
  assert.ok(tools.find(tool => tool.name === example[1]).description.includes(example.join(" ")));
  assert.ok(tools.find(tool => tool.name === example[1]).description.includes(summaryCommand.join(" ")));
  const empty = (await cli(example, { cwd: nested })).json.result;
  assert.equal(empty.initialized, false);
  assert.ok(Object.values(empty.counts).every(value => value === 0));
  const summaryEmpty = (await cli(summaryCommand, { cwd: nested })).json.result;
  assert.equal(summaryEmpty.initialized, false);
  assert.deepEqual(summaryEmpty.jobs.items, []);
  assert.deepEqual(summaryEmpty.resumes.items, []);
  assert.deepEqual(await readdir(nested), []);

  const summary = (await run(project, "get_job_search_context", { scope: "summary" })).json.result;
  assert.equal(summary.selectedJob.title, "private-title");
  const receipt = await cli([...example, "--project", project], { cwd: nested });
  assert.deepEqual(receipt.json.result, { initialized: true, counts: summary.counts });
  assert.equal(receipt.json.result.counts.jobs, 1);
  assert.doesNotMatch(receipt.stdout, /private-|job-1|job-hunt-headless-test/);
  assert.equal(receipt.stderr, "");
  assert.deepEqual(await fileInventory(project), before);
});

test("Chinese read-only help gives runnable examples for project counts and the job and resume summary", async t => {
  const project = await tempProject(t);
  const resume = { versionId: "v1", title: "PERSONAL_TITLE", kind: "base", markdown: "# PRIVATE_BODY" };
  await writeFile(join(project, snapshotPath), JSON.stringify({
    schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "PRIVATE_NAME" },
    jobs: Array.from({ length: 6 }, (_, i) => ({
      id: "job-" + i, status: i ? "saved" : "applied", title: "模拟岗位", description: "PRIVATE_JD",
    })),
    resume, versions: [resume],
  }));
  const before = await fileInventory(project);
  const invoke = args => invokeCli(args, { cwd: project });
  const { description, readOnly } = (await invoke(["ops"])).result.find(op => op.name === countsCommand[1]);
  assert.equal(readOnly, true);
  for (const word of ["求职", "计数", "岗位", "简历", "摘要"]) assert.ok(description.includes(word), word);
  assert.match(description, /标题.*姓名/);
  assert.match(description, /快照.*待补全线索/);
  const examples = [...description.matchAll(/「(run [^」]+)」/gu)].map(match => match[1].split(" "));
  assert.deepEqual(examples, [
    countsCommand, summaryCommand, [...summaryCommand, "--search", "已投递"], [...summaryCommand, "--cursor", "5"],
  ]);
  const results = [];
  for (const args of examples) results.push((await invoke(args)).result);
  const [counts, summary, search, next] = results;
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(counts), /PERSONAL_TITLE/);
  assert.equal(counts.counts.jobs, summary.jobs.total);
  assert.equal(counts.counts.resumes, summary.resumes.total);
  assert.equal(summary.resumes.items[0].title, "PERSONAL_TITLE");
  assert.deepEqual(search.jobs.items.map(job => job.id), ["job-0"]);
  assert.equal(next.jobs.cursor, summary.jobs.nextCursor);
  assert.equal(next.jobs.items[0].id, "job-5");
  assert.deepEqual(await fileInventory(project), before);
});

test("CLI summary searches across sharded job and resume history without exposing private fields", async t => {
  const project = await tempProject(t);
  const jobs = Array.from({ length: 126 }, (_, i) => ({
    id: "job-" + i, company: i === 125 ? "北岸" : "示例", title: "Frontend " + i, status: "saved",
    salary: "private-salary", source: "private-source", description: "private-jd".repeat(400),
    application: { note: "private-note" },
  }));
  const versions = Array.from({ length: 70 }, (_, i) => ({
    versionId: "resume-" + i, title: i === 69 ? "北岸 Frontend" : "简历 " + i,
    kind: "base", category: "private-category", markdown: "# private-markdown", notes: ["private-note"],
  }));
  const data = { schemaVersion: 2, careerLibraryMigrationVersion: 1, profile: { name: "private-name" },
    jobs, selectedJobId: "job-0", resume: versions[0], versions };
  const prepared = prepareProjectSnapshotDocuments(data);
  assert.ok(prepared.shards.length > 1);
  await writeProjectSnapshotDocuments(prepared, { scope: await createNodeWorkspaceScope(project) });
  const before = await fileInventory(project);
  const read = async (...args) => {
    const receipt = await cli([...summaryCommand, ...args], { cwd: project });
    assert.doesNotMatch(receipt.stdout + receipt.stderr, /private-|job-hunt-headless-test/);
    return receipt.json.result;
  };
  const first = await read();
  assert.equal(first.initialized, true);
  for (const field of ["jobs", "resumes"]) {
    assert.equal(first[field].items.length, 5);
    assert.equal(first[field].nextCursor, 5);
  }
  assert.equal(first.jobs.total, jobs.length);
  assert.equal(first.resumes.total, versions.length, "the active version is counted once");
  const second = await read("--cursor", "5");
  assert.equal(second.jobs.items[0].id, "job-5");
  assert.equal(second.resumes.items[0].id, "resume-5");
  const result = await read("--search", " 北岸  FRONTend ");
  assert.deepEqual(result.jobs.items, [{ id: "job-125", company: "北岸", title: "Frontend 125", status: "saved" }]);
  assert.deepEqual(result.resumes.items, [{ id: "resume-69", title: "北岸 Frontend", kind: "base", jobId: "" }]);
  assert.equal(result.jobs.nextCursor, null);
  assert.equal(result.resumes.nextCursor, null);
  const hidden = await read("--search", "private-");
  assert.equal(hidden.jobs.total + hidden.resumes.total, 0, "search cannot infer hidden content");
  const exact = (await run(project, "get_job_search_context", { scope: "job", job_id: result.jobs.items[0].id })).json;
  assert.equal(exact.result.job.description, jobs.at(-1).description, "explicit detail reads remain unchanged");
  assert.deepEqual(await fileInventory(project), before);
});

test("reused CLI rejects blank record IDs instead of falling back to private selections", async t => {
  const project = await tempProject(t);
  const request = join(project, "读取 指定记录.json");
  const root = join(project, snapshotPath);
  const data = {
    schemaVersion: 2, careerLibraryMigrationVersion: 1,
    selectedJobId: "岗位 甲", selectedBaseResumeId: "简历 甲", selectedInterviewSetId: "set-a",
    jobs: [{ id: "岗位 甲", description: "PRIVATE_MARKER" }],
    resume: { versionId: "简历 甲", kind: "base", markdown: "# PRIVATE_MARKER" },
    versions: [{ versionId: "简历 乙", kind: "base", markdown: "# 模拟正文" }],
    interviewSets: [{ id: "set-a", title: "PRIVATE_MARKER", questions: [{ bankQuestionId: "q" }] }],
    questionBank: [{ id: "q", question: "如何验证示例内容？", practiceAttempts: [{ id: "p", answer: "PRIVATE_MARKER" }] }],
    sourceMaterials: [{ id: "source", title: "PRIVATE_MARKER", status: "confirmed" }],
  };
  await writeFile(root, JSON.stringify(data));
  const read = async input => {
    await writeFile(request, JSON.stringify(input));
    return invokeCli(["run", "get_job_search_context", "--input-file", request], { cwd: project });
  };
  for (const [scope, field] of [
    ["job", "job_id"], ["resume", "resume_id"], ["interview", "interview_set_id"],
    ["interview", "bank_question_id"], ["interview", "mock_session_id"],
    ["practice", "practice_attempt_id"], ["career_sources", "source_id"],
    ["career_episodes", "episode_id"], ["career_qa", "qa_id"],
  ]) {
    await assert.rejects(read({ scope, [field]: " \t　 ", ...(scope === "practice" ? { bank_question_id: "q" } : {}) }), error => {
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.ok(error.message.includes(field));
      assert.doesNotMatch(error.message, /PRIVATE_MARKER/);
      return true;
    });
  }
  assert.equal((await read({ scope: "resume", resume_id: "　简历 乙  " })).result.resume.versionId, "简历 乙");
  assert.equal((await read({ scope: "resume" })).result.resume.versionId, "简历 甲");
  assert.equal((await read({ scope: "job" })).result.job.id, "岗位 甲");
  assert.equal(await readFile(root, "utf8"), JSON.stringify(data));
  assert.deepEqual((await readdir(project)).sort(), [snapshotPath, "读取 指定记录.json"]);
});

test("reused CLI keeps complete Unicode IDs distinct in summary, private details and linked records", async t => {
  const project = await tempProject(t);
  const request = join(project, "指定记录.json");
  const root = join(project, snapshotPath);
  const prefix = "job-" + "😺".repeat(48); // 100 UTF-16 units
  const full = prefix + "😺".repeat(48); // 100 Unicode code points
  const quoted = 'job-"甲"';
  const ids = [full, prefix, prefix.slice(0, 80), quoted];
  const data = {
    schemaVersion: 2, careerLibraryMigrationVersion: 1,
    jobs: ids.map((id, i) => ({ id, description: "PRIVATE_JOB_" + i })),
    resume: { versionId: full, kind: "base", markdown: "PRIVATE_RESUME_0" },
    versions: [
      ...ids.map((versionId, i) => ({ versionId, kind: "base", markdown: "PRIVATE_RESUME_" + i })),
      { versionId: "linked", kind: "variant", jobId: full, baseResumeId: full, markdown: "PRIVATE_VARIANT" },
    ],
  };
  await writeFile(root, JSON.stringify(data));
  const read = async (scope, id) => {
    await writeFile(request, JSON.stringify({ scope, [scope + "_id"]: id }));
    return (await invokeCli(["run", "get_job_search_context", "--input-file", request], { cwd: project })).result;
  };
  for (const scope of ["job", "resume"]) {
    for (const id of ["a".repeat(101), prefix + "错号", full + "尾", JSON.stringify(quoted)]) {
      await assert.rejects(read(scope, id), error => {
        assert.equal(error.code, "INVALID_ARGUMENT");
        assert.doesNotMatch(error.message, /PRIVATE_|错号/);
        return true;
      });
    }
    for (const [index, id] of ids.entries()) {
      const record = (await read(scope, id))[scope];
      assert.equal(record.description ?? record.markdown, "PRIVATE_" + scope.toUpperCase() + "_" + index);
    }
  }
  const details = await read("resume", "linked");
  assert.equal(details.job.description, "PRIVATE_JOB_0");
  assert.equal(details.baseResume.markdown, "PRIVATE_RESUME_0");
  const { result } = await invokeCli(summaryCommand, { cwd: project });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.deepEqual(result.jobs.items.map(item => item.id), ids);
  assert.deepEqual(result.resumes.items.map(item => item.id), [...ids, "linked"]);
  assert.equal(result.resumes.items.at(-1).jobId, full);
  assert.equal(await readFile(root, "utf8"), JSON.stringify(data));

  data.jobs.push({ id: "a".repeat(100) + "PRIVATE_MARKER" });
  await writeFile(root, JSON.stringify(data));
  await assert.rejects(invokeCli(summaryCommand, { cwd: project }), { code: "INVALID_SNAPSHOT", message: /编号超过/ });
  assert.equal(await readFile(root, "utf8"), JSON.stringify(data));
  data.jobs.pop();
  data.resume.versionId = full + "PRIVATE_MARKER";
  await writeFile(root, JSON.stringify(data));
  await assert.rejects(read("resume", full), { code: "INVALID_SNAPSHOT", message: /编号超过/ });
  assert.equal(await readFile(root, "utf8"), JSON.stringify(data));
});

test("CLI summary finds desktop application stages without exposing free-form status text", async t => {
  const project = await tempProject(t);
  const jobs = [
    { id: "old", status: "PRIVATE_MARKER-status" },
    { id: "agent-job-1", status: "saved" },
    { id: "agent-job-2", status: "saved", statusUpdatedAt: "2026-01-01T00:00:00Z" },
    { id: "interview", status: "interviewing", application: { nextAction: "PRIVATE_MARKER 已撤回" } },
    ...Array.from({ length: 6 }, (_, i) => ({ id: "job-" + i, status: "applied" })),
  ].map(job => ({ company: "北岸", title: "Frontend", ...job }));
  await writeFile(join(project, snapshotPath), JSON.stringify({ schemaVersion: 2, jobs }));
  const before = await fileInventory(project);
  const invoke = args => invokeCli(args, { cwd: project });
  const query = async (...args) => {
    const receipt = await invoke([...summaryCommand, ...args]);
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_MARKER/);
    return receipt.result.jobs;
  };
  const { description, readOnly } = (await invoke(["ops"])).result.find(op => op.name === summaryCommand[1]);
  assert.equal(readOnly, true);
  assert.match(description, /申请进度/);
  assert.ok(description.includes(summaryCommand.join(" ") + " --search 已投递"));
  await assert.rejects(query("--cursor", "PRIVATE_MARKER"), { code: "INVALID_ARGUMENT" });
  assert.deepEqual((await query()).items.map(item => item.status), ["inbox", "inbox", "saved", "interviewing", "applied"]);
  assert.deepEqual((await query("--search", "待筛选")).items.map(item => item.id), ["old", "agent-job-1"]);
  assert.equal((await query("--search", "感兴趣")).items[0].id, "agent-job-2");
  assert.equal((await query("--search", "面试中")).items[0].id, "interview");
  const applied = await query("--search", "已投递");
  assert.deepEqual(applied, await query("--search", "applied"));
  assert.equal(applied.total, 6);
  assert.equal(applied.nextCursor, 5);
  const next = await query("--search", "北岸 FRONTEND 已投递", "--cursor", String(applied.nextCursor));
  assert.deepEqual(next.items, [{ id: "job-5", company: "北岸", title: "Frontend", status: "applied" }]);
  for (const keyword of ["PRIVATE_MARKER", "已撤回"]) assert.equal((await query("--search", keyword)).total, 0);
  assert.deepEqual(await fileInventory(project), before);
});

test("CLI summary options cannot change a file request, a write command or the counts projection", async t => {
  const project = await tempProject(t);
  for (const args of [
    [...countsCommand, "--summary"], [...countsCommand, "--search", "foo"],
    [...summaryCommand, "--summary"], [...summaryCommand, "--trace", "fixture"],
    [...summaryCommand, "--search", " "], [...summaryCommand, "--search", "a".repeat(201)],
    [...summaryCommand, "--cursor", "-1"], [...summaryCommand, "--cursor", "1.5"],
    ["init", "--summary"], ["run", "get_job_research_digest", "--summary"],
  ]) await cli(args, { cwd: project, expectedExit: 2 });
  await cli(summaryCommand, { cwd: project, input: { scope: "candidate" }, expectedExit: 2 });
  await cli(["run", "save_candidate_context", "--summary"], { cwd: project, input: candidateInput, expectedExit: 2 });
  assert.deepEqual(await readdir(project), []);
});

test("CLI counts cannot combine with input files, write commands or tracking flags", async t => {
  const project = await tempProject(t);
  await cli(["init"], { cwd: project });
  const before = await fileInventory(project);
  for (const args of [
    ["run", "save_candidate_context", "--counts"],
    ["run", "get_job_research_digest", "--counts"],
    ["init", "--counts"],
    [...countsCommand, "--counts"],
    [...countsCommand, "--session", "test"],
    [...countsCommand, "--trace", "test"],
  ]) await cli(args, { cwd: project, expectedExit: 2 });
  await cli(countsCommand, { cwd: project, input: { scope: "candidate" }, expectedExit: 2 });
  await cli(["run", "save_candidate_context", "--counts"], { cwd: project, input: candidateInput, expectedExit: 2 });
  assert.deepEqual(await fileInventory(project), before);
});

test("CLI never echoes broken snapshot text and the next counts request rereads the repaired file", async t => {
  const project = await tempProject(t);
  const root = join(project, snapshotPath);
  const broken = "PRIVATE_marker_is_not_json";
  await writeFile(root, broken);
  for (const receipt of [
    await run(project, "get_job_search_context", { scope: "summary" }, { expectedExit: 1 }),
    await cli(countsCommand, { cwd: project, expectedExit: 1 }),
  ]) {
    assert.doesNotMatch(receipt.stdout + receipt.stderr, /PRIVATE/);
    assert.equal(receipt.json.error.code, "INVALID_SNAPSHOT");
    assert.match(receipt.json.error.message, /job-hunt-panel\.json/);
  }
  assert.equal(await readFile(root, "utf8"), broken);
  await writeFile(root, JSON.stringify({ schemaVersion: 2, jobs: [] }));
  const result = (await cli(countsCommand, { cwd: project })).json.result;
  assert.equal(result.initialized, true);
  assert.equal(result.counts.jobs, 0);
});

test("reused CLI rejects damaged UTF-8 instead of matching a private record with a replacement character", async t => {
  const project = await tempProject(t);
  const file = join(project, "PRIVATE_INPUT.json");
  const root = join(project, snapshotPath);
  const read = ["run", "get_job_search_context", "--input-file", file];
  const invoke = args => invokeCli([...args, "--project", project], { cwd: project });
  const id = "编号-\uFFFD";
  const data = {
    schemaVersion: 2, careerLibraryMigrationVersion: 1,
    jobs: [{ id, description: "PRIVATE_FORM" }],
    versions: [{ versionId: id, kind: "base", markdown: "PRIVATE_RESUME" }],
  };
  const damage = value => Buffer.concat(JSON.stringify(value).split("\uFFFD")
    .flatMap((part, index) => index ? [Buffer.from([0xff]), Buffer.from(part)] : [Buffer.from(part)]));
  for (const scope of ["job", "resume"]) {
    const request = { scope, [scope + "_id"]: id };
    await writeFile(root, JSON.stringify(data));
    await writeFile(file, damage(request));
    await assert.rejects(invoke(read), { code: "INVALID_ARGUMENT", message: /input-file.*UTF-8/ });
    assert.deepEqual(await readFile(file), damage(request));
    await writeFile(file, JSON.stringify(request));
    const broken = damage(data);
    await writeFile(root, broken);
    for (const args of [countsCommand, summaryCommand, read]) {
      await assert.rejects(invoke(args), error => {
        assert.equal(error.code, "INVALID_SNAPSHOT");
        assert.match(error.message, /job-hunt-panel\.json.*UTF-8/);
        assert.doesNotMatch(error.message, /PRIVATE_|job-hunt-headless-test/);
        return true;
      });
    }
    assert.deepEqual(await readFile(root), broken);
    await writeFile(root, JSON.stringify(data));
    assert.equal((await invoke(countsCommand)).result.counts.jobs, 1);
    assert.equal((await invoke(summaryCommand)).result.resumes.items[0].id, id);
    const record = (await invoke(read)).result[scope];
    assert.equal(record.id || record.versionId, id);
  }
});

test("reused CLI keeps an inaccessible project directory private and reads it after recovery", async t => {
  const cwd = await tempProject(t);
  const project = join(cwd, "PRIVATE_FOLDER");
  await writeFile(join(cwd, "read.json"), JSON.stringify({ scope: "job", job_id: "one" }));
  const detail = ["run", "get_job_search_context", "--input-file", "read.json"];
  const invoke = args => invokeCli([...args, "--project", project], { cwd });
  for (const args of [countsCommand, summaryCommand, detail]) {
    await assert.rejects(invoke(args), error => {
      assert.equal(error.code, "ENOENT");
      assert.match(error.message, /项目目录/);
      assert.doesNotMatch(error.message, /PRIVATE_|job-hunt-headless-test/);
      return true;
    });
  }
  await mkdir(project);
  assert.equal((await invoke(countsCommand)).result.initialized, false);
  assert.deepEqual(await readdir(project), []);
  await writeFile(join(project, snapshotPath), JSON.stringify({ schemaVersion: 2, jobs: [{ id: "one" }] }));
  assert.equal((await invoke(detail)).result.job.id, "one");
});

test("reused CLI reports package manifest failures without paths or JSON snippets and recovers", async t => {
  const project = await tempProject(t);
  const installed = join(project, "PRIVATE_INSTALL");
  await cp(dirname(dirname(dirname(cliPath))), installed, { recursive: true });
  const { main } = await import(pathToFileURL(join(installed, "app/tools/job-hunt.mjs")));
  const manifest = join(installed, ".codeshell-panel/panel.json");
  const original = await readFile(manifest);
  const read = () => main(countsCommand, { cwd: project });
  await rm(manifest);
  for (const code of ["ENOENT", "OPERATION_FAILED"]) {
    if (code === "OPERATION_FAILED") await writeFile(manifest, "PRIVATE_MARKER");
    await assert.rejects(read(), error => {
      assert.equal(error.code || "OPERATION_FAILED", code);
      assert.match(error.message, /panel\.json/);
      assert.doesNotMatch(error.message, /PRIVATE_|job-hunt-headless-test/);
      return true;
    });
  }
  await writeFile(manifest, original);
  assert.equal((await read()).result.initialized, false);
  assert.deepEqual(await readdir(project), ["PRIVATE_INSTALL"]);
});

test("reused CLI reports only schema locations for bad requests, flags and stale record IDs", async t => {
  const project = await tempProject(t);
  const marker = "PRIVATE_MARKER";
  const file = join(project, "request.json");
  const request = ["--input-file", file];
  const read = ["run", "get_job_search_context", ...request];
  const invoke = command => invokeCli([...command, "--project", project], { cwd: project });
  await writeFile(join(project, snapshotPath), JSON.stringify({ schemaVersion: 2, jobs: [{ id: "one" }] }));
  for (const [command, input, hint] of [
    [read, marker, /input-file.*JSON/],
    [read, { [marker]: true }, /arguments: unknown field/],
    [["observe", ...request], { action: "status", runId: "fixture", [marker]: true }, /arguments: unknown field/],
    [["run", "save_candidate_context", ...request], { ...candidateInput, profile: { name: "Test", ["bad\n" + marker]: "" } }, /arguments\.profile: unknown field/],
    [["run", marker, ...request], {}, /ops/],
    [[...summaryCommand, "--" + marker, "x"], {}, /参数/],
    [[...summaryCommand, "--cursor", marker], {}, /--cursor/],
    [read, { scope: "job", job_id: marker }, /未找到岗位/],
    [read, { scope: "resume", resume_id: marker }, /未找到简历/],
    [read, { scope: "career_versions", version_id: "career-version-" + marker }, /version_id/],
    [read, { scope: "career_qa", qa_id: marker }, /职业资料/],
  ]) {
    await writeFile(file, typeof input === "string" ? input : JSON.stringify(input));
    const before = await fileInventory(project);
    await assert.rejects(invoke(command), error => {
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /PRIVATE_MARKER/);
      return true;
    });
    assert.deepEqual(await fileInventory(project), before);
  }
  await writeFile(file, JSON.stringify({ scope: "job", job_id: "one" }));
  assert.equal((await invoke(read)).result.job.id, "one");
});

test("historical reads keep malformed text and absolute paths out of errors and recover in the same process", async t => {
  const project = join(await tempProject(t), "PRIVATE_MARKER");
  await mkdir(project);
  const scope = await createNodeWorkspaceScope(project);
  const version = await writeCareerLibraryVersion({ id: "career-version-PRIVATE_MARKER" }, {
    sourceMaterials: Array.from({ length: 30 }, (_, id) => ({ id: String(id), excerpt: "资料".repeat(6000) })),
    careerQa: [{ id: "question", question: "why?", answer: "fixture", status: "confirmed" }],
  }, { scope });
  await writeFile(join(project, snapshotPath), JSON.stringify({ schemaVersion: 2, careerLibraryVersions: [version] }));
  await writeFile(join(project, "req.json"), JSON.stringify({ scope: "career_qa", version_id: version.id }));
  const read = () => invokeCli(["run", "get_job_search_context", "--input-file", "req.json", "--project", project], { cwd: project });
  const manifest = JSON.parse(await readFile(join(project, version.path), "utf8"));
  for (const path of [version.path, manifest.root.artifactStorage.shards[0].path]) {
    const target = join(project, path);
    const original = await readFile(target);
    await rm(target);
    for (const code of ["ENOENT", "INVALID_ARGUMENT"]) {
      if (code === "INVALID_ARGUMENT") await writeFile(target, "PRIVATE_MARKER");
      await assert.rejects(read(), error => {
        assert.equal(error.code, code);
        assert.match(error.message, /知识库版本/);
        assert.doesNotMatch(error.message, /PRIVATE_MARKER/);
        return true;
      });
    }
    await writeFile(target, original);
    assert.equal((await read()).result.historical, true);
  }
});

test("CLI rejects broken shard indexes and names only trusted relative files on read errors", async t => {
  const marker = "PRIVATE_MARKER";
  const project = join(await tempProject(t), marker);
  await mkdir(project);
  const root = join(project, snapshotPath);
  const check = async (command, code, hint) => {
    const before = await fileInventory(project);
    const receipt = await cli([...command, "--project", project], { cwd: project, expectedExit: 1 });
    assert.doesNotMatch(receipt.stdout + receipt.stderr, /PRIVATE_MARKER/);
    assert.equal(receipt.json.error.code, code);
    assert.match(receipt.json.error.message, hint);
    assert.deepEqual(await fileInventory(project), before);
  };
  await check(["run", "get_job_search_context", "--input-file", marker], "ENOENT", /--input-file/);
  await check(["observe", "--input-file", marker], "ENOENT", /--input-file/);
  await writeFile(join(project, "request.json"), "{}");
  await check(["run", "get_job_search_context", "--input-file", "request.json"], "ENOENT", /job-hunt-panel\.json/);
  await writeFile(root, JSON.stringify({ schemaVersion: 2, profile: { [marker]: null } }));
  await check(countsCommand, "INVALID_SNAPSHOT", /profile/);
  for (const artifactStorage of [false, 0, "", null]) {
    await writeFile(root, JSON.stringify({ schemaVersion: 2, jobs: [], artifactStorage }));
    await check(summaryCommand, "OPERATION_FAILED", /分片索引无效/);
  }
  const shard = { field: "jobs", kind: "array", part: 1, total: 1, count: 1, path: marker };
  const snapshot = { schemaVersion: 2, artifactStorage: { schemaVersion: 1, generation: "a", shards: [shard] } };
  await writeFile(root, JSON.stringify(snapshot));
  await check(countsCommand, "OPERATION_FAILED", /artifactStorage\.shards\[0\]/);
  shard.path = "career-data/panel-shards/a/jobs-001.json";
  await writeFile(root, JSON.stringify(snapshot));
  await check(countsCommand, "ENOENT", /jobs-001\.json/);
});

test("explicit init creates the project once and context reads leave every persisted byte alone", async t => {
  const project = await tempProject(t);
  assert.equal((await cli(["init", "--project", project])).json.ok, true);
  const initial = await fileInventory(project);
  assert.equal(JSON.parse(initial[snapshotPath]).schemaVersion, 2);
  await cli(["init", "--project", project]);
  assert.deepEqual(await fileInventory(project), initial, "repeated initialization must not overwrite existing source files or root");
  const template = Object.keys(initial).find(path => path.startsWith("career-data/") && path.endsWith(".md"));
  assert.ok(template, "initialization includes candidate source templates");
  await rm(join(project, template));
  await cli(["init", "--project", project]);
  assert.deepEqual(await fileInventory(project), initial, "partial initialization resumes by creating only missing scaffolding");
  await run(project, "save_candidate_context", candidateInput);
  const beforeRead = await fileInventory(project);
  const result = (await run(project, "get_job_search_context", { scope: "candidate" })).json;
  assert.equal(result.ok, true);
  assert.equal(result.result.profile.name, candidateInput.profile.name);
  assert.deepEqual(await fileInventory(project), beforeRead);
});

test("invalid schema arguments fail before durable writes, including nested and unknown fields", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const before = await fileInventory(project);
  const cases = [
    ["get_job_search_context", { scope: "not-a-scope" }],
    ["get_job_search_context", { limit: 0 }],
    ["get_job_search_context", { unexpected: true }],
    ["save_candidate_context", { ...candidateInput, profile: { name: 42 } }],
    ["save_candidate_context", { ...candidateInput, profile: { ...candidateInput.profile, name: "😀".repeat(51) } }],
    ["save_candidate_context", { ...candidateInput, work_history: [{ ...candidateInput.work_history[0], achievements: ["😀".repeat(501)] }] }],
    ["save_candidate_context", { ...candidateInput, repositories: [{ name: "missing summary" }] }],
    ["save_candidate_context", { ...candidateInput, profile: { ...candidateInput.profile, api_key: "must-not-write" } }],
    ["save_resume_draft", { ...resumeInput, resume_kind: "made-up" }],
    ["save_resume_draft", { ...resumeInput, candidate_questions: [{ ...resumeInput.candidate_questions[0], category: "made-up" }] }],
    ["save_resume_qa_answer", { resume_id: "unknown", question_id: "unknown", status: "answered", answer: "a", source_refs: [] }],
  ];
  for (const [op, input] of cases) {
    const result = await run(project, op, input, { expectedExit: 2 });
    assert.equal(result.json.ok, false, op);
    assert.deepEqual(await fileInventory(project), before, `${op} must fail without modifying durable data`);
  }
  await cli(["run", "unmigrated-operation", "--project", project], { input: {}, expectedExit: 2 });
  await cli(["run", "save_candidate_context", "--project", project, "--trace", "trace-a"], { input: { ...candidateInput, trace_id: "trace-b" }, expectedExit: 2 });
  assert.deepEqual(await fileInventory(project), before);
});

test("resume decision answers stay private and concurrent CLI updates retain both questions", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  await run(project, "save_candidate_context", candidateInput);
  await run(project, "save_resume_draft", resumeInput);
  const original = await snapshot(project);
  const answer = question_id => ({ resume_id: original.resume.versionId, question_id, status: "answered", answer: `Candidate confirmed ${question_id}.`, source_refs: [`user:resume-qa:${question_id}`], suggested_change: "Keep this proposed change private." });
  await Promise.all([run(project, "save_resume_qa_answer", answer("qa-decision")), run(project, "save_resume_qa_answer", answer("qa-scope"))]);
  const updated = await snapshot(project);
  assert.equal(updated.resume.markdown, original.resume.markdown);
  assert.equal(updated.resume.candidateQuestions.filter(item => item.status === "answered").length, 2);
  assert.equal(updated.resume.candidateQuestions.find(item => item.id === "qa-decision").category, "decision");
  assert.doesNotMatch(updated.resume.markdown, /Candidate confirmed|proposed change/);
  assert.equal(updated.resume.source, "cli");
  assert.equal(updated.resume.sessionId, "fixture-session");
});

test("CLI preserves unrelated sharded data and rejects damaged or future roots without overwriting them", async t => {
  const project = await tempProject(t);
  await cli(["init", "--project", project]);
  const scope = await createNodeWorkspaceScope(project);
  const previousSnapshot = await scope.call("workspace.readText", { path: snapshotPath });
  const initial = JSON.parse(previousSnapshot.content);
  // Valid durable items with a large total payload force real shard hydration.
  const questionBank = Array.from({ length: 80 }, (_, index) => ({ id: `question-${index}`, question: `Question ${index}?`, status: "ready", notes: "fixture".repeat(2000) }));
  const prepared = prepareProjectSnapshotDocuments({ ...initial, questionBank });
  assert.ok(prepared.shards.length > 1);
  await writeProjectSnapshotDocuments(prepared, { scope, previousSnapshot });
  await run(project, "save_candidate_context", candidateInput);
  assert.deepEqual((await snapshot(project)).questionBank, questionBank);
  const shardedRoot = JSON.parse(await readFile(join(project, snapshotPath), "utf8"));
  const shardPath = projectSnapshotShardDescriptors(shardedRoot)[0].path;
  const shardContent = await readFile(join(project, shardPath), "utf8");
  await writeFile(join(project, shardPath), "PRIVATE_damaged_shard");
  const damaged = await fileInventory(project);
  for (const receipt of [
    await run(project, "save_candidate_context", candidateInput, { expectedExit: 1 }),
    await cli(countsCommand, { cwd: project, expectedExit: 1 }),
  ]) {
    assert.equal(receipt.json.error.code, "INVALID_SNAPSHOT");
    assert.match(receipt.json.error.message, /分片/);
    assert.doesNotMatch(receipt.stdout + receipt.stderr, /PRIVATE/);
  }
  assert.deepEqual(await fileInventory(project), damaged, "unreadable shards cannot become an empty writable state");
  await writeFile(join(project, shardPath), shardContent);
  for (const content of ["{broken-json", ...[
    { schemaVersion: 999, profile: { name: "future" } },
    { schemaVersion: 2, profile: "wrong shape" },
    { schemaVersion: 2, resume: [] },
    { schemaVersion: 2, jobs: {} },
    { schemaVersion: 2, versions: "wrong shape" },
  ].map(value => JSON.stringify(value))]) {
    await writeFile(join(project, snapshotPath), content);
    const before = await fileInventory(project);
    await run(project, "save_candidate_context", candidateInput, { expectedExit: 1 });
    assert.deepEqual(await fileInventory(project), before);
  }
});

test("one root conflict replays the operation on fresh data and a second conflict remains visible", async () => {
  for (const alwaysConflict of [false, true]) {
    let data = emptyProjectSnapshot(), attempts = 0, runs = 0;
    const current = () => ({ content: JSON.stringify(data), modifiedAt: attempts + 1, revision: `revision-${attempts}` });
    const scope = {
      check() {},
      async call(method, params) {
        assert.equal(params.path, snapshotPath);
        if (method === "workspace.readText") return current();
        assert.equal(method, "workspace.writeText");
        attempts += 1;
        if (attempts === 1 || alwaysConflict) {
          data = { ...data, jobLeads: [{ id: "concurrent-lead", title: "Winner's independently saved lead" }] };
          throw Object.assign(new Error("concurrent root write"), { code: "REVISION_CONFLICT" });
        }
        data = JSON.parse(params.content);
        return current();
      },
    };
    const operation = { ...jobHuntOperations.save_candidate_context, run(...args) { runs += 1; return jobHuntOperations.save_candidate_context.run(...args); } };
    const pending = applyOp(scope, operation, candidateInput, { now: "2026-10-13T00:00:00Z", uid: prefix => `${prefix}-fixture`, source: "cli", sessionId: "fixture-session" });
    if (alwaysConflict) await assert.rejects(pending, error => error.code === "REVISION_CONFLICT");
    else {
      const result = await pending;
      assert.equal(result.result.projectSaved, true);
      assert.equal(data.profile.name, candidateInput.profile.name);
      assert.equal(data.jobLeads[0].id, "concurrent-lead");
    }
    assert.equal(attempts, 2, "one retry is bounded");
    assert.equal(runs, 2, "business operation is recomputed after the conflict");
  }
});

test("pure operations leave caller-owned state and arguments intact even when validation fails", () => {
  const freeze = value => {
    if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
  };
  let id = 0;
  const ctx = { now: "2026-10-13T00:00:00Z", uid: prefix => `${prefix}-${++id}`, source: "cli", sessionId: "fixture-session" };
  let state = emptyProjectSnapshot();
  const execute = (name, args) => {
    const before = structuredClone(state), input = structuredClone(args);
    freeze(state); freeze(args);
    const output = jobHuntOperations[name].run(state, args, ctx);
    assert.deepEqual(state, before, name);
    assert.deepEqual(args, input, name);
    assert.notEqual(output.snapshot, state);
    return output;
  };
  state = execute("save_candidate_context", structuredClone(candidateInput)).snapshot;
  state = execute("save_resume_draft", structuredClone(resumeInput)).snapshot;
  state = execute("save_resume_qa_answer", { resume_id: state.resume.versionId, question_id: "qa-decision", status: "answered", answer: "I chose immutable generations.", source_refs: ["user:resume-qa:qa-decision"] }).snapshot;
  const before = structuredClone(state);
  assert.throws(() => jobHuntOperations.save_candidate_context.run(freeze(state), { ...candidateInput, repositories: [{ name: "invalid missing summary" }] }, ctx));
  assert.deepEqual(state, before);
  const read = execute("get_job_search_context", { scope: "candidate" });
  read.result.profile.name = "Caller mutated its own returned object";
  assert.equal(state.profile.name, candidateInput.profile.name);
});

test("Node workspace rejects escapes and symlinks before reading or changing outside files", async t => {
  const project = await tempProject(t), outside = await tempProject(t);
  const secret = join(outside, "outside.txt");
  await writeFile(secret, "outside bytes");
  const scope = await createNodeWorkspaceScope(project);
  for (const path of [secret, "../outside.txt", "career-data/../../outside.txt", "career-data\\outside.txt", ".hidden/file.json", "career-data/.hidden.json"]) {
    await assert.rejects(scope.call("workspace.readText", { path }));
    await assert.rejects(scope.call("workspace.writeText", { path, content: "changed", expectedModifiedAt: null }));
  }
  await symlink(outside, join(project, "linked"));
  await symlink(secret, join(project, "leaf.txt"));
  for (const path of ["linked/outside.txt", "leaf.txt"]) {
    await assert.rejects(scope.call("workspace.readText", { path }));
    await assert.rejects(scope.call("workspace.writeText", { path, content: "changed", expectedModifiedAt: null }));
  }
  assert.equal(await readFile(secret, "utf8"), "outside bytes");
  const outsideBefore = await fileInventory(outside);
  await assert.rejects(scope.call("workspace.writeText", { path: "linked/new.json", content: "{}", expectedModifiedAt: null }));
  assert.deepEqual(await fileInventory(outside), outsideBefore);
  await symlink(project, join(outside, "project-link"));
  await assert.rejects(createNodeWorkspaceScope(join(outside, "project-link")), error => error.code === "UNSAFE_PATH");
});

test("Node workspace stops using a project root after its directory is replaced", async t => {
  const project = await tempProject(t), moved = project + "-moved";
  t.after(() => rm(moved, { recursive: true, force: true }));
  await writeFile(join(project, "existing.txt"), "original project bytes");
  const scope = await createNodeWorkspaceScope(project);
  await rename(project, moved);
  await mkdir(project);
  await writeFile(join(project, "existing.txt"), "replacement project bytes");
  assert.throws(() => scope.check(), error => error.code === "UNSAFE_PATH");
  await assert.rejects(scope.call("workspace.readText", { path: "existing.txt" }), error => error.code === "UNSAFE_PATH");
  await assert.rejects(scope.call("workspace.writeText", { path: "new.json", content: "{}", expectedModifiedAt: null }), error => error.code === "UNSAFE_PATH");
  assert.deepEqual(await fileInventory(project), { "existing.txt": "replacement project bytes" });
  assert.deepEqual(await fileInventory(moved), { "existing.txt": "original project bytes" });
});

test("Node workspace create-only and root compare-and-set preserve a competing winner", async t => {
  const project = await tempProject(t);
  const first = await createNodeWorkspaceScope(project), second = await createNodeWorkspaceScope(project);
  await first.call("workspace.writeText", { path: snapshotPath, content: "initial", expectedModifiedAt: null });
  await assert.rejects(second.call("workspace.writeText", { path: snapshotPath, content: "clobber", expectedModifiedAt: null }));
  const previous = await first.call("workspace.readText", { path: snapshotPath });
  await first.call("workspace.writeText", { path: snapshotPath, content: "winner", expectedRevision: previous.revision, expectedModifiedAt: previous.modifiedAt });
  await assert.rejects(second.call("workspace.writeText", { path: snapshotPath, content: "loser", expectedRevision: previous.revision, expectedModifiedAt: previous.modifiedAt }), error => error.code === "REVISION_CONFLICT");
  assert.equal(await readFile(join(project, snapshotPath), "utf8"), "winner");
  const beforeRace = await first.call("workspace.readText", { path: snapshotPath });
  const competing = await Promise.allSettled([first, second].map((scope, index) => scope.call("workspace.writeText", { path: snapshotPath, content: `race-${index}`, expectedRevision: beforeRace.revision, expectedModifiedAt: beforeRace.modifiedAt })));
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(competing.filter(result => result.status === "rejected").length, 1);
  await mkdir(join(project, "career-data", "panel-shards"), { recursive: true });
  await first.call("workspace.writeText", { path: "career-data/panel-shards/example.json", content: "{}", expectedModifiedAt: null });
  assert.equal((await first.call("workspace.list", { path: "career-data/panel-shards" })).entries[0].name, "example.json");
});

test("Node workspace waits for the common Host file lock before checking the revision", async t => {
  const project = await tempProject(t), path = "Concurrent.JSON";
  const scope = await createNodeWorkspaceScope(project);
  await scope.call("workspace.writeText", { path, content: "before", expectedModifiedAt: null });
  const previous = await scope.call("workspace.readText", { path });
  const hash = createHash("sha256").update(path.normalize("NFC").toLowerCase()).digest("hex");
  const lock = join(project, `.codeshell-workspace-write-${hash}.lock`);
  await mkdir(lock);
  let settled = false;
  const writing = scope.call("workspace.writeText", { path, content: "stale writer", expectedRevision: previous.revision });
  const receipt = writing.then(value => { settled = true; return value; }, error => { settled = true; return error; });
  try {
    await new Promise(done => setTimeout(done, 75));
    assert.equal(settled, false, "a Host-held lock blocks the CLI commit without blocking the event loop");
    assert.equal((await scope.call("workspace.readText", { path })).content, "before");
    await writeFile(join(project, path), "Host winner");
  } finally {
    await rm(lock, { recursive: true });
  }
  assert.equal((await receipt).code, "REVISION_CONFLICT");
  assert.equal((await scope.call("workspace.readText", { path })).content, "Host winner");
  assert.deepEqual(Object.keys(await fileInventory(project)), [path], "a rejected writer releases only its own lock");
});

test("Node write locks preserve the operation failure and never remove a replacement owner", async t => {
  const project = await tempProject(t), scope = await createNodeWorkspaceScope(project);
  const originalError = new Error("original operation failure");
  const lock = join(project, ".job-hunt-write.lock");
  await assert.rejects(scope.withWriteLock(async () => { throw originalError; }), error => error === originalError);
  await assert.rejects(access(lock), error => error.code === "ENOENT", "normal release preserves the original thrown value");
  await assert.rejects(scope.withWriteLock(async () => {
    await rename(lock, join(project, ".old-owner.lock"));
    await mkdir(lock);
    throw originalError;
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, originalError);
    assert.equal(error.errors[0], originalError);
    assert.equal(error.errors[1].code, "UNSAFE_PATH");
    return true;
  });
  assert.equal((await lstat(lock)).isDirectory(), true, "the replacement owner's lock remains untouched");
});
