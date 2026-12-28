#!/usr/bin/env node
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getSystemErrorMap } from "node:util";
import { incrementCount } from "../counter.mjs";

const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });
const counterUsage = 'counter --input-file "counter data.json"';
const operations = [
  {
    name: "context",
    readOnly: true,
    description:
      "默认显示当前工作区路径。 Report a local project path without changing the working directory.",
  },
  {
    name: "counter",
    readOnly: true,
    description:
      "CLI 只读计算 value + amount，面板的本页计数保持不变。 " +
      `Return value + amount (max ${Number.MAX_SAFE_INTEGER}, no writes). ${counterUsage} reads UTF-8 JSON up to 16 KiB. Relative paths use the working directory. Run context without arguments to check it.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["value"],
      properties: {
        value: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        amount: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 1 },
      },
    },
  },
];
const catalog = { operations, inputExamples: { counter: { value: 5, amount: 4 } } };

async function projectRoot(directory) {
  try {
    const root = await realpath(directory);
    if ((await stat(root)).isDirectory()) return root;
  } catch ({ code }) {
    const message = "Cannot access project directory. Check --project and permissions.";
    throw Object.assign(new Error(message), { code });
  }
  throw invalid("project must be a directory");
}

async function readInput(cwd, file) {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const handle = await open(resolve(cwd, file), flags).catch(({ code, errno }) => {
    // Native error messages include the resolved path. Show the directory only on request.
    const reason = getSystemErrorMap().get(errno)?.[1] ?? "check the path and permissions";
    const hint =
      code === "ENOENT" && !isAbsolute(file)
        ? ". Run context without arguments to check the working directory."
        : "";
    throw Object.assign(new Error(`Cannot open --input-file (${reason})${hint}`), { code });
  });
  try {
    if (!(await handle.stat()).isFile()) throw invalid("input-file must be a regular file");
    const bytes = Buffer.alloc(16 * 1024 + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > 16 * 1024) throw invalid("input-file exceeds 16 KiB");
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      throw invalid("input-file must use UTF-8 encoding");
    }
    if (!text.trim()) throw invalid("input-file is empty. Supply a JSON object.");
    try {
      return JSON.parse(text);
    } catch (error) {
      // Parser messages can quote file contents. Only show a location when available.
      const location = error.message.match(/\(line \d+ column \d+\)$/u)?.[0];
      throw invalid("input-file has invalid JSON" + (location ? ` ${location}` : ""));
    }
  } finally {
    await handle.close();
  }
}

const entry = process.argv[1] && (await realpath(process.argv[1]).catch(() => null));
const standalone = entry && pathToFileURL(entry).href === import.meta.url;
// The console imports main and fixes its project at startup.
const usage = [
  standalone ? `${basename(entry)} ops | context [--project dir]` : ":help | ops | context",
  counterUsage,
].join(" | ");

export async function main(argv, { cwd = process.cwd() } = {}) {
  const [command, ...args] = argv;
  if (!args.length && ["help", "-h", "--help"].includes(command))
    return { ok: true, result: { usage, ...catalog } };
  if (!["ops", "context", "counter"].includes(command)) throw invalid(`Usage: ${usage}`);
  const allowed =
    command === "context" ? ["--project"] : command === "counter" ? ["--input-file"] : [];
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!allowed.includes(name)) throw invalid(`Unexpected argument ${index + 1} after ${command}`);
    if (Object.hasOwn(options, name)) throw invalid(`Duplicate option ${name}`);
    if (!value || value.startsWith("--")) throw invalid(`${name} requires a value`);
    options[name] = value;
  }
  if (command === "ops") return { ok: true, result: catalog };
  if (command === "context") {
    const root = await projectRoot(resolve(cwd, options["--project"] || "."));
    return { ok: true, result: { root, runtime: "node", persistence: "none" } };
  }
  if (!options["--input-file"]) throw invalid("counter requires --input-file");
  const input = await readInput(cwd, options["--input-file"]);
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !["value", "amount"].includes(key))
  )
    throw invalid("counter input must be an object containing value and optional amount");
  return { ok: true, result: { value: incrementCount(input.value, input.amount) } };
}

if (standalone) {
  try {
    process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({
        ok: false,
        error: {
          code: error.code || "OPERATION_FAILED",
          message: error.message,
        },
      })}\n`,
    );
    process.exitCode = error.code === "INVALID_ARGUMENT" ? 2 : 1;
  }
}
