// The two task views read the same Host catalog. Only identical, concurrent
// list calls may share a response. Individual reads and commands remain scoped.
export function createProjectTaskPolling(scope, hidden) {
  const pages = new Map();
  const clients = [];
  let paused = hidden;
  let timer = null;

  function call(method, params) {
    if (method !== "tasks.list") return scope.call(method, params);
    const key = JSON.stringify(params);
    if (!pages.has(key)) {
      const read = scope.call(method, params).finally(() => {
        if (pages.get(key) === read) pages.delete(key);
      });
      pages.set(key, read);
    }
    return pages.get(key);
  }

  function schedule() {
    if (paused || !scope.active() || !clients.some(client => client.poll)) {
      clearTimeout(timer);
      timer = null;
    } else if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        const due = clients.filter(client => client.poll);
        for (const client of due) client.poll = false;
        for (const client of due) client.run();
      }, 5000);
    }
  }

  function watch(jobs, load, onError) {
    const client = { pending: null, poll: false, interrupted: false, run: () => void refresh().catch(onError) };
    clients.push(client);
    function refresh(options = {}) {
      if (!scope.active()) return Promise.resolve();
      if (paused) {
        client.interrupted = true;
        return Promise.resolve();
      }
      if (client.pending) return client.pending;
      client.poll = client.interrupted = false;
      schedule();
      const current = () => client.pending === read && scope.active() && !paused;
      const read = Promise.resolve().then(() => current() && load(options, current))
        .catch(error => { if (current()) throw error; })
        .finally(() => {
          if (!current()) return;
          client.pending = null;
          client.poll = [...jobs.values()].some(job => ["queued", "running", "cancelling"].includes(job.status));
          schedule();
        });
      client.pending = read;
      return read;
    }
    return refresh;
  }

  return {
    call, watch,
    pause() {
      paused = true;
      pages.clear();
      for (const client of clients) {
        if (client.pending) client.interrupted = true;
        client.pending = null;
      }
      schedule();
    },
    resume() {
      if (!paused || !scope.active()) return;
      paused = false;
      for (const client of clients) if (client.interrupted) client.run();
      schedule();
    },
  };
}
