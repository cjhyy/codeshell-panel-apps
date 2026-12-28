import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createEditorAgentTools, compileEditorSteps } from "../src/editor/agent-tools.js";
import { compileAudioPlan } from "../src/editor/audio-plan.js";
import { createTrack } from "../src/editor/defaults.js";
import { createExportPresets, requiredExportEncoders } from "../src/editor/export-settings.js";
import { applyEditorOperations } from "../src/editor/operations.js";
import { reconcileEditorProduction } from "../src/editor/production-guard.js";
import { EditorSession } from "../src/editor/session.js";
import { ticksToFrame, ticksToSeconds } from "../src/editor/time.js";
import {
  EditorDocumentDataError,
  sequenceDuration,
  validateEditorDocument,
} from "../src/editor/validation.js";
import { exportSettings, mediaCommands, runMediaCommand } from "./project-media.js";
import {
  cliError,
  createProjectStore,
  DOCUMENT_BYTES,
  OUTPUT_BYTES,
  PROJECT_FILE,
  readJsonFile,
  REQUEST_BYTES,
} from "./project-store.js";

const plain = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function fields(value: unknown, allowed: string[]): Record<string, any> {
  if (!plain(value)) throw cliError("INVALID_INPUT", "--input-file 请求须为 JSON 对象");
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw cliError("INVALID_INPUT", `--input-file 包含未知字段，可用字段为 ${allowed.join("、") || "无"}`);
  return value;
}
function validateFileDocument(value: unknown, source: typeof PROJECT_FILE | "documentFile") {
  try {
    return validateEditorDocument(value);
  } catch (error) {
    // A schema error can identify an offending field without printing a private name or ID.
    const detail =
      error instanceof EditorDocumentDataError
        ? error.locator
        : error instanceof Error && error.constructor === Error
          ? error.message
          : "请检查工程 JSON 字段类型与结构";
    throw cliError("OPERATION_FAILED", `${source} 工程校验失败：${detail}`);
  }
}
async function suppliedDocument(path: string) {
  const { data } = await readJsonFile(path, DOCUMENT_BYTES, "documentFile");
  return validateFileDocument(data, "documentFile");
}
function expected(value: unknown): string {
  if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value))
    throw cliError(
      "INVALID_INPUT",
      "expectedRevision 须使用 overview 或 inspect 返回的 result.revision 字符串。documentRevision 是文档修订号。",
    );
  return value;
}
function bounded<T>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value)) > OUTPUT_BYTES)
    throw cliError("OUTPUT_LIMIT", "CLI 结果超过 64 KiB；请使用 inspect 分页读取");
  return value;
}
const revisionSchema = { type: "string", pattern: "^sha256:[a-f0-9]{64}$" };
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const stringSchema = { type: "string", minLength: 1 };
const projectNote =
  "CLI 工程与桌面面板工程分开保存。通过 import 和 export 交换工程 JSON，文件不含原素材。";
