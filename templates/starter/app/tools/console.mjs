import { main } from "./starter.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole("starter-panel", (argv) => main(argv), { example: ["context"] });
