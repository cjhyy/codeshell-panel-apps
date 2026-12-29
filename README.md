# CodeShell Panel Apps

Desktop Panel Apps for [CodeShell](https://github.com/cjhyy/codeshell). A
schema-v2 app may package its sandboxed UI, declared Agent tools, and read-only
Skills behind one reviewed installation. General Agents, Commands, Hooks, MCP
servers, and arbitrary plugin backends remain outside Panel Apps. A Panel may
include its own bounded Node tools, run through the reviewed Host `process`
permission; their application logic belongs to the Panel package.

## Included apps

| App                | Subdirectory          | Purpose                                                                                                                            |
| ------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Design Studio 0.23.0 | `apps/design-studio`  | Figma JSON exchange, editable repo design, interactive HTML prototypes, project review comments and measured frontend comparison   |
| Job Hunt HQ        | `apps/job-hunt-hq`    | Project/session-bound job discovery, company research, resume, and interview visualization                                         |
| Quant Lab          | `apps/quant-lab`      | Local-first investment desk with portfolio rules, linked plain-text notes, Today, reminders, opt-in news/SEC filings, and research |
| Video Download     | `apps/video-download` | Local yt-dlp downloads plus isolated setup and error-analysis Tasks                                                                |
| Video Studio 0.11.0 (unpublished candidate) | `panels/video-studio` | Media organization, local video editing, source rough cuts, captions, AI workflows, and panel-owned media and voice tools          |
| Starter            | `templates/starter`   | Minimal template for creating another Panel App                                                                                    |

## Use from chat or a terminal

Every maintained app and the Starter template includes a package-local Node CLI
and a declared Runtime Skill. These commands work without an open webview. Resolve
the package selected by the current project, then discover its supported operations:

```sh
node "<selected-package>/app/tools/<entry>" ops
```

| Package | CLI entry | Headless workflow |
| --- | --- | --- |
| Design Studio | `design-studio.mjs` | Read, validate, create and save design documents; export SVG/frontend; compare designs |
| Job Hunt HQ | `job-hunt.mjs` | Read job-search context and save candidate facts, resume drafts and factual QA |
| Quant Lab | `quant-lab.mjs` | Analyze local datasets, backtest, sweep parameters, walk forward, evaluate watch rules and inspect holdings/notes |
| Video Download | `video-download.mjs` | Search, inspect, download and manage independent media tasks |
| Video Studio | `video-studio.mjs` | Create, inspect, validate and edit a local editor document; exchange JSON and plan exports |
| Starter | `starter.mjs` | Read local project context and evaluate the shared counter example |

The Runtime Skill locates the exact installed entry and explains its inputs,
project files and prerequisites. CLI stdout contains structured JSON; a nonzero
exit code indicates failure. Keep package files read-only. Video Studio's CLI
document is separate from Host-managed editor sessions; export planning does not
render a movie. Media processing, live connections and other operations still
require the prerequisites documented by each package. See each app's README for
its supported commands and data-sharing boundary.

### 启动时后台预载

想点开就看到本地数据，可在「＋ → 启动设置」展开设计、求职、视频下载、视频工作台或 Starter，启用「启动时后台预载」。无需开启终端或自动打开标签。投资行情仍由独立服务持续刷新。详见[按面板选择预载内容和启动方式](docs/panel-startup.md)。

### 常驻 CLI 和启动偏好

在支持面板控制台的 CodeShell 中，先在「扩展 → Panel Apps」将面板绑定到项目。
已有本地对话时，按 ⌘K 或 Ctrl+K 可以按名称或 ID 打开面板。点击「＋ → 启动设置」配置自动打开和终端启动页。
快捷键菜单也能搜索「面板启动设置」或 `Panel startup`。总览里「打开」控制图形面板，「运行 CLI」控制常驻终端。
没有常驻入口的面板不显示 CLI 开关。开启「打开」后，点「现在打开」即可使用已选面板。
每项默认关闭。下次启动桌面端后，首次进入该项目的可信本地对话时生效。
关闭开关会保留当前进程，输入 `:quit` 可立即退出。
在项目目录运行 `code-shell panel startup --desktop`，可核对哪些面板已设为随桌面启动。

打开「＋ → 面板 CLI」，按 `/` 筛选名称或面板 ID。搜索框内回车移动到首项，再按回车确认。
从「启动设置」点面板名称，再点「查看 CLI 菜单」，可以直接筛选该面板。
选择上方已有标签可接着输入。选择下方带版本的条目会在当前项目新开一个独立终端，请先核对目录和版本。
已有终端也可以从「＋ → 已有 CLI」或按 ⌘K 或 Ctrl+K，搜索 `CLI` 加面板 ID 找回。
进程退出后可以在原标签点「重新打开」。

在项目目录运行 `code-shell panel console`，按序号或 ID 选择一个面板，连续操作当前项目。
在该命令打开的交互控制台输入 `:switch` 可切换面板，保留原来的启动页设置。
可用 `code-shell panel startup --choose` 从菜单设置当前目录的默认启动页，`code-shell panel startup --off` 关闭。
想在每次运行 `code-shell` 时再选，使用 `code-shell panel startup --menu`，届时直接按回车可进入普通聊天。
也可以点击「复制常驻 CLI 命令」，或直接指定已安装并经确认的包目录。

```sh
node -- "<selected-package>/app/tools/console.mjs" --project "<current-project>"
```

输入 `:commands` 速览命令，`:help` 查看用法，`ops` 查看完整参数，`:status` 核对项目，`:quit` 退出。
用 `:commands --read-only` 查看面板标为只读的操作。该筛选只影响列表，仍请核对实际执行的命令。
在 Starter 中输入 `:help counter` 可单独查看计数命令的参数。
交互终端支持 Tab 补全和上下键查找本次输入。
普通参数按空白分隔，文件名含空格时用引号包住，例如 `counter --input-file "counter data.json"`。
也可以用 JSON 字符串数组，例如
`["counter","--input-file","counter data.json"]`（Starter）。每行只执行一次，返回一行 JSON。
终端不会展开变量或管道。切换项目或更新安装包后请退出再打开。

「启动时自动打开面板」默认关闭，按项目和面板分别保存。打开后，首次进入该项目的本地会话时会恢复面板。
有后台服务的面板还可选关闭、按需或随 CodeShell 启动。后台服务与面板终端分别管理。
详见[启动和常驻运行说明](docs/panel-startup.md)。

## Install from GitHub

In CodeShell, open **Extensions → Panel Apps → From GitHub**, then enter:

- Repository: `https://github.com/cjhyy/codeshell-panel-apps`
- Branch or tag: `main`
- App subdirectory: `apps/design-studio`, `apps/job-hunt-hq`, `apps/quant-lab`, `apps/video-download`, or `panels/video-studio`

You can also paste a complete tree URL and leave the other two fields empty:

- `https://github.com/cjhyy/codeshell-panel-apps/tree/main/apps/design-studio`
- `https://github.com/cjhyy/codeshell-panel-apps/tree/main/apps/job-hunt-hq`
- `https://github.com/cjhyy/codeshell-panel-apps/tree/main/apps/quant-lab`
- `https://github.com/cjhyy/codeshell-panel-apps/tree/main/apps/video-download`
- `https://github.com/cjhyy/codeshell-panel-apps/tree/main/panels/video-studio`

CodeShell clones the source into a temporary directory, validates the package,
shows its Host permissions, and installs an immutable snapshot. After new
commits are pushed, use **Update from source** on the installed app card to
review and apply the new version.

## Shared panel controls

Dropdowns across all five apps use `shared/panel-select.css` and
`shared/panel-select.js`. Each installable package includes its own copy, so it
works when installed by itself. Edit the shared files, run
`npm run sync:panel-select`, then build Video Studio. The default `npm run check`
verifies the copies and exercises pointer, keyboard, dynamic options, and dialog
menus. App themes set `--panel-select-*` variables; the native `<select>` stays
in place for forms and existing change handlers.

Video Studio 0.11.0 (unpublished candidate) is maintained in `apps/video-studio/` and installed from the
prebuilt `panels/video-studio/` package. It owns media processing, subtitles,
Whisper transcription, HyperFrames rendering, and all voice adapters and model
setup. CodeShell 0.9.11+ / Panel API 14 supplies generic durable tasks, resource
custody, and reviewed entry handles; submitted native tasks continue after the
panel closes. Version 0.5.12 keeps voice-guide navigation on the authorized entry
URL, fixing microphone requests rejected after clicking a guide step. It also
prevents optional meters or device-list refreshes from blocking raw recording.
Saved reference recordings have an original-audio player and a direct library
entry, available before model installation. Video and audio timeline clips now
have a right-click removal menu with undo. This release changes only the Panel,
with no new Host permissions.

Version 0.6.9 adds the same themed dropdown control to all Panel Apps while
preserving native form values and change events. Video Studio 0.6.5 shows persistent
playback/export preparation stages, explains stale panel sessions after an update,
and defers optional waveforms until playback
preparation completes. Slow resource staging on older Hosts additionally needs
the Host authorization performance fix.

Version 0.6.7 keeps the multitrack preview and timeline mounted across the desktop
feature tabs, lets the left panel switch between assets and the active tool, and
adds draggable dividers with saved local sizes. Version 0.6.6 prepares a smaller,
faster preview proxy for 4K footage while retaining the full-quality export path.

Version 0.6.4 also keeps the timeline fitted to the available width when resizing
or expanding a docked panel, preserving selection and scroll position.

Version 0.6.3 refines the original Material workspace with compact icon toolbars,
clear track controls, restrained clip styling, and more preview space. Export
history now lives beside the Export button; empty and historical jobs no longer
cover the timeline. Closing the history leaves background exports running, and
lost status connections expose a refresh action. Existing projects and Host
permissions are unchanged.

Version 0.5.11 returns to the composition preview after adding media
through the card, menu, drag-and-drop, or single/multi-source rough cuts. It selects
and reveals the first new segment at its start, making the timeline visible again
after source preview. Timeline selection keeps the composition active. Covers repeat
across the entire clip width without allocating image nodes per second or decoding
additional source frames. No Host update or
media reimport is required.

Version 0.5.10 gives AI rough cuts an independent, collapsed area
with an explicit current-source or selected-sources scope. Ordinary entry targets
only the current source; multi-source entry preserves the selected queue. Scope
changes never start analysis or replace pending work, and cancellation confirms
the old task has stopped before another analysis can start. Manual controls remain
first, and batch tools stay secondary.

Version 0.5.9 fixes AI rough-cut requests rejected for exceeding the
Host's supported turn limit, which could leave a queue at 0/4 without starting.
Requests now use at most 20 turns, with up to three sources per batch to leave room
for actual frame sampling, candidate checks, and result submission. The full queue
still runs in sequence: four sources are processed as 3 + 1. After updating the
Panel, reopen the original project and use **继续未完成的素材** (continue unfinished
sources) under **粗剪 → AI 辅助粗剪**. Completed candidates are retained;
there is no need to reimport sources or upgrade the Host. Video covers also wait
for a decoded frame before capture, preventing intermittent empty thumbnails
when restoring cached sources.

Version 0.5.8 puts manual rough cuts for the current source first:
source selection, playback and seeking, I/O marks, saved ranges, and insertion into
the timeline. Batch tools sit below these controls and start collapsed; AI-assisted
rough cuts require a separate expansion inside them. The explicit multi-selection
batch entry expands only the batch tools and never opens or starts AI automatically.
Collapsed summaries show existing analysis status or candidate counts, ready to
review when expanded. Single-source editing and LosslessCut CSV remain available.
This release only updates the Panel; Host requirements and permissions are unchanged.

Version 0.5.7 adds single and batch removal of demo and imported
assets, with confirmation for used assets and one-step undo. Related clips are
removed together, and captions and audio follow the adjusted timeline. Original
files and other projects remain intact. Large thumbnails, small thumbnails, and
list views share persistent display, type-filter, and name/duration-sort preferences;
context and More menus support keyboard and small-screen use. Real thumbnails
recover after reopening for copied, referenced, and browser-imported media,
including when old thumbnail URLs fail. Connected folders do not immediately
reimport unchanged files removed from the project; changed files may be imported
as new assets. These changes only require a Panel update; original-file references
still require **CodeShell 0.9.14**.

Version 0.5.6 adds source-card previews, manual multi-source rough-cut
queues, uniform head/tail trimming or fixed-duration selections, and AI-assisted
rough-cut candidates based on actual frame samples or transcripts. AI batches
support review, cancellation, continuation, and saved progress across restarts.
With **CodeShell 0.9.14**, desktop imports default to persistent read-only references
to original files without copying entire sources; explicit copy imports remain
available. Processing jobs may still create necessary temporary inputs. Moved
originals can be reconnected, and changed source contents are not silently swapped
into existing edits. The Host update supplies generic authorized file references;
editing and AI workflow logic remain in the Panel. Native tools require Node.js 20+ and their declared local
dependencies; voice initialization downloads the selected models. See the
[Video Studio guide](apps/video-studio/README.md) for requirements, reference
recordings, real previews, and export. GitHub installation itself does not
compile the source or install models.

Design Studio 0.23.0 adds an infinite workspace with independently positioned artboards,
content-bound exports, searchable recent files and automatic primary-file saving.
Figma JSON import → editable design → reviewed original-node updates
or new-page copies through its bundled development plugin. Source mappings and local image
bytes survive saves, reopen, undo/redo and recovery; complex layers retain their original data
with visible preview fallbacks. Explicit page links, back/URL actions and responsive page routes
produce a multipage offline HTML prototype. Page/layer review threads support replies,
resolve/reopen and guarded Agent handoff. Complete v2 backups carry comments, source bindings,
prototype data and resources together. Sixteen declared Agent tools share this workflow with
the visual editor. Actual Figma plugin end-to-end acceptance remains in progress; this is a
source-aware JSON workflow rather than a binary `.fig` codec. See the
[Design Studio guide](apps/design-studio/README.md).

It keeps the complete PRD → responsive design → editable frontend → measured
comparison loop in one v3 layout model: Wrap/Wrap Reverse, Grid, independent axis gaps,
dual-axis Hug/Fill/Fixed sizing, Min/Max, reverse flow, Baseline, per-item alignment/auto margin,
and absolute children with Constraints inside Auto Layout. Guarded HTML import maps supported
Flex/Grid semantics, form values, wrapping, ellipsis, and browser baselines. Generated HTML keeps stable layer IDs and maps
Auto Layout back to Flex/Grid so it can be refined as ordinary frontend code. Logical designs have no whole-document byte
limit: larger sources become a small page index plus verified, content-addressed page objects;
the runtime loads and caches only the active page and its component dependencies, then reuses
unchanged pages on save. Images and fonts live in a deduplicated content-addressed resource
library, while undo and crash recovery store operations instead of repeated whole-document
snapshots. Host request budgets remain bounded without becoming product file limits. Local,
html2figma-derived, and opt-in real-page
fidelity probes verify measured and reflowed output.

## Repository layout

```text
apps/
  design-studio/
    .codeshell-panel/panel.json
    app/
    agent/skills/
  job-hunt-hq/
    .codeshell-panel/panel.json
    app/
    agent/skills/
  quant-lab/
    .codeshell-panel/panel.json
    app/
  video-download/
    .codeshell-panel/panel.json
    app/
  video-studio/              # Source project: edit here
    .codeshell-panel/panel.json
    panel.build.json
    src/
    public/
    native/
    agent/skills/
panels/
  video-studio/              # Generated package: install this directory
    .codeshell-panel/panel.json
    app/
    agent/skills/
templates/
  starter/
scripts/
  validate.mjs
  build-panels.mjs
  check.mjs
```

Every Panel App is self-contained. Its manifest lives at
`.codeshell-panel/panel.json`; browser assets live under `app/`. Optional
schema-v2 Skills live at manifest-declared `agent/skills/<id>/SKILL.md` paths,
while tool handlers register through the sandboxed panel bridge.

## Develop

Existing apps and `templates/starter` keep browser-native HTML, CSS, and JavaScript
directly in `app/` and install from their existing directories. They need no
bundling step. Their existing validation command remains available:

```sh
node scripts/validate.mjs
```

Video Studio is the source-built app in this release. Its `panel.build.json`
declares `src/main.ts`; the build bundles browser ESM, copies `public/` into
`panels/video-studio/app/`, and includes the declared Skills. Entries under
`native/` are bundled separately as Node tools. Source files and generated
`panels/video-studio/` files are committed together; edit the source, then rebuild.
Do not install `apps/video-studio/` or migrate the Starter template as part of this
release. CodeShell installs the prebuilt package without running npm or a compiler.

Use Node.js 20+ for development:

```sh
npm ci
npm run typecheck
npm run build -- --app video-studio
npm run build:check -- --app video-studio
npm run test:build
npm run validate
npm test -- --suite video-studio
npm run check
```

`build:check` rebuilds twice in temporary directories and checks determinism and
committed output without replacing it. `check` runs type checks, build checks,
and the complete offline test catalog; `npm test` runs that catalog alone.
The Video Studio suite includes native-tool and project/Host contract tests;
it does not require downloading voice models or generating paid audio.

For browser and media verification, install Chromium once and run the separate
suites. Install FFmpeg (including `ffprobe`) on PATH as well: the rough-cut UI
suite generates real source videos, and media tests inspect actual exports.
These suites are not included in the default offline gate:

```sh
npx playwright install chromium
npm run test:ui:video-studio
npm run test:media:video-studio
```

`npm run dev -- --app video-studio` rebuilds on source changes; refresh the preview
after a successful build. `npm run preview -- --app video-studio` serves the built
package at `http://127.0.0.1:4173/`. Browser previews have no CodeShell Host bridge;
test local process, recording, and persistent media features in the installed
desktop panel. See [CONTRIBUTING.md](CONTRIBUTING.md) for `nativeEntries` and package
boundaries.

Design Studio also has a same-browser HTML fidelity gate. Install development dependencies once,
then generate source, converted, side-by-side, amplified difference, and JSON metric artifacts:

```sh
npm install
npx playwright install chromium
npm run test:fidelity -- --output artifacts/design-studio-html-fidelity
npm run test:fidelity:cases -- --output artifacts/design-studio-html2figma-cases
npm run test:fidelity:delivery -- --output artifacts/design-studio-delivery-fidelity
```

The gate checks both the exact browser-measured conversion and a second render after resolving all
imported Auto Layout containers. The measured render requires windowed SSIM ≥ 0.99, while the
reflowed semantic render requires ≥ 0.86; both enforce changed-pixel limits and zero blocking audit
issues.
The fixture must retain at least 20 semantic Auto Layout containers plus verified Grid, Wrap, and
an absolute child inside Auto Layout.
The second command runs 20 offline use cases adapted from html2figma's 64-template catalog,
including Hug/Fill/Fixed, Min/Max, reverse flow, Wrap, Grid spans, Constraints, Baseline, forms,
tables, inline text, SVG, shadows, and responsive widgets. It compares both initial and 760→520 px
reflow screenshots and requires zero blocking audit issues.
The third command reverses the direction: it generates HTML from a realistic design, renders and
recaptures it, then gates pixel similarity, stable-ID coverage, and maximum geometry drift.

For an opt-in network check against curated public pages, run:

```sh
npm run test:fidelity:real -- --output artifacts/design-studio-real-html-fidelity
```

This probe currently covers Bootstrap Blog, Hacker News, and the W3C fixed-menu example. It records
the live page, measured/reflowed Design renders, pixel differences, editable design sources, audit
summaries, and per-page metrics. It is intentionally excluded from CI so external availability and
changing page content cannot make repository validation flaky.

For local iteration, clone this repository and use **Choose source folder** with
the existing app directory, or `panels/video-studio/` for Video Studio.
For remote iteration, push a commit and use **Update from source**.

See [CONTRIBUTING.md](CONTRIBUTING.md) before adding another app.

## Disclaimer

Quant Lab is a research tool, not investment advice. Backtests are simplified
models and do not guarantee real-world execution or returns.

## License

MIT