const commands = [
  {
    name: "overview",
    readOnly: true,
    inputSchema: objectSchema({}),
    description:
      "直接执行 overview，只读查看 CLI 工程摘要、当前序列和素材数量。核对项目目录（顶层 project）和工程 ID（result.id）。文档修订号是 result.documentRevision，导入时 expectedRevision 使用 CLI 版本字符串 result.revision。空目录也可用，不创建文件，不读取桌面面板工程或原素材。",
  },
  {
    name: "init",
    readOnly: false,
    inputSchema: objectSchema({
      name: stringSchema,
      width: { type: "integer" },
      height: { type: "integer" },
      frameRate: objectSchema(
        { numerator: { type: "integer" }, denominator: { type: "integer" } },
        ["numerator", "denominator"],
      ),
    }),
    description: "Create a missing, empty schema-2 CLI project; preserve an existing project.",
  },
  {
    name: "inspect",
    readOnly: true,
    inputSchema: objectSchema({
      expectedRevision: revisionSchema,
      view: { enum: ["document", "defaults"] },
      path: { type: "string" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      format: { enum: ["tree", "json"] },
    }),
    description:
      "只读分页查看 CLI 工程。直接执行 inspect 会读取根节点，可能显示素材明细。将 overview 的 result.inspectInput 单独保存为 page.json，执行 inspect --input-file page.json 查看当前序列。path 取自 result.activeSequencePath，版本 expectedRevision 取自 result.revision。inputExample 是读取 /assets 首项的请求文件内容，改用 /sequences 可查看序列。翻页时保持版本一致，nextOffset 为 null 时停止。",
  },
  {
    name: "validate",
    readOnly: true,
    inputSchema: objectSchema({ documentFile: stringSchema }),
    description:
      "只读校验当前 CLI 工程。验证面板下载的工程 JSON 时，将 inputExample 中的 documentFile 改为文件路径，把该对象另存为 check.json，执行 validate --input-file check.json。可在空目录核对文件的工程 ID（result.id）和文档修订号（result.documentRevision）。指定文件时不会导入或返回 CLI 版本。Validate the saved project, or an explicitly supplied schema-2 JSON file.",
  },
  {
    name: "edit",
    readOnly: false,
    inputSchema: objectSchema(
      {
        expectedRevision: revisionSchema,
        label: { type: "string", minLength: 1, maxLength: 200 },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: {
                enum: [
                  "operations",
                  "sequence",
                  "captions",
                  "multicam",
                  "marker",
                  "split",
                  "trim",
                  "timing",
                  "move",
                  "remove",
                  "transition",
                  "arrange",
                  "group",
                  "ungroup",
                  "duplicate",
                ],
              },
            },
            description: "The editor-v2 planner step contract; each kind rejects unknown fields.",
          },
        },
      },
      ["expectedRevision", "label", "steps"],
    ),
    description:
      "Compile the same editor-v2 steps and atomically save one transaction. apply is an alias.",
  },
  {
    name: "plan",
    readOnly: true,
    inputSchema: objectSchema({
      expectedRevision: revisionSchema,
      sequenceId: stringSchema,
      profileId: stringSchema,
      profile: {
        type: "object",
        description: "A complete editor-v2 ExportProfile, validated by the shared export domain.",
      },
      range: objectSchema(
        { start: { type: "integer", minimum: 0 }, duration: { type: "integer", minimum: 1 } },
        ["start", "duration"],
      ),
    }),
    description:
      "只读核对导出设置、帧数、编码器和音频计划，不渲染视频。Validate export settings, rational frame count, encoder names and the audio-plan summary. Planning produces no media.",
  },
  {
    name: "import",
    readOnly: false,
    inputSchema: objectSchema({ expectedRevision: revisionSchema, documentFile: stringSchema }, [
      "expectedRevision",
      "documentFile",
    ]),
    description:
      "Replace the independent CLI project with explicitly supplied schema-2 JSON after CAS; source media is not copied.",
  },
  {
    name: "export",
    readOnly: false,
    inputSchema: objectSchema({ expectedRevision: revisionSchema, output: stringSchema }, [
      "output",
    ]),
    description:
      "Create a schema-2 project JSON file below this project without overwriting files; this is not video rendering (use render) or a media-inclusive .mimiproject bundle.",
  },
  ...mediaCommands.map(({ name, readOnly, inputSchema, description }) => ({
    name,
    readOnly,
    inputSchema,
    description,
  })),
];
const media = new Map<string, (typeof mediaCommands)[number]>(
  mediaCommands.map((command) => [command.name, command]),
);
/** Long media work reports progress on stderr; stdout keeps its one JSON receipt. */
function progressReporter(command: string) {
  let lastStage = "",
    lastLine = "",
    last = 0;
  return (stage: string, fraction?: number) => {
    const percent =
      fraction === undefined ? "" : ` ${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
    const line = `video-studio ${command}: ${stage}${percent}`,
      now = Date.now();
    // A new stage or a finished one shows at once; otherwise at most one line per second.
    if (line === lastLine || (stage === lastStage && fraction !== 1 && now - last < 1000)) return;
    lastStage = stage;
    lastLine = line;
    last = now;
    process.stderr.write(`${line}\n`);
  };
}

function summary(document: ReturnType<typeof validateEditorDocument>) {
  return {
    id: document.id,
    name: document.name,
    documentRevision: document.revision,
    schemaVersion: document.schemaVersion,
    timebase: document.timebase,
    activeSequenceId: document.activeSequenceId,
    assetCount: document.assets.length,
    sequenceCount: document.sequences.length,
  };
}
function initialDocument(input: Record<string, any>) {
  const sequenceId = `sequence-${randomUUID()}`;
  return validateEditorDocument({
    schemaVersion: 2,
    timebase: 240000,
    id: `project-${randomUUID()}`,
    name: input.name ?? "视频工程",
    revision: 0,
    assets: [],
    activeSequenceId: sequenceId,
    sequences: [
      {
        id: sequenceId,
        name: "主序列",
        width: input.width ?? 1920,
        height: input.height ?? 1080,
        frameRate: input.frameRate ?? { numerator: 30, denominator: 1 },
        background: "#000000",
        timelineMode: "free",
        tracks: [
          createTrack(`track-${randomUUID()}`, "video"),
          createTrack(`track-${randomUUID()}`, "audio"),
          createTrack(`track-${randomUUID()}`, "text"),
        ],
        clips: [],
        transitions: [],
        markers: [],
      },
    ],
    exportProfiles: createExportPresets(),
  });
}
function parse(argv: string[]) {
  const [raw, ...remaining] = argv,
    command = raw === "apply" ? "edit" : raw;
  if (command !== "ops" && !commands.some((item) => item.name === command))
    throw cliError(
      "INVALID_ARGUMENT",
      "用法：video-studio.mjs ops | overview|init|inspect|validate|edit|apply|plan|import|export|add-media|render|voices|setup-voice|voiceover|transcribe|frames --project <dir> [--input-file <json>]",
    );
  const options: Record<string, string> = {};
  while (remaining.length) {
    const flag = remaining.shift()!,
      value = remaining.shift();
    if (!["--project", "--input-file"].includes(flag))
      throw cliError("INVALID_ARGUMENT", "参数无效，请使用 --project 或 --input-file");
    if (options[flag] || !value || value.startsWith("--"))
      throw cliError("INVALID_ARGUMENT", `${flag} 重复或缺少有效值`);
    options[flag] = value;
  }
  if (command === "ops" && Object.keys(options).length)
    throw cliError("INVALID_ARGUMENT", "ops 不接受项目或请求文件参数");
  if (command === "overview" && options["--input-file"])
    throw cliError("INVALID_ARGUMENT", "overview 仅读取当前 CLI 工程，不接受 --input-file");
  if (
    ["edit", "import", "export", ...[...media.keys()].filter((name) => name !== "voices")].includes(
      command,
    ) &&
    !options["--input-file"]
  )
    throw cliError("INVALID_ARGUMENT", `${command} 需要 --input-file`);
  return { command, options };
}

export async function runProjectCli(argv: string[], cwd = process.cwd()): Promise<unknown> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20 || (major === 20 && minor < 10))
    throw cliError("NODE_VERSION", "Video Studio CLI 需要 Node.js 20.10 或更新版本");
  const { command, options } = parse(argv);
  if (command === "ops")
    return {
      ok: true,
      result: {
        format: "codeshell.video-studio.cli",
        schemaVersion: 1,
        commands,
        projectFile: PROJECT_FILE,
        node: ">=20.10",
        limits: {
          requestBytes: REQUEST_BYTES,
          documentBytes: DOCUMENT_BYTES,
          outputBytes: OUTPUT_BYTES,
        },
        persistence:
          "Independent CLI file; explicit schema-2 import/export exchanges data with the panel. No Host storage, task IDs or resource grants are inferred.",
        time: "240000 ticks/second; frameRate is {numerator,denominator}. Media commands take seconds.",
        media:
          "add-media registers local files read in place (video-studio-media.json); render/voiceover/transcribe/frames run on this device with FFmpeg, Chrome, voice engines and Whisper. Device state lives in VIDEO_STUDIO_CLI_HOME or ~/.cache/video-studio-cli.",
        inputExamples: {
          inspect: { path: "/assets", limit: 1 },
          validate: { documentFile: "面板工程.video-project.json" },
        },
        editExample: {
          expectedRevision: "<inspect revision>",
          label: "重命名",
          steps: [
            { kind: "operations", operations: [{ type: "project.rename", name: "我的视频" }] },
          ],
        },
      },
    };
  const raw = options["--input-file"]
    ? (await readJsonFile(resolve(cwd, options["--input-file"]), REQUEST_BYTES, "--input-file")).data
    : {};
  const allowed: Record<string, string[]> = {
    overview: [],
    init: ["name", "width", "height", "frameRate"],
    inspect: ["expectedRevision", "view", "path", "offset", "limit", "format"],
    validate: ["documentFile"],
    edit: ["expectedRevision", "label", "steps"],
    plan: ["expectedRevision", "sequenceId", "profileId", "profile", "range"],
    import: ["expectedRevision", "documentFile"],
    export: ["expectedRevision", "output"],
    ...Object.fromEntries(mediaCommands.map((item) => [item.name, [...item.fields]])),
  };
  const input = fields(raw, allowed[command]);
  if (command === "validate" && input.documentFile !== undefined) {
    if (typeof input.documentFile !== "string" || !input.documentFile)
      throw cliError("INVALID_INPUT", "documentFile 须为明确指定的 JSON 文件路径");
    const document = await suppliedDocument(resolve(cwd, input.documentFile));
    return { ok: true, result: { valid: true, ...summary(document), mediaChecked: false } };
  }
  const store = await createProjectStore(resolve(cwd, options["--project"] ?? "."));
  const result = (value: unknown) =>
    bounded({ ok: true, project: store.root, projectFile: PROJECT_FILE, result: value });
  if (media.has(command)) {
    const controller = new AbortController(),
      cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      return result(
        await runMediaCommand(command, input, {
          store,
          cwd,
          signal: controller.signal,
          progress: command === "voices" ? () => {} : progressReporter(command),
        }),
      );
    } finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  }
  if (command === "init")
    return store.withLock(async () => {
      const existing = await store.read();
      if (existing)
        return result({
          initialized: false,
          revision: existing.revision,
          ...summary(validateFileDocument(existing.data, PROJECT_FILE)),
        });
      const document = initialDocument(input),
        receipt = { initialized: true, ...summary(document) };
      bounded(receipt);
      const saved = await store.write(document, null);
      return result({ ...receipt, revision: saved.revision });
    });
  const execute = async () => {
    const stored = await store.read();
    if (command === "overview" && !stored)
      return result({
        exists: false,
        note: projectNote,
        next: "如需在此目录创建 CLI 工程，请执行 init。已有桌面工程可先在面板下载工程 JSON。",
      });
    if (!stored)
      throw cliError("PROJECT_NOT_INITIALIZED", `当前项目缺少 ${PROJECT_FILE}，请先执行 init`);
    const document = validateFileDocument(stored.data, PROJECT_FILE);
    if (command === "overview") {
      const index = document.sequences.findIndex((item) => item.id === document.activeSequenceId);
      const sequence = document.sequences[index]!;
      const activeSequencePath = `/sequences/${index}`;
      return result({
        exists: true,
        ...summary(document),
        activeSequencePath,
        inspectInput: { path: activeSequencePath, expectedRevision: stored.revision },
        revision: stored.revision,
        activeSequence: {
          name: sequence.name,
          width: sequence.width,
          height: sequence.height,
          frameRate: sequence.frameRate,
          clipCount: sequence.clips.length,
          durationSeconds: ticksToSeconds(sequenceDuration(sequence)),
        },
        mediaChecked: false,
        note: projectNote,
        next: "将 result.inspectInput 单独保存为 page.json，执行 inspect --input-file page.json 查看当前序列。编辑或导入时，将最新的 result.revision 填入 expectedRevision。",
      });
    }
    if (
      input.expectedRevision !== undefined &&
      expected(input.expectedRevision) !== stored.revision
    )
      throw cliError(
        "REVISION_CONFLICT",
        command === "inspect"
          ? "工程版本已变化，请重新执行 overview，核对路径和 result.revision 后再读取。"
          : "工程已变化，请重新读取并重新规划",
      );
    if (command === "inspect") {
      // The editor defaults nullish selectors. In a copied JSON request that can
      // expose the entire root or restart paging after the last nextOffset.
      if (input.path === null)
        throw cliError(
          "INVALID_INPUT",
          "path 须为 JSON 指针字符串。当前序列可用 overview 的 result.activeSequencePath。",
        );
      if (input.offset === null)
        throw cliError("INVALID_INPUT", "offset 须为非负整数。nextOffset 为 null 表示已到最后一页。");
      if (input.limit === null)
        throw cliError("INVALID_INPUT", "limit 须为 1 到 100 的整数。使用默认分页大小时请省略此字段。");
      const { expectedRevision: _, ...request } = input;
      const session = await EditorSession.open({
        read: async () => ({ data: document, revision: 1 }),
        write: async () => {
          throw new Error("只读");
        },
        backupLegacy: async () => {
          throw new Error("只读");
        },
      });
      try {
        const tools = createEditorAgentTools({
          session: () => session,
          authorize: () => {
            throw new Error("只读");
          },
        });
        const { page } = tools.read_editor_project(request);
        // A collapsed item has no value.id. Preserve its identity without expanding
        // media metadata or clip data. Keys are absolute array indices across pages.
        const items =
          page.path === "/sequences"
            ? document.sequences
            : page.path === "/assets"
              ? document.assets
              : undefined;
        if (items && page.entries)
          for (const entry of page.entries)
            if (entry.expanded === false) entry.id = items[Number(entry.key)]!.id;
        return result({ revision: stored.revision, ...summary(document), page });
      } finally {
        await session.close();
      }
    }
    if (command === "validate")
      return result({
        valid: true,
        revision: stored.revision,
        ...summary(document),
        mediaChecked: false,
      });
    if (command === "edit") {
      expected(input.expectedRevision);
      if (typeof input.label !== "string" || !input.label.trim() || input.label.length > 200)
        throw cliError("INVALID_INPUT", "编辑说明须为 1 至 200 个字符");
      const operations = compileEditorSteps(
          document,
          input.steps,
          (kind) => `${kind}-${randomUUID()}`,
        ),
        draft = applyEditorOperations(document, operations, document.revision),
        annotations = reconcileEditorProduction(document, draft),
        after = annotations.length
          ? applyEditorOperations(document, [...operations, ...annotations], document.revision)
          : draft;
      const receipt = {
        label: input.label,
        operationCount: operations.length,
        productionInvalidated: annotations.length > 0,
        ...summary(after),
      };
      bounded(receipt);
      const saved = await store.write(after, stored.revision);
      return result({ ...receipt, revision: saved.revision });
    }
    if (command === "import") {
      expected(input.expectedRevision);
      if (typeof input.documentFile !== "string" || !input.documentFile)
        throw cliError("INVALID_INPUT", "documentFile 须为明确指定的 JSON 文件路径");
      const imported = await suppliedDocument(resolve(cwd, input.documentFile)),
        receipt = { imported: true, ...summary(imported), mediaCopied: false };
      bounded(receipt);
      const saved = await store.write(imported, stored.revision);
      return result({ ...receipt, revision: saved.revision });
    }
    if (command === "export") {
      if (typeof input.output !== "string")
        throw cliError("INVALID_INPUT", "output 须为项目内的相对 JSON 路径");
      const receipt = {
        exported: true,
        mediaIncluded: false,
        ...summary(document),
        revision: stored.revision,
      };
      bounded({ ...receipt, output: input.output });
      const saved = await store.export(input.output, document);
      return result({
        ...receipt,
        output: saved.path,
        outputRevision: saved.revision,
        bytes: saved.bytes,
      });
    }
    const { sequenceId, sequence, profile, range } = exportSettings(document, input),
      audio = compileAudioPlan(document, sequence.id),
      frameCount = ticksToFrame(range.duration, profile.frameRate, "ceil");
    return result({
      planned: true,
      rendered: false,
      revision: stored.revision,
      sequenceId,
      profile,
      range,
      frameCount,
      durationSeconds: ticksToSeconds(range.duration),
      encodedDurationSeconds:
        (frameCount * profile.frameRate.denominator) / profile.frameRate.numerator,
      requiredEncoders: requiredExportEncoders(profile),
      dependenciesChecked: false,
      mediaChecked: false,
      audio: {
        sampleRate: audio.sampleRate,
        channels: audio.channels,
        requestedRangeSampleCount:
          Math.ceil((range.start + range.duration) / 5) - Math.ceil(range.start / 5),
        fullSequenceSampleCount: audio.sampleCount,
        fullSequenceLaneCount: audio.lanes.length,
        fullSequenceDuckingCount: audio.ducking.length,
      },
      next: "用 render {output} 在本机渲染成片；CLI export 只导出工程 JSON。",
    });
  };
  return ["edit", "import", "export"].includes(command) ? store.withLock(execute) : execute();
}

const invoked = process.argv[1] && (await realpath(process.argv[1]).catch(() => null));
if (invoked && pathToFileURL(invoked).href === import.meta.url) {
  try {
    process.stdout.write(
      `${JSON.stringify(bounded(await runProjectCli(process.argv.slice(2))))}\n`,
    );
  } catch (error) {
    const rawCode = (error as { code?: unknown })?.code,
      code = typeof rawCode === "string" ? rawCode.slice(0, 100) : "OPERATION_FAILED";
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code, message: error instanceof Error ? error.message.slice(0, 1000) : "CLI 操作未完成" } })}\n`,
    );
    process.exitCode = ["INVALID_INPUT", "INVALID_ARGUMENT", "INPUT_LIMIT"].includes(code)
      ? 2
      : code === "REVISION_CONFLICT" || code === "OUTPUT_EXISTS"
        ? 3
        : code === "PROJECT_BUSY"
          ? 4
          : 1;
  }
}
