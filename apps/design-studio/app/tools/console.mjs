import { main } from "./design-studio.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole("design-studio", (argv) => main(argv), {
  example: ["run", "list"],
});
