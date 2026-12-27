#!/usr/bin/env node
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { incrementCount } from "../counter.mjs";

const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });
const counterUsage = 'counter --input-file "counter data.json"';
const operations = [
  { name: "context", readOnly: true, description: "Read the selected local project directory." },
  {
    name: "counter",
    readOnly: true,
    description: `Add amount to value without saving state. The sum must not exceed ${Number.MAX_SAFE_INTEGER}. Run ${counterUsage} with UTF-8 JSON up to 16 KiB.`,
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

async function readInput(path) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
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
  while (args.length) {
    const name = args.shift(),
      value = args.shift();
    if (!allowed.includes(name) || Object.hasOwn(options, name) || !value || value.startsWith("--"))
      throw invalid(`Invalid option: ${name ?? ""}`);
    options[name] = value;
  }
  if (command === "ops") return { ok: true, result: catalog };
  if (command === "context") {
    const root = await realpath(resolve(cwd, options["--project"] || "."));
    if (!(await stat(root)).isDirectory()) throw invalid("project must be a directory");
    return { ok: true, result: { root, runtime: "node", persistence: "none" } };
  }
  if (!options["--input-file"]) throw invalid("counter requires --input-file");
  const input = await readInput(resolve(cwd, options["--input-file"]));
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
