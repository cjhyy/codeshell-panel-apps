import { observe, observationInputSchema } from "./observation-runner.mjs";
import { validatePanelToolInput } from "../tool-input-validation.mjs";
import { isUtf8 } from "node:buffer";
import { readFile, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APPLICATION_STAGE_LABELS, normalizeJobApplication } from "../application-model.mjs";
import { contextIdTooLong } from "../job-search-context-model.mjs";
import { jobHuntOperations } from "../ops/index.mjs";
import { collectResumeRecords, resumeRecordId } from "../resume-model.mjs";
import {
  applyOp,
  emptyProjectSnapshot,
  projectSnapshotPayload,
  readProjectSnapshot,
} from "../snapshot-codec.mjs";
import { prepareProjectSnapshotDocuments } from "../snapshot-sharding-model.mjs";
import { writeProjectSnapshotDocuments } from "../snapshot-storage.mjs";
import { PROJECT_CANDIDATE_TEMPLATE_PATHS } from "../project-bootstrap.mjs";
import { createNodeWorkspaceScope, findJobHuntProject } from "./node-workspace-scope.mjs";

const observationTaskSchema = { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50 } } };
const observationSchema = observationInputSchema(observationTaskSchema);

const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });
const countsCommand = "run get_job_search_context --counts";
const summaryCommand = "run get_job_search_context --summary";
const summaryUsage = `${summaryCommand} [--search 关键词] [--cursor N]`;
const contextDescription = [
  `「${countsCommand}」只显示求职项目的初始化状态和记录数量。`,
  `「${summaryCommand}」列出岗位和简历摘要，每类最多 5 条。索引标题可能含姓名，共享屏幕时可只看计数。`,
  "两者都只读已保存的快照，无需输入文件。桌面会把缺少完整 JD 的岗位归入“待补全线索”。",
  `搜索申请进度可用桌面的投递阶段，例如「${summaryCommand} --search 已投递」，也可搜“面试中”。`,
  "含空格的关键词用引号括起，完整 ID 匹配优先。",
  `翻页时在原命令后加 --cursor 和非空的 nextCursor 值，例如「${summaryCommand} --cursor 5」。`,
  "改用 --input-file req.json 读取详情，可能包含私人资料。读取单条岗位或简历时，省略 job_id 或 resume_id 可能返回当前选中的记录。",
].join("");
const readDescriptions = {
  get_job_search_context: contextDescription,
  get_job_research_digest: "使用 --input-file req.json 读取已保存岗位和调研摘要，结果可能包含私人经历及问答原文。",
};
const usage = `job-hunt.mjs ops | ${countsCommand} [--project dir] | ${summaryUsage} [--project dir] | run <op> --input-file req.json [--project dir] [--session id] [--trace id] | init [--project dir] | observe --input-file req.json [--project dir]`;

// Panel write operations reuse the manifest contract; CLI-only read operations declare their schema in the registry.
export function validateToolInput(value, schema, path = "arguments") {
  try { return validatePanelToolInput(schema, value, path); }
  catch (error) {
    // Keep the schema path, but a misspelled key may itself contain personal data.
    throw invalid(error.message.replace(/: unknown field [\s\S]*$/u, ": unknown field"));
  }
}

async function readRequest(cwd, options, command) {
  let raw;
  try {
    raw = await readFile(resolve(cwd, options["input-file"]));
  } catch (error) {
    throw Object.assign(new Error("无法读取 --input-file，请检查文件路径和权限"), { code: error.code });
  }
  if (command === "observe" && raw.length > 65536) throw invalid("观察输入超过64KiB");
  // Lossy decoding could make a damaged ID select a real record containing U+FFFD.
  if (!isUtf8(raw)) throw invalid("input-file 不是有效 UTF-8，请检查编码");
  try { return JSON.parse(raw.toString("utf8")); }
  catch { throw invalid("input-file 不是有效 JSON"); }
}

