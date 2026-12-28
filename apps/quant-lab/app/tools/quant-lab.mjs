#!/usr/bin/env node
import { buildResearchReport, parseResearchMetadata, RESEARCH_PRESETS } from "../research-report.mjs";
import { createHash } from "node:crypto";
import { observe, observationInputSchema } from "./observation-runner.mjs";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BACKTEST_ENGINE_RELEASE,
  analyzeDataset,
  evaluateWatchItem,
  fingerprintBars,
  isSafeProjectPath,
  parameterSweep,
  parseOhlcvCsv,
  runBacktest,
  walkForward,
} from "../engine.mjs";
import { deriveHoldings, parseTransactions } from "../portfolio.mjs";
import { MAX_NOTES_BYTES, NOTES_PATH, buildReviewTimeline, isNoteId, parseNotes } from "../notes.mjs";

const INPUT_BYTES = 64 * 1024;
const DATA_BYTES = 16 * 1024 * 1024;
const OUTPUT_BYTES = 16 * 1024 * 1024;
const NOTES_PAGE_SIZE = 5;
const MAX_BARS = 100_000;
const MAX_WORK = 20_000_000;
const number = { type: "number" };
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const string = { type: "string", minLength: 1, maxLength: 512 };
const object = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const array = (items, maxItems = 64) => ({ type: "array", items, minItems: 1, maxItems });
const choice = (...values) => ({ type: "string", enum: values });
const strategy = object(
  {
    type: choice("sma-cross", "rsi-reversion", "breakout"),
    fast: integer(2, MAX_BARS),
    slow: integer(3, MAX_BARS),
    period: integer(2, MAX_BARS),
    oversold: number,
    overbought: number,
    lookback: integer(2, MAX_BARS),
  },
  ["type"],
);
const configuration = object(
  {
    strategy,
    initialCapital: number,
    feeBps: number,
    slippageBps: number,
    stopLossPct: number,
    maxHoldingDays: integer(0, 10_000),
    signalMode: choice("state", "edge"),
    riskFreeRate: number,
    sizer: object(
      {
        type: choice("all-in", "fixed-fraction", "volatility-target"),
        pct: number,
        annual: number,
        lookback: integer(2, MAX_BARS),
        maxLeverage: number,
      },
      ["type"],
    ),
  },
  ["strategy", "initialCapital", "feeBps", "slippageBps", "stopLossPct"],
);
const ranges = object(
  Object.fromEntries(
    ["fast", "slow", "period", "oversold", "overbought", "lookback"].map((key) => [
      key,
      array(number),
    ]),
  ),
);
const primitiveRule = {
  type: choice("price-below", "rsi-oversold", "drawdown-from-high", "signal-entry"),
  price: number,
  period: integer(2, MAX_BARS),
  threshold: number,
  lookback: integer(2, MAX_BARS),
  pct: number,
  strategy,
};
const priceThreshold = {
  if: { properties: { type: { const: "price-below" } } },
  then: { required: ["price"], properties: { price: { type: "number", exclusiveMinimum: 0 } } },
};
const rule = {
  ...object({
    ...primitiveRule,
    type: choice(...primitiveRule.type.enum, "compound"),
    operator: choice("and", "or"),
    conditions: { ...array({ ...object(primitiveRule, ["type"]), ...priceThreshold }, 4), minItems: 2 },
  }, ["type"]),
  allOf: [
    priceThreshold,
    { if: { properties: { type: { const: "compound" } } }, then: { required: ["operator", "conditions"] } },
  ],
};
// Publish the same cross-field constraints enforced by research and observe.
const experiment = {
  oneOf: [{ required: ["preset"] }, { required: ["configuration"] }],
  not: { required: ["preset", "ranges"] },
};
const preset = choice(...RESEARCH_PRESETS.map(item => item.id));
const schemas = {
  presets: {
    description: "直接输入 presets 即可列出本地研究预设，无需项目数据。把预设 id 填入 research 请求的 preset 字段。",
    ...object({}),
  },
  research: {
    description: "用 --input-file 指定项目内的 JSON 文件。数据选 csv 或 demo=true 合成样本，规则选 preset 或完整 configuration。只有自定义规则可指定 ranges。",
    ...object({
      csv: string,
      demo: { type: "boolean", const: true },
      preset, configuration, ranges,
      market: choice("cn", "us"),
      format: {
        ...choice("json", "markdown"),
        description: "两种取值均返回 JSON，Markdown 报告在 result.markdown 中。",
      },
      options: object({ inSampleBars: integer(30, MAX_BARS), outOfSampleBars: integer(10, MAX_BARS), warmupBars: integer(0, MAX_BARS) }),
    }),
    allOf: [{ oneOf: [{ required: ["csv"] }, { required: ["demo"] }] }, experiment],
  },
  dataset: object({ csv: string }, ["csv"]),
  backtest: object({ csv: string, configuration, includeSeries: { type: "boolean" } }, [
    "csv",
    "configuration",
  ]),
  "parameter-sweep": object(
    {
      csv: string,
      configuration,
      ranges,
      options: object({ minimumTrades: integer(1, MAX_BARS) }),
    },
    ["csv", "configuration", "ranges"],
  ),
  "walk-forward": object(
    {
      csv: string,
      configuration,
      ranges,
      options: object({
        inSampleBars: integer(30, MAX_BARS),
        outOfSampleBars: integer(10, MAX_BARS),
        warmupBars: integer(0, MAX_BARS),
      }),
    },
    ["csv", "configuration", "ranges"],
  ),
  watch: {
    description: "根据本地 CSV 检查一次，不启动持续监控。price-below 需要正数 price，signal-entry 需要规则或 item 中的 strategy。compound 用 and 或 or 组合 2 到 4 条简单规则，不能嵌套。",
    ...object({
      csv: string,
      item: object({ symbol: { ...string, maxLength: 32 }, rule, strategy }, ["symbol", "rule"]),
    }, ["csv", "item"]),
  },
  portfolio: {
    description: "直接输入 portfolio 查看持仓数量、成本和现金。默认读取项目账本 portfolio/transactions.json，缺少文件时返回 FILE_NOT_FOUND，不会创建文件。改用其他账本时，用 --input-file 指定请求 JSON，将 ledger 设为账本的项目相对路径。查询不请求行情，不提供实时市值或浮动盈亏。",
    ...object({ ledger: string }),
  },
  notes: {
    description: `notes --summary [--page N] 按最近更新列出笔记 ID 与标题。默认第 1 页，每页 ${NOTES_PAGE_SIZE} 条。page 是当前页，total 是总条数，totalPages 是总页数。缺少笔记文件时返回 FILE_NOT_FOUND，查询不会创建文件。空笔记本保留第 1 页，total=0。读取失败时请检查文件格式和读取权限。notes --id <完整ID> 区分大小写，只返回匹配的单条笔记详情。两种查询互斥，均可指定 path，不能带 ledger。单独运行 notes 返回全部笔记和时间线。`,
    ...object({ path: string, ledger: string }),
  },
};
const observation = observationInputSchema({
  ...object({
    csv: string, preset, configuration, ranges,
    market: choice("cn", "us"), options: schemas.research.properties.options,
  }, ["csv"]),
  ...experiment,
});
schemas.observe = {
  description: "plan 会写入项目，需要 task 指定本地 csv 和 preset 或完整 configuration。tick、status、stop 只接受 action 和 runId。每次 tick 执行一轮，控制台不会定时运行。",
  ...observation,
  properties: {
    ...observation.properties,
    runId: { ...observation.properties.runId, pattern: "^[a-z0-9][a-z0-9-]{0,47}$" },
  },
  oneOf: [
    { properties: { action: { const: "plan" } }, required: ["task"] },
    { properties: { action: choice("tick", "status", "stop") }, maxProperties: 2 },
  ],
};
const aliases = {
  analyze: "dataset",
  "dataset/analyze": "dataset",
  holdings: "portfolio",
  "portfolio/holdings": "portfolio",
};
const exampleConfiguration = {
  strategy: { type: "sma-cross", fast: 20, slow: 50 },
  initialCapital: 100_000,
  feeBps: 5,
  slippageBps: 2,
  stopLossPct: 8,
};
const inputExamples = {
  presets: {},
  observe: { action: "plan", runId: "quant-existing-csv", task: { csv: "data/prices.csv", preset: "trend-sma" } },
  research: { demo: true, preset: "trend-sma" },
  dataset: { csv: "data/prices.csv" },
  backtest: { csv: "data/prices.csv", configuration: exampleConfiguration, includeSeries: false },
  "parameter-sweep": {
    csv: "data/prices.csv",
    configuration: exampleConfiguration,
    ranges: { fast: [10, 20], slow: [40, 60] },
  },
  "walk-forward": {
    csv: "data/prices.csv",
    configuration: exampleConfiguration,
    ranges: { fast: [10, 20], slow: [40, 60] },
    options: { inSampleBars: 400, outOfSampleBars: 100 },
  },
  watch: {
    csv: "data/prices.csv",
    item: { symbol: "SH600519", rule: { type: "price-below", price: 1500 } },
  },
  portfolio: {},
  notes: {},
};

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function validate(value, schema, path = "input", depth = 0) {
  if (depth > 20) throw failure("INVALID_INPUT", `${path}: nesting is too deep`);
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw failure("INVALID_INPUT", `${path}: object required`);
    for (const [index, key] of Object.keys(value).entries()) {
      if (!Object.hasOwn(schema.properties, key))
        throw failure("INVALID_INPUT", `${path}: unknown field at property ${index + 1}`);
      validate(value[key], schema.properties[key], `${path}.${key}`, depth + 1);
    }
    for (const key of schema.required)
      if (!Object.hasOwn(value, key)) throw failure("INVALID_INPUT", `${path}.${key}: required`);
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems)
      throw failure(
        "INVALID_INPUT",
        `${path}: expected ${schema.minItems}..${schema.maxItems} items`,
      );
    value.forEach((item, index) => validate(item, schema.items, `${path}[${index}]`, depth + 1));
  } else {
    const valid =
      schema.type === "integer"
        ? Number.isInteger(value)
        : schema.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : typeof value === schema.type;
    if (
      !valid ||
      (schema.minimum !== undefined && value < schema.minimum) ||
      (schema.maximum !== undefined && value > schema.maximum) ||
      (schema.minLength !== undefined && (!value.trim() || value.length > schema.maxLength)) ||
      (schema.enum && !schema.enum.includes(value))
    )
      throw failure("INVALID_INPUT", `${path}: invalid ${schema.type}`);
  }
}

