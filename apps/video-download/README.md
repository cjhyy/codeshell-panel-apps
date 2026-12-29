# Mimi Download

Mimi Download 0.26.0 provides one project download runtime for Chat, the Node CLI
and the panel. Public downloads saved inside the project share task IDs,
configuration, queue settings, progress and files. Opening a panel observes those
records; it does not own or keep the worker alive.

## Download from Chat, a terminal or the panel

Desktop Chat uses Mimi Download's panel tools to inspect links, apply requested
settings, submit downloads and track the returned task IDs through completion.
The bilingual `video-download-cli` skill also covers the installed CLI for
headless sessions and explicit terminal requests.

The panel retains batch links, metadata inspection, playlist selection, quality
preferences, MP3, human/automatic subtitles, language presets, AI search and error
analysis. Paste up to 100 links. **Download now** admits work to the project queue.
Open **More options** to set playlist range, subtitles, account or destination.
Its **Add to queue** button saves a pending task for a later start. The Tasks tab shows a running count
and contains the queue settings and details. Start pending work explicitly
from the task card or **Start pending downloads**. Existing matches and actual
output files are checked before treating a video as already downloaded.

The shared queue defaults to two concurrent downloads and supports one to four.
Queue settings persist per project and are visible to every entry point. Pausing
the shared queue stops new admission; currently running downloads continue.
Cancel a task to stop it, then explicitly retry to reuse its partial files.
Lowering concurrency does not kill running tasks. Each worker confirms its owned
process tree has exited before releasing its slot.

Tasks and History automatically discover downloads created by Chat or terminals,
including when the list was empty. Cards and history retain their real backend
identity. The same controls can start pending tasks, cancel, retry, check files or
archive records. Archiving and clearing history never delete downloaded media.
File opening and playback recheck actual files and use an authorized directory;
a path in task JSON is never a directory grant. External CLI outputs require the
original directory to be selected before panel file actions.

Use space-separated words to find downloads by title, source (聊天 / 终端 / 面板),
task ID, URL, directory or output filename. Task filters apply to both the cards
and queue details. **Start pending downloads** starts only matching pending
records in the current list. Pausing, continuing and configuring the shared queue
still affect the whole project. Chat queries use the unfiltered records.
In History, **Check files** and **Clear results** apply only to matching records
at click time. **Clear filters** restores the full list.

While visible, the panel checks pending and active tasks every five seconds.
After three matching, complete reads with no outstanding work, automatic
discovery slows to ten seconds, then twenty seconds. A new external job can
take up to twenty seconds to appear in an idle panel under normal conditions.
A click, keystroke, Chat context request or manual refresh wakes the observer.
Partial lists, warnings and failed reads keep the regular cadence.

On supported CodeShell versions, the panel opts into local startup preload
through `app/panel-startup.json`. In a trusted project it prepares the saved
queue, download history, search history and status of saved Host tasks.
Agent setup and live queue control are checked on first use. Restored tasks
stay disabled until the Host supplies the current queue settings.
The panel can also locate yt-dlp and ffmpeg without running them. No terminal
or persistent CLI is required. Preload never starts or resumes a download,
runs a helper, requests a directory grant, accesses accounts or contacts a site.

A trusted, project-scoped panel remembers the time and counts from a complete
shared task list in browser storage. On the next preload, counts under 24 hours
old appear as a dated preview. Only the authorized live list supplies task
details and controls. Showing the panel or using a download tool starts that
read and verifies tool versions. Chat can read or cancel a task as soon as its
first queue snapshot is available, even during a slow tool check. A project
switch or loss of trust invalidates the preloaded view.

When the Host hides the panel, periodic shared worker queries stop. Chat can
still request a current snapshot on demand. Showing the panel refreshes the
list without starting downloads. Refused execution stays paused until a manual
retry. With a Host project scope and browser storage, reopening the panel
selects the last explicitly viewed shared task, even when it has since moved to
History. Only its ID is saved as a view preference. If a partial list omits that
ID, the panel displays it for verification and waits for a matching record.

After a failed list or queue read, shared controls pause and the last known records
remain visible. A successful refresh restores controls. Reconnecting never
replays pending commands. If a terminal changes the queue while the panel is
saving, the panel shows the newer settings and identifies the rejected change.

## AI search accounts