async function readManifest(packageRoot) {
  // Both filesystem and JSON parser errors can contain private input.
  let bytes;
  try { bytes = await readFile(join(packageRoot, ".codeshell-panel/panel.json")); }
  catch (error) {
    throw Object.assign(new Error("无法读取安装包清单 panel.json，请检查安装包和权限"), { code: error.code });
  }
  if (!isUtf8(bytes)) throw new Error("安装包清单 panel.json 不是有效 UTF-8");
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("安装包清单 panel.json 不是有效 JSON"); }
}

function parse(argv) {
  const [command, ...remaining] = argv;
  if (!["ops", "init", "run", "observe"].includes(command)) throw invalid(`用法：${usage}`);
  const operation = command === "run" ? remaining.shift() : null;
  if (command === "run" && (!operation || operation.startsWith("--")))
    throw invalid("run 必须指定操作名");
  const options = {};
  const allowed =
    command === "observe" ? ["project", "input-file"] : command === "run"
      ? ["project", "input-file", "session", "trace"]
      : command === "init"
        ? ["project"]
        : [];
  if (operation === "get_job_search_context") allowed.push("search", "cursor");
  while (remaining.length) {
    const flag = remaining.shift();
    const name = flag?.slice(2);
    if (operation === "get_job_search_context" && ["--counts", "--summary"].includes(flag) && !options[name]) {
      options[name] = true;
      continue;
    }
    if (!flag?.startsWith("--") || !allowed.includes(name))
      throw invalid(`第 ${argv.length - remaining.length} 个参数无效，请用 --help 查看用法`);
    const value = remaining.shift();
    if (Object.hasOwn(options, name) || !value || value.startsWith("--"))
      throw invalid(`无效参数：--${name}`);
    options[name] = value;
  }
  if ((options.search || options.cursor) && !options.summary)
    throw invalid("--search 和 --cursor 仅用于 --summary");
  if (options.counts || options.summary) {
    if (options.counts && options.summary) throw invalid("--counts 和 --summary 只能选一种");
    if (options["input-file"] || options.session || options.trace)
      throw invalid("只读索引不能与 --input-file、--session 或 --trace 混用");
    if (options.search && (!options.search.trim() || options.search.length > 200))
      throw invalid("--search 需要 1 到 200 个字符的关键词");
    if (options.cursor && (!/^\d+$/u.test(options.cursor) || !Number.isSafeInteger(Number(options.cursor))))
      throw invalid("--cursor 需要非负整数");
  } else if (["run", "observe"].includes(command) && !options["input-file"]) {
    if (operation === "get_job_search_context") throw invalid(contextDescription);
    throw invalid(`${command} 必须提供 --input-file`);
  }
  for (const key of ["session", "trace"])
    if (options[key]?.length > 100) throw invalid(`--${key} 最多 100 字符`);
  return { command, operation, options };
}

function catalogSummary(snapshot, { search = "", cursor = "0" }) {
  const start = Number(cursor);
  const limit = 5;
  const query = search.trim();
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const label = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
  // Search only projected fields so hidden notes and document bodies cannot affect matches.
  function page(records, idOf, project) {
    const items = [];
    let total = 0;
    function visit(record) {
      const item = { id: idOf(record), ...project(record) };
      if (contextIdTooLong(item.id) || contextIdTooLong(item.jobId || "")) {
        throw Object.assign(new Error("项目中的岗位或简历编号超过 100 个字符，请核对项目数据"), { code: "INVALID_SNAPSHOT" });
      }
      const fields = Object.values(item);
      if (item.status) fields.push(APPLICATION_STAGE_LABELS[item.status]);
      const text = fields.join(" ").toLowerCase();
      if (!terms.every(term => text.includes(term))) return;
      if (total >= start && items.length < limit) items.push(item);
      total++;
    }
    // Match the panel's case-sensitive ID lookup before paginating. Preserve
    // the original order and count of all remaining keyword matches.
    const exact = query && records.find(record => idOf(record) === query);
    if (exact) visit(exact);
    for (const record of records) if (record !== exact) visit(record);
    const next = start + items.length;
    return { items, total, cursor: Math.min(start, total), limit, nextCursor: next < total ? next : null };
  }
  return {
    jobs: page(snapshot.jobs, job => typeof job.id === "string" ? job.id.trim() : "", job => ({
      company: label(job.company, 80),
      title: label(job.title, 120), status: normalizeJobApplication(job).status,
    })),
    resumes: page(collectResumeRecords(snapshot.resume, snapshot.versions), resumeRecordId, resume => ({
      title: resume.title, kind: resume.kind, jobId: resume.jobId,
    })),
  };
}

