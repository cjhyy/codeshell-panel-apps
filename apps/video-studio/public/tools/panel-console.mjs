// Long-lived terminal adapter. Only a package's own CLI is callable, never shell source.
import { once } from "node:events";
import { writeSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createInterface } from "node:readline";

const lineLimit = 16 * 1024;
const outputLimit = 16 * 1024 * 1024;
const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });

// JSON already escapes C0. Escape C1, line and direction controls too so
// paths and task titles stay inert in a terminal and round-trip with JSON.parse.
function displayJson(value, spaces) {
  return JSON.stringify(value, null, spaces).replace(
    /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

async function writeReceipt(receipt, pretty) {
  let text = displayJson(receipt);
  const bytes = Buffer.byteLength(text);
  if (bytes > outputLimit)
    throw Object.assign(new Error("结果过大，请先核对实际执行状态并缩小查询范围。"), {
      code: "OUTPUT_TOO_LARGE",
    });
  // Reformat the inert snapshot, never a second read of an operation result.
  // A large receipt must still reach the terminal without doubling its size.
  if (pretty && bytes <= 128 * 1024) {
    const formatted = displayJson(JSON.parse(text), 2);
    if (Buffer.byteLength(formatted) <= outputLimit) text = formatted;
  }
  if (!process.stdout.write(text + "\n")) await once(process.stdout, "drain");
}

function failure(error) {
  return {
    ok: false,
    error: {
      code: String(error?.code || "OPERATION_FAILED").slice(0, 100),
      message: String(error?.message || error).slice(0, 4096),
      ...(error?.jobId ? { jobId: String(error.jobId).slice(0, 100) } : {}),
    },
  };
}

// Backpressure includes the input stream: do not build an unbounded queue behind a slow write.
async function* lines(stream) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts = [],
    size = 0;
  const finish = () => {
    try {
      if (size > lineLimit) return { error: invalid("命令超过 16 KiB，请改用 --input-file。") };
      return { text: decoder.decode(Buffer.concat(parts)).trim() };
    } catch {
      return { error: invalid("命令需要 UTF-8 编码，请检查输入后重试。") };
    } finally {
      parts = [];
      size = 0;
    }
  };
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? chunk.length : end);
      size += part.length;
      if (size <= lineLimit && part.length) parts.push(part);
      if (end === -1) break;
      yield finish();
      start = end + 1;
    }
  }
  if (size) yield finish();
}

// A quote groups a whole argument only when it starts the word. All other
// characters are data, including apostrophes in names and Windows backslashes.
function words(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/u.test(text[index])) {
      index++;
      continue;
    }
    const start = index;
    const quote = text[index];
    if (quote !== '"' && quote !== "'") {
      while (index < text.length && !/\s/u.test(text[index])) index++;
      tokens.push(text.slice(start, index));
      continue;
    }
    const end = text.indexOf(quote, start + 1);
    if (end < 0 || (end + 1 < text.length && !/\s/u.test(text[end + 1])))
      throw invalid("请用一对引号包住整个参数。参数中含有同类引号时，请用 JSON 数组。");
    tokens.push(text.slice(start + 1, end));
    index = end + 1;
  }
  return tokens;
}

function argumentsFor(text) {
  // A copied request body can contain private fields. It is never a command
  // name. Reject it before dispatch, without parsing or quoting its contents.
  if (text.startsWith("{"))
    throw invalid(
      "请先输入命令名。JSON 对象不能单独执行。用 :help 命令名 查看用法。需要请求文件时，将对象保存为 request.json，再给命令加上 --input-file request.json。",
    );
  let tokens;
  if (text.startsWith("[")) {
    try {
      tokens = JSON.parse(text);
    } catch {
      // A parser diagnostic may include a fragment of a private argument.
      throw invalid('JSON 数组格式有误。请用双引号包住每个参数，例如 ["ops"]。');
    }
  } else tokens = words(text);
  if (!Array.isArray(tokens) || !tokens.length || tokens.length > 64)
    throw invalid("每行需要 1 到 64 个参数，包含命令名。");
  if (tokens.some((word) => typeof word !== "string" || !word || /[\u0000-\u001f]/u.test(word)))
    throw invalid("每个参数都需要是不含控制字符的非空字符串。");
  // JSON escapes can encode a lone surrogate even on a valid UTF-8 line.
  // File APIs would replace it with U+FFFD and could select a different file.
  if (tokens.some((word) => /[\ud800-\udfff]/u.test(word)))
    throw invalid("参数含有不完整的 Unicode 字符，请核对原始内容后重试。");
  if (tokens[0].startsWith("_")) throw invalid("请从 :commands 选择公开命令。");
  if (tokens.some((word) => /^--project(?:=|$)/u.test(word)))
    throw invalid("项目在控制台启动时固定，切换项目请重新启动。");
  return tokens;
}