AI search defaults to anonymous lookup. Its YouTube and Bilibili account selectors
are independent of the download form and never select a saved account automatically.
Select an account explicitly, or leave a platform anonymous. Before starting an AI
request, the panel checks the selected account's saved revision and asks the Host
to authorize it for yt-dlp. Both platform search and video metadata lookup receive
only sealed file argument handles; Cookie contents never enter the panel, model
prompts or the Node/Bing search fallback.

An account lookup requires a compatible Host and yt-dlp. A changed account,
cancelled authorization or failed authenticated lookup does not fall back to
anonymous search. A saved account is not proof that the website still accepts the
login: if necessary, log in and save it again from the download page where supported,
or from the Desktop Host executing this project for remote Web entry points. Then
refresh the search account list and explicitly select the new login. Recovery retains only
the selected account ID and revision and requests fresh authorization. Anonymous
search remains available on older Hosts without account-query support.

## Runtime and environment state

Installed CLI commands are available without an open panel. Workers start only
for submitted work and exit when done; there is no permanently idle daemon or
operating-system login service. Closing the panel stops observation and short
page-owned queries, not independent download workers. A running machine and
execution environment are still required. Interrupted work is never restarted
without an explicit request.

Environment snapshots are shared between the panel and CLI. Local executable
versions are cached for up to six hours; failed observations expire after one
minute. Tool probes allow up to 30 seconds for slow standalone startup and settle
concurrently before returning. Snapshots are bound to the actual PATH, relevant
execution settings, Node and tool file identities. File replacement, missing
tools or changed settings invalidate the cache. Shell/session bookkeeping does
not invalidate an otherwise identical environment. Each panel still obtains its
own current Host executable grants. Preloaded tool paths are reused for up to
30 seconds. Opaque handles and credentials are never serialized into this cache.

The initial task list includes queue state, avoiding redundant native startup
queries. Short process lifecycle calls back off within a fixed budget only when
the Host explicitly rejects them with `RATE_LIMITED`; unknown replies are never
replayed. If an input write has an unknown result, the panel requests cancellation
without sending EOF. The task and environment helpers discard input and exit if
EOF does not arrive within 15 seconds. This deadline ends before execution starts.
Failed commands await a bounded stop request, and the Host retains execution
custody until the actual process has exited. Scheduled idle reads wait for the
environment helper to finish. Manual refresh remains available. Hiding the panel
pauses scheduled reads of both the shared service and Host task queue. Reopening
refreshes them without resuming queued work.

The panel distinguishes connecting to the Host, restoring tasks and records,
requesting a helper process, and checking tool results. A pending process request
asks the user to complete any confirmation shown by the Host; it does not claim
that a confirmation has already appeared. AI model discovery runs separately from
download readiness. A failed startup remains unverified, rather than reporting
that yt-dlp is missing, and exposes a manual retry. Pending requests are not
restarted automatically. An existing running download can defer environment
detection until the work finishes.

The official yt-dlp latest-release query has its own 24-hour cache and runs
separately from local readiness. Network failure does not mark working local
tools unusable. Use **Refresh dependencies** or `doctor --refresh` after repair;
`doctor --latest` explicitly includes the remote query. Diagnostic `doctor` also
checks yt-dlp's optional JavaScript-runtime support; actual operations verify
that capability when used.

Node >=20.10, yt-dlp and FFmpeg are separate requirements. Compatible CodeShell
builds append their verified managed Node/bin to PATH; an existing PATH tool
keeps precedence. Other Hosts and standalone terminals need Node on PATH.
`--bin-dir /absolute/bin` explicitly appends a dependency directory. Never guess
Host private data directories. Node >=22 is offered to supported yt-dlp versions
as an explicit JavaScript runtime; website access still depends on current
yt-dlp/EJS support and the network.

Open the header’s environment chip for **Install / Update**, including when
local tools are ready or the latest-version lookup failed. Chat can run the same
operation with `update_video_download_dependencies` and poll
`initialization.directSetup` for its result. Direct setup uses official
GitHub releases, verified asset digests and the Host-managed executable directory.
Windows can fall back from curl to PowerShell; Windows/Linux use the official
FFmpeg build and macOS uses Homebrew. **AI Initialize / Repair** is optional and
uses a selected Host model in an isolated task. Neither setup path downloads a
video. Dependency changes are observed by the next cached environment check.

## Standalone CLI

Resolve `app/tools/video-download.mjs` from the project's selected installed
package. `ops` describes current commands and schemas.
All commands except `ops`/`help` require an explicit absolute `--project`.

### Continue a panel task from the terminal