async function initialize(scope, now) {
  return scope.withWriteLock(async () => {
    let initialized = false;
    const createdFiles = [];
    const { previousSnapshot } = await readProjectSnapshot(scope, { allowMissingRoot: true });
    if (!previousSnapshot) {
      const payload = projectSnapshotPayload(emptyProjectSnapshot(), { now });
      await writeProjectSnapshotDocuments(prepareProjectSnapshotDocuments(payload), { scope });
      initialized = true;
      createdFiles.push("job-hunt-panel.json");
    }
    const templates = {
      "CODESHELL.md":
        "# Job Hunt HQ\n\n求职资料保存在 career-data/，结构化结果保存在 job-hunt-panel.json。\n只记录本人提供或可核验的事实；目标、职责、联系方式和指标不从项目介绍推测。\n先建立方向级 Base Resume，再派生 JD Variant；个人资料不提交到公共仓库。\n",
      ...Object.fromEntries(
        PROJECT_CANDIDATE_TEMPLATE_PATHS.map((path) => [
          path,
          path.endsWith("README.md")
            ? "# 原始 JD\n\nTODO：将本人收集的原始岗位描述放在此目录。\n"
            : `# ${path.split("/").at(-1).replace(/\.md$/, "")}\n\nTODO：填写本人提供或可核验的资料；不要把占位文字当成事实。\n`,
        ]),
      ),
    };
    for (const [path, content] of Object.entries(templates)) {
      try {
        await scope.call("workspace.readText", { path });
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await scope.call("workspace.writeText", { path, content, expectedModifiedAt: null });
        createdFiles.push(path);
      }
    }
    return {
      initialized,
      project: scope.root,
      projectStatePath: "job-hunt-panel.json",
      createdFiles,
    };
  });
}