function projectPath(value) {
  if (!isSafeProjectPath(value))
    throw failure(
      "INVALID_PATH",
      "Use a project-relative file without hidden, parent, reserved, node_modules or symlink components",
    );
  return value;
}

async function readProjectFile(root, value, maximum, location) {
  projectPath(value);
  // JSON escapes can leave lone surrogates after strict UTF-8 decoding.
  // Node would encode them as U+FFFD and could open a different file.
  if (!value.isWellFormed()) throw failure("INVALID_PATH", `${location}: path must be valid Unicode`);
  let current = root;
  let handle;
  try {
    const parts = value.split("/");
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const entry = await lstat(current);
      if (entry.isSymbolicLink() || (index < parts.length - 1 && !entry.isDirectory()))
        throw failure("INVALID_PATH", "Symlinks and non-directory path components are unavailable");
    }
    handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) throw failure("INVALID_PATH", "A regular project file is required");
    const actual = await realpath(current);
    const within = relative(root, actual);
    const pathInfo = await lstat(actual);
    if (
      within === ".." ||
      within.startsWith(`..${sep}`) ||
      isAbsolute(within) ||
      info.ino !== pathInfo.ino ||
      info.dev !== pathInfo.dev
    )
      throw failure("INVALID_PATH", "Project file changed or escaped the selected project");
    if (info.size > maximum) throw failure("INPUT_TOO_LARGE", `File exceeds ${maximum} bytes`);
    const chunks = [];
    let bytes = 0;
    while (true) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, maximum + 1 - bytes));
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > maximum) throw failure("INPUT_TOO_LARGE", `File exceeds ${maximum} bytes`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      throw failure("INVALID_INPUT", "File must contain valid UTF-8 text");
    }
  } catch (error) {
    // Native filesystem errors can include both the private request value and
    // the absolute project directory. Report only the public input location.
    if (error.code === "ENOENT")
      throw failure("FILE_NOT_FOUND", `${location}: project file is missing`);
    if (error.syscall && error.code)
      throw failure(error.code, `${location}: could not read the project file`);
    throw error;
  } finally {
    await handle?.close();
  }
}