Use the same project directory and execution host as the panel. Expand
**当前项目 → 目录、标识与 CLI** in the header to compare the directory with
the console's `:status` or `jobs --summary` result. If the same path exists
on multiple hosts, check the execution environment and project identifiers
when provided. The save location can differ from the project directory.
If the directory label includes **JSON**, compare the entire quoted string
with the `project` field in `:status`. Line breaks and direction controls appear as
escapes. The panel still uses the original path for operations.

When CodeShell reports that the package has no resident console, the heading
reads **当前项目 → 目录与标识**. You can still verify the project, select a full
task UUID and use the standalone commands below.

Click the `jobs --summary` example or press Tab from the expanded heading to
select it. Selecting the example does not execute it or access the clipboard.
Copy it into the same project's resident Video Download CLI to list shared tasks.
Use `:commands --read-only 摘要` to find both read commands
and `:help jobs` for filters. In the `:help status` example, replace
`<full-uuid>` with the complete task ID from the same project.
If the directory contains a C0 control character such as a newline, the CLI
cannot read task records. The panel offers `:status` to verify that directory.

For duplicate titles, use the six-character suffix beside the source label to
filter the list (for example, `#789abc`). In Task details or an expanded History
row, click the **full UUID** or press Tab to select it for copying into `--job`.
The internal `cli:` prefix belongs only to the panel. The following checks are read-only.

```sh
tool="<package>/app/tools/video-download.mjs"
project="/absolute/path/to/project"
node "$tool" jobs --project "$project" --summary --status failed
node "$tool" jobs --project "$project" --summary --id-suffix 789abc
node "$tool" queue --project "$project"
node "$tool" status --project "$project" --summary --job "<full-uuid>"
```

In the resident console, use `jobs --summary --status failed` or
`jobs --summary --id-suffix "#789abc"`. Both filters can be combined.
Matching happens within the first 1,000 scanned entries before the 100-record
limit. The panel shows full IDs when two tasks share a suffix or its list is
truncated. A CLI filter can find older matches outside the panel's current list.

In Tasks or History, paste a full UUID or `#789abc` to match only task IDs.
You can keep the surrounding single or double quotes from the terminal.
Without the `#`, a six-character suffix also matches text in titles, URLs
and filenames. Verify the full ID and attempt with
`status --summary --job "<full-uuid>"` before acting.

`--summary` keeps the full ID, attempt, status, source, update time and any
cancellation time, archive time or error code. It omits task links, titles,
request keys, file details and task messages. `jobs --summary` still includes
the absolute project directory in `result.project`, even for an empty list.
Remove it before sharing a receipt. The default full records and replies to
actions such as `retry` may contain sensitive URLs. Keep those replies private.

`jobs` returns up to 100 unarchived records. If a known ID is missing, check
the project with `:status` in the resident console, then run
`status --summary --job "<full-uuid>"`. A result with `archivedAt` is archived
and hidden from the list even though it still reports its last download status.
Use `:commands 归档` or `:help status` to find this lookup.

For an unarchived task, copy a full ID from `result.jobs[].id` or the
`result.id` field of `status` into **任务**. If the task has already finished,
**在下载记录中查找** carries the same ID into History.
If `result.truncated` is true or `result.warnings` lists unreadable IDs, an
empty result can be incomplete. Check the affected ID with `status` before
resubmitting. If directory access fails, the entire list request fails.
After repairing access or a damaged record, repeat the same read in the
running console. An empty list creates no project state. Account-backed Host
tasks use the panel's separate authorized queue.

