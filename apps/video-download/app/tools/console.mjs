import { main } from "./video-download.mjs";
import { runConsole } from "./panel-console.mjs";

await runConsole(
  "video-download",
  async (argv, project) => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      return await main(
        ["ops", "help"].includes(argv[0]) ? argv : [...argv, "--project", project],
        {
          signal: controller.signal,
          onProgress: (progress) =>
            process.stderr.write(JSON.stringify({ type: "progress", progress }) + "\n"),
        },
      );
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  },
  { example: ["jobs", "--summary"], readOptions: { status: ["--summary"] } },
);
