import { readFile } from "node:fs/promises";
import { main } from "./starter.mjs";
import { runConsole } from "./panel-console.mjs";

const manifest = new URL("../../.codeshell-panel/panel.json", import.meta.url);
const { id } = JSON.parse(await readFile(manifest, "utf8"));
if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: { code: "INVALID_PANEL_ID", message: "Invalid Panel App id." },
    }) + "\n",
  );
  process.exitCode = 1;
} else {
  await runConsole(id, (argv) => main(argv), { example: ["context"] });
}
