import { main } from "./design-studio.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole("design-studio", (argv) => main(argv), {
  example: ["run", "list"],
  readOptions: { "run list": ["--filter"], "run inspect": ["--path"], "run brief": ["--path"] },
});
