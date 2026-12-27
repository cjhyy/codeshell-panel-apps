// The Host sends one request and authorizes its dispatch by closing stdin.
// Allow the bridge's 12 s lifecycle retry budget, but release an abandoned
// pipe even if the caller disappears before it can end or cancel the request.
const INPUT_DEADLINE_MS = 15_000;

export async function* entryInput(stream, signal) {
  const cancelled = () => Object.assign(new Error("已取消读取请求。"), { code: "CANCELLED" });
  if (signal?.aborted) throw cancelled();
  const cancel = () => stream.destroy(cancelled());
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    stream.destroy(Object.assign(new Error("未收到完整请求，请刷新后重试。"), {
      code: "INPUT_TIMEOUT",
    }));
  }, INPUT_DEADLINE_MS);
  try {
    yield* stream;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
