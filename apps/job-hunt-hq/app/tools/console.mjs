import { main } from "./job-hunt.mjs";
import { runConsole } from "./panel-console.mjs";

// Pin the chosen root even if an ancestor also has a job hunt snapshot.
await runConsole(
  "job-hunt-hq",
  (argv, project) => main(argv[0] === "ops" ? argv : [...argv, "--project", project]),
  {
    extra: ["init", "observe"],
    example: ["run", "get_job_search_context", "--counts"],
    readOptions: { "run get_job_search_context": ["--summary"] },
  },
);