export async function main(argv, { cwd = process.cwd() } = {}) {
  if (argv.length === 1 && ["--help", "-h", "help"].includes(argv[0]))
    return { ok: true, result: { usage, example: countsCommand.split(" "), description: contextDescription } };
  const { command, operation, options } = parse(argv);
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const manifest = await readManifest(packageRoot);
  if (manifest.id !== "job-hunt-hq") throw new Error("bundled-job-hunt-cli-not-found");
  const tools = manifest.agent.tools.filter((tool) => Object.hasOwn(jobHuntOperations, tool.name));
  for (const [name, op] of Object.entries(jobHuntOperations))
    if (op.inputSchema && !tools.some(tool => tool.name === name)) tools.push({ name, inputSchema: op.inputSchema, readOnly: !op.mutates });
  if (command === "ops")
    return {
      ok: true,
      observation: { command: "observe", inputSchema: observationSchema, note: "单轮执行并退出；只重读已有 JD，无自动抓取或 OS 调度。" },
      result: tools.map(({ name, inputSchema, readOnly, description }) => ({
        name, inputSchema, readOnly,
        description: readDescriptions[name] ?? description,
      })),
    };
  if (command === "observe") {
    const input = await readRequest(cwd, options, command);
    validateToolInput(input, observationSchema);
    const root = options.project ? resolve(cwd, options.project) : cwd;
    const entry = fileURLToPath(import.meta.url);
    const hash = createHash("sha256");
    for (const path of [import.meta.url, new URL("./observation-runner.mjs", import.meta.url), new URL("../job-research-digest.mjs", import.meta.url), new URL("../ops/jobs.mjs", import.meta.url)]) hash.update(await readFile(new URL(path)));
    const result = await observe(input, { project: root, app: manifest.id,
      package: { version: manifest.version, toolPath: entry, codeSha256: hash.digest("hex") },
      validateTask: task => validateToolInput(task, observationTaskSchema),
      execute: async task => {
        const scope = await createNodeWorkspaceScope(root);
        const { snapshot } = await readProjectSnapshot(scope);
        const { result } = await jobHuntOperations.get_job_research_digest.run(snapshot, task, { now: new Date().toISOString() });
        return { kind: "existing-jd-digest", generatedAt: result.generatedAt, counts: result.counts, markdown: result.markdown, note: "没有自动抓取或网络核验。" };
      },
    });
    return { ok: true, result };
  }
  let tool, op, args;
  if (command === "run") {
    tool = tools.find((item) => item.name === operation);
    if (!tool) throw invalid("此版本不支持该操作，请用 ops 查看可用操作");
    op = jobHuntOperations[operation];
    if (options.counts || options.summary) {
      // Never discover an ancestor's project or pass CLI flags to the operation.
      const scope = await createNodeWorkspaceScope(resolve(cwd, options.project || "."));
      const { snapshot, previousSnapshot } = await readProjectSnapshot(scope, { allowMissingRoot: true });
      if (options.summary) return { ok: true, result: { initialized: Boolean(previousSnapshot), ...catalogSummary(snapshot, options) } };
      const { result } = await op.run(snapshot, { scope: "summary" });
      return { ok: true, result: { initialized: Boolean(previousSnapshot), counts: result.counts } };
    }
    args = await readRequest(cwd, options, command);
    validateToolInput(args, tool.inputSchema);
    if (args.trace_id && options.trace && args.trace_id !== options.trace)
      throw invalid("--trace 与 trace_id 不一致");
  }
  const root = options.project
    ? resolve(cwd, options.project)
    : command === "init"
      ? cwd
      : await findJobHuntProject(cwd);
  const scope = await createNodeWorkspaceScope(root);
  const now = new Date().toISOString();
  if (command === "init") return { ok: true, result: await initialize(scope, now) };
  const ctx = {
    now, scope, projectKey: scope.root,
    // Replaying a root conflict must reuse the same immutable artifact identity.
    ...(args.library_version?.action === "save" && !args.library_version.id
      ? { careerVersionId: `career-version-${randomUUID()}` } : {}),
    uid: (prefix) => `${prefix}-${randomUUID()}`,
    source: "cli",
    sessionId: options.session || null,
    traceId: options.trace || args.trace_id || null,
    project: { ...(await scope.call("workspace.info")), hasSnapshot: true },
    projectStatePath: "job-hunt-panel.json",
  };
  const checkedOp = {
    ...op,
    async run(snapshot, input, context) {
      try {
        return await op.run(snapshot, input, context);
      } catch (error) {
        if (!error.code) error.code = "INVALID_ARGUMENT";
        throw error;
      }
    },
  };
  const { result } = await applyOp(scope, checkedOp, args, ctx);
  return { ok: true, result };
}

async function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const [entryPath, modulePath] = await Promise.all([
      realpath(process.argv[1]),
      realpath(fileURLToPath(import.meta.url)),
    ]);
    return entryPath === modulePath;
  } catch {
    return false;
  }
}

if (await isMainEntry()) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`);
  } catch (error) {
    const code = error.code || "OPERATION_FAILED";
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code, message: error.message || String(error) } })}\n`,
    );
    process.exitCode = code === "INVALID_ARGUMENT" ? 2 : code === "REVISION_CONFLICT" ? 3 : 1;
  }
}
