// Long-lived terminal adapter. Only a package's own CLI is callable, never shell source.
import { once } from "node:events";
import { realpath, stat } from "node:fs/promises";

const lineLimit = 16 * 1024;
const outputLimit = 16 * 1024 * 1024;
const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });

async function write(receipt) {
  const text = JSON.stringify(receipt);
  if (Buffer.byteLength(text) > outputLimit)
    throw Object.assign(new Error("结果过大，请先核对实际执行状态并缩小查询范围。"), {
      code: "OUTPUT_TOO_LARGE",
    });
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
      if (size > lineLimit) throw invalid("命令超过 16 KiB，请改用 --input-file。");
      return { text: decoder.decode(Buffer.concat(parts)).trim() };
    } catch (error) {
      return { error };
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

function argumentsFor(text) {
  const tokens = text.startsWith("[") ? JSON.parse(text) : text.split(/\s+/u);
  if (
    !Array.isArray(tokens) ||
    !tokens.length ||
    tokens.length > 64 ||
    tokens.some((word) => typeof word !== "string" || !word || /[\u0000-\u001f]/u.test(word)) ||
    tokens[0].startsWith("_") ||
    tokens.some((word) => /^--project(?:=|$)/u.test(word))
  )
    throw invalid("请使用公开命令。项目在控制台启动时固定，切换项目请重新启动。");
  return tokens;
}

async function identity(path) {
  const info = await stat(path, { bigint: true });
  return [info.dev, info.ino].join(":");
}

export async function runConsole(name, invoke) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--project" || !args[1]))
      throw invalid("用法：node console.mjs [--project 项目目录]");
    const project = await realpath(args[1] ?? process.cwd());
    process.chdir(project);
    const initial = await identity(project);
    const entry = await identity(process.argv[1]);
    const interactive = process.stdin.isTTY && process.stderr.isTTY;
    const prompt = () => {
      if (interactive) process.stderr.write(name + "> ");
    };
    const help = {
      usage: "ops 查看操作，:status 查看当前项目，:quit 退出。含空格的参数请用 JSON 数组。",
      example: ["ops"],
      maxLineBytes: lineLimit,
    };
    if (interactive) process.stderr.write(help.usage + "\n");
    prompt();
    for await (const { text, error } of lines(process.stdin)) {
      if (text === ":quit" || text === ":exit") break;
      if (initial !== (await identity(project)) || entry !== (await identity(process.argv[1])))
        throw invalid("项目或安装包已更换，请重新打开控制台。");
      // A foreground CLI may handle its own cancellation and resolve afterwards.
      // Never continue with buffered commands when that happens.
      let stopped = false;
      const stop = (signal) => {
        stopped = true;
        process.exitCode = signal === "SIGINT" ? 130 : 143;
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        if (error) throw error;
        if (text === ":status") await write({ ok: true, result: { panel: name, project } });
        else if (text === ":help") await write({ ok: true, result: help });
        else if (text) await write(await invoke(argumentsFor(text), project));
      } catch (error) {
        await write(failure(error));
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      if (stopped) break;
      prompt();
    }
  } catch (error) {
    process.exitCode = 1;
    await write(failure(error));
  }
}