// A moved or inaccessible directory can surface between any two lines.
// Preserve the OS code without printing an absolute path in a copied error.
function unavailable(error, location) {
  return Object.assign(new Error(location + "不可用，请检查位置和访问权限后重新打开控制台。"), {
    code: error.code || "LOCATION_UNAVAILABLE",
  });
}

async function enterProject(directory) {
  try {
    const project = await realpath(directory ?? process.cwd());
    process.chdir(project);
    return project;
  } catch (error) {
    throw unavailable(error, "项目目录");
  }
}

async function identity(path, location) {
  try {
    const info = await stat(path, { bigint: true });
    return [info.dev, info.ino].join(":");
  } catch (error) {
    throw unavailable(error, location);
  }
}

// Completion and focused help share the installed CLI's public operation list.
// Never execute a command (even with a help flag) to discover its parameters.
const publicName = /^[a-z][a-z0-9._/-]*$/iu;
function publicCommands({ result }, extra) {
  const prefix = Array.isArray(result) ? "run " : "";
  const operations = Array.isArray(result) ? result : (result.commands ?? result.operations ?? []);
  const commands = new Map(["ops", ...extra].map((command) => [command, { command }]));
  for (const operation of operations) {
    const name = typeof operation === "string" ? operation : operation.name;
    if (typeof name !== "string" || !publicName.test(name)) continue;
    const command = prefix + name;
    commands.set(command, {
      command,
      description: operation.description,
      readOnly:
        operation.readOnly ??
        (Array.isArray(result.readOnlyCommands)
          ? result.readOnlyCommands.includes(name)
          : undefined),
      inputSchema: operation.inputSchema ?? result.inputSchemas?.[name],
      inputExample: result.inputExamples?.[name] ?? result.inputs?.[name],
    });
  }
  // Aliases can only describe a real, already listed operation. Never
  // dispatch using help metadata or allow aliases to replace a command.
  if (!prefix) {
    for (const [alias, target] of Object.entries(result.aliases ?? {})) {
      const detail = commands.get(target);
      if (!publicName.test(alias) || commands.has(alias) || !detail || detail.aliasOf) continue;
      commands.set(alias, { ...detail, command: alias, aliasOf: target });
    }
  }
  return commands;
}

// Only human terminals get line editing and in-memory history. Piped input stays byte bounded.
async function* terminalLines(terminal) {
  try {
    for await (const line of terminal) {
      if (Buffer.byteLength(line) > lineLimit)
        yield { error: invalid("命令超过 16 KiB，请改用 --input-file。") };
      else yield { text: line.trim() };
    }
  } finally {
    terminal.close();
  }
}