function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw failure("INVALID_INPUT", "Input must contain valid JSON");
  }
}

async function packageIdentity() {
  let manifest;
  try {
    manifest = JSON.parse(
      await readFile(new URL("../../.codeshell-panel/panel.json", import.meta.url), "utf8"),
    );
  } catch {
    throw failure("PACKAGE_UNAVAILABLE", "The selected Quant Lab package manifest is unavailable");
  }
  if (manifest.id !== "quant-lab")
    throw failure("PACKAGE_UNAVAILABLE", "The selected package is not quant-lab");
  return { id: manifest.id, version: manifest.version };
}

function validateConfiguration(input) {
  const config = input.configuration;
  if (!config) return;
  const fields = {
    "sma-cross": ["fast", "slow"],
    "rsi-reversion": ["period", "oversold", "overbought"],
    breakout: ["lookback"],
  }[config.strategy.type];
  for (const key of Object.keys(config.strategy))
    if (key !== "type" && !fields.includes(key))
      throw failure("INVALID_INPUT", `strategy.${key} does not belong to ${config.strategy.type}`);
  for (const key of Object.keys(input.ranges ?? {}))
    if (!fields.includes(key))
      throw failure("INVALID_INPUT", `ranges.${key} does not belong to ${config.strategy.type}`);
  for (const key of fields)
    if (!Object.hasOwn(config.strategy, key) && !Object.hasOwn(input.ranges ?? {}, key))
      throw failure("INVALID_INPUT", `strategy.${key} or its parameter range is required`);
  if (
    !(config.initialCapital > 0) ||
    config.feeBps < 0 ||
    config.feeBps >= 10_000 ||
    config.slippageBps < 0 ||
    config.slippageBps >= 10_000 ||
    config.stopLossPct < 0 ||
    config.stopLossPct >= 100 ||
    (config.riskFreeRate !== undefined && Math.abs(config.riskFreeRate) > 1)
  )
    throw failure(
      "INVALID_INPUT",
      "Invalid capital, fee, slippage, stop loss or risk-free-rate assumptions",
    );
  if (config.sizer) {
    const allowed = {
      "all-in": ["type"],
      "fixed-fraction": ["type", "pct"],
      "volatility-target": ["type", "annual", "lookback", "maxLeverage"],
    }[config.sizer.type];
    for (const key of Object.keys(config.sizer))
      if (!allowed.includes(key))
        throw failure("INVALID_INPUT", `sizer.${key}: unknown field for this sizer`);
    if (
      config.sizer.type === "fixed-fraction" &&
      !(config.sizer.pct > 0 && config.sizer.pct <= 100)
    )
      throw failure("INVALID_INPUT", "sizer.pct must be within (0, 100]");
    if (
      config.sizer.type === "volatility-target" &&
      (!(config.sizer.annual > 0 && config.sizer.annual <= 500) ||
        (config.sizer.maxLeverage !== undefined &&
          !(config.sizer.maxLeverage > 0 && config.sizer.maxLeverage <= 1)))
    )
      throw failure("INVALID_INPUT", "Invalid volatility target or leverage");
  }
}