| Observed state | How to continue |
| --- | --- |
| `pending` | Use **开始下载** or `start` with the current `--expected-attempt`. |
| `queued` | Check `queue`. If paused, **恢复队列** or `resume` resumes the whole project. |
| `running` with `cancelRequestedAt` | Wait for the worker to exit and check `status` again. |
| `cancelled` or `failed` | Review the result in History. An explicit retry keeps the ID and advances the attempt. |
| `interrupted` | Verify the original process has exited before retrying. See [Queue admission and recovery](#queue-admission-and-recovery-0243). |
| `completed` | Check the files in History or run `check` against that ID. |

A terminal status of `cancelled`, `failed` or `interrupted` can produce exit
code 1 with a valid JSON result. Inspect `result.status` and `result.attempt`.
Returning to the panel refreshes the latest record without creating another
attempt. Select **查看下载记录** to open the matching History row.

### Command examples

```sh
node "<package>/app/tools/video-download.mjs" ops
node "<package>/app/tools/video-download.mjs" doctor --project "/path/to/project"
node "<package>/app/tools/video-download.mjs" inspect --project "/path/to/project" --input-file inspect.json
node "<package>/app/tools/video-download.mjs" search --project "/path/to/project" --input-file search.json
node "<package>/app/tools/video-download.mjs" download --project "/path/to/project" --input-file download.json --background --request-key "stable-operation-id" --source cli
node "<package>/app/tools/video-download.mjs" jobs --project "/path/to/project"
node "<package>/app/tools/video-download.mjs" status --project "/path/to/project" --job "<task-id>"
node "<package>/app/tools/video-download.mjs" start --project "/path/to/project" --job "<task-id>" --expected-attempt 1 --background
node "<package>/app/tools/video-download.mjs" cancel --project "/path/to/project" --job "<task-id>"
node "<package>/app/tools/video-download.mjs" retry --project "/path/to/project" --job "<task-id>" --expected-attempt 1 --background
node "<package>/app/tools/video-download.mjs" check --project "/path/to/project" --job "<task-id>"
node "<package>/app/tools/video-download.mjs" archive --project "/path/to/project" --job "<task-id>"
node "<package>/app/tools/video-download.mjs" queue --project "/path/to/project"
```

Example download request

```json
{
  "url": "https://example.com/video",
  "configuration": {
    "format": "1080",
    "subtitles": true,
    "subtitleMode": "both",
    "subtitleLanguages": "zh.*,en.*"
  }
}
```

`inspect` takes `{url, playlist?}`; `search` takes
`{query, platform:"both"|"youtube"|"bilibili", limit?}`. Downloads default to the
project's `downloads/`. A terminal's explicit `outputDirectory` may select another
absolute directory; the panel service only admits outputs within its authorized
project. Optional `title` is display text; `copySuffix` retains a distinct output
name for an explicitly requested copy.

`queue --input-file queue.json` applies
`{"expectedRevision":0,"paused":false,"maxConcurrent":2}`. Read the current revision
first. `start --job <id> --expected-attempt <n> --background` starts a pending task.
A retry retains its task ID and original request and increments its attempt.
Provide the observed attempt when automating retries so a lost reply cannot
restart a later completed attempt.

When working alongside another terminal or a panel, pass the attempt from
`status` to `cancel`, `check` and `archive` as well. For example,
`cancel --job <id> --expected-attempt 2` affects only attempt 2. If another
client has already retried the job, the command returns `ATTEMPT_CONFLICT`.
Read `status` before deciding what to do next. Without this option these
commands target the current attempt. Panel actions include the displayed attempt.

The same request key atomically returns the original submission. Reusing a key
with different content is rejected. Keep the frozen request and key while its
receipt is uncertain; query before creating a different operation. A start
receipt is not completion. Cancellation is a request until the worker confirms
termination. JSON is written to stdout; foreground progress is separate on stderr.

## Records, ownership and compatibility

`.mimi-download-cli/` stores private, bounded task records, stable work files,
project queue settings and environment snapshots. Existing 0.23 records and their
partial files remain readable. Writes are atomic and coordinated across processes.
Malformed sibling records are reported without deleting them. Archive markers
are shared with the panel, so hidden records do not reappear on reload.

A dead or uncertain worker does not prove its downloader children stopped.
Unconfirmed worker locks and queue slots are retained; recovery requires checking
both before an explicit retry. Never kill a process solely from a stored PID or
blindly remove locks. A download attempt is bounded to six hours. Actual byte or
fragment continuation depends on the media source.

Saved-account downloads, external directories chosen through the panel, and
previous Host queue/history retain their Host adapter. The unified UI presents
them alongside shared public tasks without moving Cookie material or editing
private Host storage. Their original pause/concurrency controls are labeled
**Account downloads and legacy queue**. Existing resource IDs and immutable Host
resources remain intact; ordinary CLI outputs do not fabricate resource IDs.
Legacy drafts and interrupted Host tasks require an explicit start/retry.

Saved Cookie downloads require advertised `tasks.*`, directory bookmarks and
Cookie-task capabilities. Account identity/site/revision are retained by the Host;
changed or denied grants never fall back to anonymous downloads. The standalone
CLI has no authenticated Host-account transport; use the authorized panel flow.
Older Hosts lacking reviewed native entry support retain their explicit legacy
mode. A failed shared-service request on a capable Host never silently switches
that public download to another backend.

Changing the project's execution binding invalidates the current page, preserving
unsaved links for copying and discarding late results. Reopen to load the current
project. Accepted workers keep their original project. No background operation
is restarted by opening, closing or migrating a panel.

Host storage takes precedence, including when a project is empty. When the Host
offers only browser storage, the panel separates queues, download history and
saved searches by environment, project, execution root and directory. Older
Hosts that omit project identity entirely retain their directory-only storage.
An incomplete identity cannot open those records.

Old global history and directory-only records stay in the original browser
profile. A project with a verified identity never imports them automatically.
To move items, verify the original environment and project in the previous
installation, then copy only the links or search terms you want. Review any
private URL parameters before pasting.

## Package architecture and validation

- `app/tools/download-runtime.mjs`: shared media operations, worker lifecycle and service dispatch.
- `app/tools/video-download.mjs`: thin CLI adapter with stable import compatibility.
- `app/tools/service.mjs`: reviewed, bounded stdin entry; project authority comes from its actual cwd.
- `app/tools/cli-store.mjs`: persistent records, idempotent admission, queue slots and atomic locks.
- `app/tools/environment.mjs`: reviewed environment snapshots and version caches.
- `app/download-service.js`, `download-records.js`: browser service client and display model.
- `app/durable-downloads.js`: existing Host/account task adapter.

Run `npm test -- --suite video-download`, `node scripts/validate.mjs`, and
`npm run check`. Tests use private temporary projects, fake tools and explicit
network fixtures. Browser tests load the actual installed app assets through an
authorized Host fixture. These tests do not establish every external website,
real account, deployed Cloud or physical device combination.

### Queue admission and recovery (0.24.3)

Waiting records do not have workers. `pump` reserves FIFO slots atomically, then
launches at most the configured concurrency; each worker must claim its exact
starting token before any download or six-hour execution deadline begins.
`start`, `retry`, `cancel`, resume/configure and confirmed worker completion pump
the queue. The shared queue's **继续队列** button and `pump --project /absolute/path`
are explicit recovery triggers; `jobs`, `status`, `queue`, `ops` and
`doctor --slots --project /absolute/path` remain read-only.

An unclaimed reservation expires after 60 seconds and its old token is rejected.
A running worker's missing PID never frees its slot: the queue reports `stalled`.
Automatic recovery requires a changed Linux kernel boot UUID or macOS kernel
boot time. Unknown boot identity and Windows require manual recovery. `doctor
--slots` reports exact `(id, attempt, token)`, PID and process-group observations;
escaped `setsid` descendants cannot be verified. After independently confirming
all descendants exited, use `recover-slot --project /absolute/path --job UUID
--attempt N --token UUID --confirm`, then explicitly `retry`. Recovery checks the
exact receipt and never signals an unverified process. Legacy running slots have
no boot identity and are retained for manual recovery.

The 0.24.3 repair keeps new `starting` slots readable by 0.24.1 waiters and admits
those already-existing workers through the same FIFO budget without spawning a
replacement. `doctor --slots` reports old worker locks that have no slot; the same
exact `recover-slot` command can release them only after explicit confirmation and
an absent PID. A macOS boot identity uses `kern.bootsessionuuid`, and a changed
boot identity still never reclaims a live or unknown PID. Damaged individual slots
remain preserved and occupy capacity while unrelated free slots can progress.

Project-only callers show external-output queue items as requiring authorization.
After reviewing their output locations, use `pump --project /absolute/project
--allow-outside-project` (or `resume` with the same flag) to authorize continuation
from the CLI. This flag is not accepted by the project-only Panel service. Queue
lock contention asks for a refresh/retry and does not request slot recovery.

### Execution confirmation

If Node execution is declined or its confirmation expires, automatic shared-task
and environment checks pause for this panel instance. Existing task and history
records remain visible; queued downloads are not resumed. Use **手动重试** in
the Tasks page (or the environment refresh button) to request confirmation again.
Reopening the panel starts a new observation attempt. Network and ordinary helper
errors are not treated as a refusal of execution permission.

A spawn request that is still pending after a short grace period shows an inline
notice on the download tab asking the user to complete any Host
confirmation. A refusal is identified only by the structured
`EXECUTION_NOT_CONFIRMED` code: yt-dlp and ffmpeg are then shown as **未获允许运行**
until the next successful check. The environment chip still exposes direct setup.
**允许并重新检测** requests confirmation again. AI search reports the same cause once instead of a
per-platform tool failure. Host `REVOKED` bridge errors keep their code but are
shown in Chinese as a project-trust or Panel-binding problem.