// Finish flags only after the operator has typed the command and a space.
// Both the welcome example and package hints must name a public read.
// Complete only the first option, never values or paths from help text.
function consoleCompleter(commands, choices, example, readOptions) {
  const lookups = [...commands.keys()].map((command) => ":help " + command);
  const options = new Map();
  const addOptions = (name, flags) => {
    if (commands.get(name)?.readOnly !== true || !Array.isArray(flags)) return;
    const values = options.get(name) ?? new Set();
    for (const flag of flags)
      if (typeof flag === "string" && /^--[a-z][a-z0-9-]*$/u.test(flag) && flag !== "--project")
        values.add(flag);
    if (values.size) options.set(name, values);
  };
  addOptions(example.slice(0, -1).join(" "), example.slice(-1));
  for (const [name, flags] of Object.entries(readOptions)) addOptions(name, flags);
  return (line) => {
    const prefix = line.slice(0, line.lastIndexOf(" ") + 1);
    let candidates = choices;
    if (line.startsWith(":help ")) candidates = lookups;
    else if (line.startsWith(":commands ")) {
      const terms = prefix.trim().toLowerCase().split(/\s+/u);
      candidates = terms.includes("--read-only") ? [] : [prefix + "--read-only"];
    } else {
      const flags = options.get(prefix.trim().replace(/\s+/gu, " "));
      if (flags) candidates = Array.from(flags, (flag) => prefix + flag);
    }
    return [candidates.filter((candidate) => candidate.startsWith(line)), line];
  };
}

// A docked terminal may be only 40 columns wide. Keep the whole project
// path, then give the example a line to itself. :help has the full syntax.
function welcome(name, project, help, picker) {
  const title = name + " · " + displayJson(project);
  const example = help.example.join(" ");
  const width = process.stderr.columns;
  if (width > 0 && width < 80) {
    return [
      title,
      ":commands --read-only  查只读命令",
      ":status 项目   :help 帮助   :quit 退出",
      "Tab 补全   ↑↓ 历史" + (picker ? "   :switch 切换" : ""),
      "示例 " + example,
      "",
    ].join("\n");
  }
  return title + "\n" + help.usage + "\n示例  " + example + "    Tab 补全，↑ ↓ 浏览本次输入。\n";
}

