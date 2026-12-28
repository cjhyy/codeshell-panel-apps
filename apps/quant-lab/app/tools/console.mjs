import { main } from "./quant-lab.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole("quant-lab", (argv) => main(argv, { readStdin: false }), {
  example: ["presets"],
  readOptions: { notes: ["--summary", "--id"] },
});