function validationMessage(error) {
  // The portfolio validator appends unknown JSON keys verbatim to the path.
  // Keep only the schema-defined container and its array indices.
  if (error.name === "PortfolioValidationError" && error.issues.some(issue => issue.code === "unknown-field")) {
    return error.issues.map(({ path, code, message }) => {
      if (code === "unknown-field")
        path = /^(?:accounts|instruments|transactions)\[\d+\](?:\.source)?(?=\.)/u.exec(path)?.[0] ?? "$";
      return `${path}: ${message}`;
    }).join("; ");
  }
  return error.message;
}

function notesSummary(entries, page) {
  const total = entries.length;
  const totalPages = Math.max(1, Math.ceil(total / NOTES_PAGE_SIZE));
  if (!Number.isSafeInteger(page) || page < 1 || page > totalPages)
    throw failure("INVALID_ARGUMENT", `--page 需要 1 到 ${totalPages} 的整数，共 ${total} 条笔记`);
  const start = (page - 1) * NOTES_PAGE_SIZE;
  return {
    page, pageSize: NOTES_PAGE_SIZE, total, totalPages,
    entries: entries
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .slice(start, start + NOTES_PAGE_SIZE)
      .map(({ id, title }) => ({ id, title })),
  };
}

function validateNotesOptions(command, notesPage, noteId) {
  if (notesPage !== undefined && command !== "notes")
    throw failure("INVALID_ARGUMENT", "--summary 仅适用于 notes");
  if (noteId === undefined) return;
  if (command !== "notes") throw failure("INVALID_ARGUMENT", "--id 仅适用于 notes");
  if (notesPage !== undefined) throw failure("INVALID_ARGUMENT", "--id 不能与 --summary 或 --page 同用");
  if (!isNoteId(noteId)) throw failure("INVALID_ARGUMENT", "--id 需要完整笔记 ID，请先用 notes --summary 查看");
}

