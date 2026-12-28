import { runProjectCli } from "./video-studio.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole("video-studio", (argv) => runProjectCli(argv), {
  example: ["overview"],
  readOptions: { inspect: ["--input-file"] },
});