export async function runConsole(name, invoke, { extra = [], example = ["ops"], readOptions = {} } = {}) {
  let terminal;
  let pretty = false;
  const write = (receipt) => {
    // readline echoes type-ahead while a slow operation is running. Keep
    // its reply separate from an unfinished line on a shared terminal.
    if (process.stdout.isTTY && terminal?.line && !terminal.closed) process.stderr.write("\n");
    return writeReceipt(receipt, pretty);
  };
  let stopped = false;
  const stop = (signal) => {
    stopped = true;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
  };
  try {
    const args = process.argv.slice(2);
    const interactive = process.stdin.isTTY && process.stderr.isTTY;
    const tty = interactive && process.stdout.isTTY;
    const picker = tty && process.env.CODESHELL_PANEL_PICKER === "fd3-v1";
    // Do not pass the host's foreground terminal capability to nested CLIs.
    delete process.env.CODESHELL_PANEL_PICKER;
    const launch = "node console.mjs [--project 项目目录]";
    const help = {
      usage:
        ":commands 列出命令，可加关键词或 --read-only 筛选标为只读的命令，:help 命令名 查看单个命令，ops 查看全部参数，:status 查看项目，" +
        (tty ? ":format pretty 分行显示，:format compact 恢复单行，" : "") +
        (picker ? ":switch 切换面板，" : "") +
        ":quit 退出。含空格的参数可用单引号、双引号或 JSON 数组。",
      example,
      maxLineBytes: lineLimit,
    };
    if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) {
      await write({ ok: true, result: { panel: name, launch, ...help } });
      return;
    }
    if (args.length && (args.length !== 2 || args[0] !== "--project" || !args[1]))
      throw invalid("用法：" + launch);
    const project = await enterProject(args[1]);
    const projectIdentity = () => identity(project, "项目目录");
    const entryIdentity = () => identity(process.argv[1], "面板入口");
    const initial = await projectIdentity();
    const entry = await entryIdentity();
    let commands;
    const discover = async () =>
      (commands ??= publicCommands(await invoke(["ops"], project), extra));
    if (interactive) {
      const catalog = await discover();
      const names = [...catalog.keys()];
      const choices = [...names, ":commands", ":status", ":help", ":quit"];
      if (picker) choices.push(":switch");
      if (tty) choices.push(":format pretty", ":format compact");
      process.stderr.write(welcome(name, project, help, picker));
      terminal = createInterface({
        input: process.stdin,
        output: process.stderr,
        terminal: true,
        prompt: name + "> ",
        historySize: 32,
        removeHistoryDuplicates: true,
        completer: consoleCompleter(catalog, choices, example, readOptions),
      });
      // Raw-mode terminals deliver Ctrl+C to readline. Forward it to the same
      // cancellation handlers as a signal from a non-interactive parent.
      terminal.on("SIGINT", () => {
        // readline can queue entire pasted lines before the first await resumes.
        // Closing the interface alone still delivers those queued lines.
        stop("SIGINT");
        terminal.close();
        process.emit("SIGINT", "SIGINT");
      });
      terminal.prompt();
    }
    const input = terminal ? terminalLines(terminal) : lines(process.stdin);
    for await (const { text, error } of input) {
      if (stopped || text === ":quit" || text === ":exit") break;
      if (initial !== (await projectIdentity()) || entry !== (await entryIdentity()))
        throw invalid("项目或安装包已更换，请重新打开控制台。");
      if (stopped) break;
      // A foreground CLI may handle its own cancellation and resolve afterwards.
      // Never continue with buffered commands when that happens.
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        if (error) throw error;
        if (/^:switch(?:\s|$)/u.test(text)) {
          if (!picker) throw invalid("请在交互终端中用 code-shell panel console 选择面板。");
          if (text !== ":switch") throw invalid("请单独输入 :switch，然后在菜单里选择面板。");
          // Ask only for a fresh menu. No command or panel ID may cross this boundary.
          writeSync(3, "?");
          break;
        }
        if (/^:format(?:\s|$)/u.test(text)) {
          if (!tty) throw invalid("只有交互终端可以切换显示格式。");
          const mode = text.slice(7).trim();
          if (mode && mode !== "pretty" && mode !== "compact")
            throw invalid("请输入 :format pretty 或 :format compact。");
          if (mode) pretty = mode === "pretty";
          await write({ ok: true, result: { format: pretty ? "pretty" : "compact" } });
        } else if (text === ":status") await write({ ok: true, result: { panel: name, project } });
        else if ([":help", "-h", "--help"].includes(text)) await write({ ok: true, result: help });
        else if (/^:help\s/u.test(text)) {
          const command = text.slice(5).trim().replace(/\s+/gu, " ");
          const detail = (await discover()).get(command);
          if (!detail)
            throw invalid("找不到这个命令。请从 :commands 中选择完整命令名，不要附加参数。");
          await write({ ok: true, result: detail });
        } else if (/^:commands(?:\s|$)/u.test(text)) {
          const filters = new Set(text.slice(":commands".length).toLowerCase().match(/\S+/gu));
          const onlyReads = filters.delete("--read-only");
          const terms = [...filters];
          const matches = [];
          for (const { command, description, aliasOf, inputSchema, inputExample, readOnly } of (
            await discover()
          ).values()) {
            // This filter is for discovery only. Never infer from a command
            // name, or accept a truthy string in place of an explicit flag.
            if (onlyReads && readOnly !== true) continue;
            // Each term must be present on this same command. A translated
            // description and a flag in its example can satisfy separate terms.
            if (terms.length) {
              const fields = [command, description, aliasOf, inputSchema?.description];
              if (inputExample !== undefined) fields.push(JSON.stringify(inputExample));
              const text = fields
                .filter((part) => typeof part === "string")
                .join("\n")
                .toLowerCase();
              if (!terms.every((term) => text.includes(term))) continue;
            }
            matches.push(command);
          }
          await write({ ok: true, result: { commands: matches } });
        } else if (text) await write(await invoke(argumentsFor(text), project));
      } catch (error) {
        await write(failure(error));
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      if (stopped) break;
      // The operator may already be editing the middle of the next command.
      if (terminal && !terminal.closed) terminal.prompt(true);
    }
  } catch (error) {
    process.exitCode = 1;
    await write(failure(error));
  } finally {
    terminal?.close();
  }
}