export async function runQuantLab(command, input, { project = process.cwd(), notesPage, noteId } = {}) {
  const selectedPackage = await packageIdentity();
  command = aliases[command] ?? command;
  validateNotesOptions(command, notesPage, noteId);
  if (command === "ops" || command === "--help")
    return {
      ok: true,
      result: {
        format: "codeshell.quant-lab.cli",
        version: 1,
        package: selectedPackage,
        commands: Object.keys(schemas),
        aliases,
        inputSchemas: schemas,
        inputExamples,
        workflow: {
          input: "Select an existing project CSV and an explicit strategy/configuration; demo=true is labeled synthetic data.",
          output: "Dataset interval, execution time, return/drawdown and sample/out-of-sample evidence; no trading orders.",
          next: "Inspect data quality, then backtest; compare parameter-sweep and walk-forward risk before saving a research note.",
          observation: "observe plan persists intent only; an external caller must invoke tick for each bounded update. It does not start an OS scheduler.",
        },
        limits: {
          inputBytes: INPUT_BYTES,
          dataBytes: DATA_BYTES,
          outputBytes: OUTPUT_BYTES,
          bars: MAX_BARS,
          barEvaluations: MAX_WORK,
        },
        readOnly: false,
        readOnlyCommands: Object.keys(schemas).filter(name => name !== "observe"),
        input:
          "Use --input-file <project-relative.json>. Only the standalone CLI accepts one JSON object on stdin. The console reads one command per line. --project defaults to cwd and is fixed at launch.",
      },
    };
  if (!Object.hasOwn(schemas, command))
    throw failure("INVALID_ARGUMENT", "A supported command is required; use ops");
  validate(input, schemas[command]);
  validateConfiguration(input);
  if (command === "presets") return { ok: true, command, package: selectedPackage, result: { presets: RESEARCH_PRESETS, note: "实验规则，不承诺收益；cn 默认双边各5.5bps/滑点10bps，us为1/5bps，均为研究假设。" } };
  if (command === "research" && (Boolean(input.csv) === (input.demo === true) || (input.demo !== undefined && input.demo !== true))) throw failure("INVALID_INPUT", "csv 与 demo:true 必须且只能提供一个");
  if (command === "research" && Boolean(input.preset) === Boolean(input.configuration)) throw failure("INVALID_INPUT", "preset 与 configuration 必须且只能提供一个");
  let root;
  try {
    root = await realpath(resolve(project));
  } catch {
    throw failure("INVALID_PATH", "The selected project directory is unavailable");
  }
  if (!(await lstat(root)).isDirectory())
    throw failure("INVALID_PATH", "--project must name a directory");
  let result;
  try {
    if (command === "observe") {
      const hash = createHash("sha256");
      for (const path of [import.meta.url, new URL("./observation-runner.mjs", import.meta.url), new URL("../research-report.mjs", import.meta.url), new URL("../engine.mjs", import.meta.url)]) hash.update(await readFile(new URL(path)));
      result = await observe(input, { project: root, app: selectedPackage.id,
        package: { version: selectedPackage.version, toolPath: fileURLToPath(import.meta.url), codeSha256: hash.digest("hex") },
        validateTask(task) { validate(task, schemas.observe.properties.task); validateConfiguration(task); if (Boolean(task.preset) === Boolean(task.configuration)) throw failure("INVALID_INPUT", "观察任务必须且只能提供 preset/configuration 一个"); if (task.preset && task.ranges) throw failure("INVALID_INPUT", "预设不能覆盖 ranges"); projectPath(task.csv); },
        execute: async task => (await runQuantLab("research", task, { project: root })).result,
      });
    } else if (command === "research") {
      let bars, metadata = null;
      if (input.csv) {
        if (!input.csv.toLowerCase().endsWith(".csv")) throw failure("INVALID_PATH", "csv must name a .csv file");
        bars = parseOhlcvCsv(await readProjectFile(root, input.csv, DATA_BYTES, "input.csv"));
        let sidecar;
        try { sidecar = await readProjectFile(root, input.csv.replace(/\.csv$/i, ".meta.json"), INPUT_BYTES, "input.csv metadata"); }
        catch (error) { if (error.code !== "FILE_NOT_FOUND") throw error; }
        if (sidecar !== undefined) metadata = parseResearchMetadata(sidecar, bars);
      }
      result = buildResearchReport({ ...input, bars, metadata, path: input.csv || null, synthetic: input.demo === true });
    } else if (command === "portfolio") {
      const path = input.ledger ?? "portfolio/transactions.json";
      const { ledger, fingerprint } = parseTransactions(
        await readProjectFile(root, path, DATA_BYTES, input.ledger ? "input.ledger" : path),
      );
      result = {
        path,
        fingerprint,
        baseCurrency: ledger.baseCurrency,
        accounts: ledger.accounts,
        instruments: ledger.instruments,
        holdings: deriveHoldings(ledger),
        priceBasis:
          "No current prices supplied; market value and unrealized P&L remain unavailable.",
      };
    } else if (command === "notes") {
      if ((notesPage !== undefined || noteId !== undefined) && input.ledger)
        throw failure("INVALID_INPUT", "笔记摘要和单条详情不使用账本，请移除 ledger");
      const path = input.path ?? NOTES_PATH;
      const document = parseNotes(await readProjectFile(root, path, MAX_NOTES_BYTES, input.path ? "input.path" : NOTES_PATH));
      if (notesPage !== undefined) {
        result = { path, ...notesSummary(document.entries, notesPage) };
      } else if (noteId !== undefined) {
        const note = document.entries.find(entry => entry.id === noteId);
        if (!note) throw failure("NOTE_NOT_FOUND", "未找到该笔记，请用 notes --summary 核对完整 ID 和大小写");
        result = { path, note };
      } else {
        const ledger = input.ledger
          ? parseTransactions(await readProjectFile(root, input.ledger, DATA_BYTES, "input.ledger")).ledger
          : undefined;
        result = {
          path,
          document,
          timeline: buildReviewTimeline({ notes: document.entries, ledger }),
        };
      }
    } else {
      if (!input.csv.toLowerCase().endsWith(".csv"))
        throw failure("INVALID_PATH", "csv must name a .csv file");
      const bars = parseOhlcvCsv(await readProjectFile(root, input.csv, DATA_BYTES, "input.csv"));
      if (bars.length > MAX_BARS)
        throw failure("INPUT_TOO_LARGE", `CSV accepts at most ${MAX_BARS} bars`);
      const dataset = {
        path: input.csv,
        bars: bars.length,
        from: bars[0].date,
        to: bars.at(-1).date,
        fingerprint: fingerprintBars(bars),
        ...analyzeDataset(bars),
      };
      if (command === "dataset") result = dataset;
      else if (command === "watch")
        result = { dataset, verdict: evaluateWatchItem(bars, input.item) };
      else {
        if (input.ranges) {
          const combinations = Object.values(input.ranges).reduce(
            (count, values) => count * values.length,
            1,
          );
          if (!Object.keys(input.ranges).length || combinations > 4096)
            throw failure("INVALID_INPUT", "Parameter ranges need 1..4096 combinations");
          const folds =
            command === "walk-forward"
              ? Math.max(
                  1,
                  Math.floor(
                    (bars.length - (input.options?.inSampleBars ?? 504)) /
                      (input.options?.outOfSampleBars ?? 126),
                  ),
                )
              : 1;
          const workBars =
            command === "walk-forward"
              ? combinations * (input.options?.inSampleBars ?? 504) +
                (input.options?.inSampleBars ?? 504) +
                (input.options?.outOfSampleBars ?? 126)
              : combinations * bars.length;
          if (folds * workBars > MAX_WORK)
            throw failure(
              "WORK_LIMIT",
              "Parameter search exceeds the CLI work limit; reduce ranges or data",
            );
        }
        let research;
        if (command === "backtest") {
          research = runBacktest(bars, input.configuration);
          if (!input.includeSeries) {
            const { bars: sourceBars, equity, benchmark, indicators, ...summary } = research;
            research = { ...summary, seriesIncluded: false };
          }
        } else if (command === "parameter-sweep")
          research = parameterSweep(bars, input.configuration, input.ranges, input.options);
        else research = walkForward(bars, input.configuration, input.ranges, input.options);
        result = {
          engine: BACKTEST_ENGINE_RELEASE,
          dataset,
          configuration: input.configuration,
          ...(input.ranges ? { ranges: input.ranges } : {}),
          ...(input.options ? { options: input.options } : {}),
          research,
        };
      }
    }
  } catch (error) {
    if (command === "notes" && notesPage !== undefined && !input.path) {
      if (error.code === "FILE_NOT_FOUND")
        throw failure(error.code, `未找到 ${NOTES_PATH}。查询不会创建文件。新项目可在「笔记」保存第一条后再查。`);
      if (error.code === "EACCES" || error.code === "EPERM")
        throw failure(error.code, `无法读取 ${NOTES_PATH}，请检查项目读取权限后重试。`);
      if (error.name === "NotesValidationError")
        throw failure("INVALID_INPUT", `请检查 ${NOTES_PATH} 的笔记格式。${validationMessage(error)}`);
    }
    if (error.name?.endsWith("ValidationError")) throw failure("INVALID_INPUT", validationMessage(error));
    if (error.code) throw error;
    throw failure("INVALID_INPUT", error.message);
  }
  return { ok: true, command, package: selectedPackage, result };
}

export async function main(argv = process.argv.slice(2), { readStdin = true } = {}) {
  let command,
    project = process.cwd(),
    inputFile;
  const used = new Set();
  let page = 1, noteId;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (["--project", "--input-file", "--summary", "--page", "--id"].includes(token)) {
      if (used.has(token)) throw failure("INVALID_ARGUMENT", `Duplicate option: ${token}`);
      used.add(token);
      if (token === "--summary") continue;
      const value = argv[++index];
      if (!value || value.startsWith("--"))
        throw failure("INVALID_ARGUMENT", `${token} requires a value`);
      if (token === "--project") project = value;
      else if (token === "--id") noteId = value;
      else if (token === "--page") {
        if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))
          throw failure("INVALID_ARGUMENT", "--page 需要从 1 开始的整数");
        page = Number(value);
      } else inputFile = value;
    } else if (!command && (token === "--help" || !token.startsWith("-"))) command = token;
    else throw failure("INVALID_ARGUMENT", `Unknown argument ${index + 1}; use ops`);
  }
  if (used.has("--page") && !used.has("--summary"))
    throw failure("INVALID_ARGUMENT", "请使用 notes --summary --page N");
  const notesPage = used.has("--summary") ? page : undefined;
  validateNotesOptions(command, notesPage, noteId);
  if (command === "ops" || command === "--help") {
    if (inputFile) throw failure("INVALID_ARGUMENT", "ops does not accept an input file");
    return runQuantLab(command, {}, { project });
  }
  if (!Object.hasOwn(schemas, aliases[command] ?? command))
    throw failure("INVALID_ARGUMENT", "A supported command is required; use ops");
  let text;
  if (inputFile) {
    let root;
    try {
      root = await realpath(resolve(project));
    } catch {
      throw failure("INVALID_PATH", "The selected project directory is unavailable");
    }
    text = await readProjectFile(root, inputFile, INPUT_BYTES, "--input-file");
    if (!text.trim()) throw failure("INVALID_INPUT", "--input-file must contain a JSON object");
  } else {
    const chunks = [];
    let bytes = 0;
    if (readStdin && !process.stdin.isTTY)
      for await (const chunk of process.stdin) {
        bytes += chunk.length;
        if (bytes > INPUT_BYTES)
          throw failure("INPUT_TOO_LARGE", `JSON input exceeds ${INPUT_BYTES} bytes`);
        chunks.push(chunk);
      }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      throw failure("INVALID_INPUT", "Input must contain valid UTF-8 text");
    }
  }
  return runQuantLab(command, text.trim() ? json(text) : {}, {
    project, notesPage, noteId,
  });
}

const invokedPath = process.argv[1]
  ? await realpath(resolve(process.argv[1])).catch(() => null)
  : null;
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main()
    .then((result) => {
      const text = JSON.stringify(result);
      if (Buffer.byteLength(text) > OUTPUT_BYTES)
        throw failure(
          "OUTPUT_TOO_LARGE",
          "Result exceeds the CLI output limit; reduce the input or omit series",
        );
      process.stdout.write(`${text}\n`);
    })
    .catch((error) => {
      const code = error.code ?? "OPERATION_FAILED";
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: { code, message: String(error.message).slice(0, 4096) } })}\n`,
      );
      process.exitCode = [
        "INVALID_ARGUMENT",
        "INVALID_INPUT",
        "INVALID_PATH",
        "FILE_NOT_FOUND",
        "NOTE_NOT_FOUND",
        "INPUT_TOO_LARGE",
        "WORK_LIMIT",
      ].includes(code)
        ? 2
        : 1;
    });
}
