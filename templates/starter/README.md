# Panel App Starter

这是最小可运行的 CodeShell Panel App 模板，适合直接复制到你的 repo 中维护。

## 创建自己的面板

1. 将整个 `starter` 文件夹复制到新目录，例如 `apps/demo-counter/`。保留隐藏目录 `.codeshell-panel/`。
2. 将 `.codeshell-panel/panel.json` 里的 `id` 改为 `demo-counter`，更新版本和所需权限。
   桌面和终端菜单会按语言选择标题。请同步修改 `title.default`、`title.en` 和 `title["zh-CN"]`，
   或将整个标题字段替换为 `"title": { "default": "Demo Counter" }`，让各处共用同一名称。
3. 只做图形面板时，删除 `app/tools/`、`agent/` 和清单中的 `agent` 字段。
   保留脚本时，在 `agent/skills/project-runtime/SKILL.md` 里将 `starter-panel` 换成同一个 ID，并更新功能说明。
4. 在 `app/` 中修改界面与业务逻辑。界面和单次脚本都需要 `app/counter.mjs`。
   若保留常驻 CLI，在新面板根目录运行 `node app/tools/console.mjs --help`，
   确认返回的 `result.panel` 是新 ID。
5. 在 CodeShell 切到目标项目，在 **扩展 → Panel Apps → 选择源码文件夹** 选择 `apps/demo-counter/`，
   审查并安装。桌面端会绑定当前项目。切换到其他项目时，在该面板的项目列表中启用它。

**只保留单次脚本时**，保留 `app/tools/starter.mjs`，移除 `app/tools/console.mjs` 和
`app/tools/panel-console.mjs`，并删除 Runtime Skill 中的常驻终端说明。
更新安装包后，没有常驻入口的面板不会显示桌面 CLI 开关。宿主报告
`capabilities.packageAssets.hasConsole` 为 `false` 时，模板也会隐藏常驻命令和相关提示。
若还需兼容未提供此字段的旧宿主，请在 `app/app.js` 的 `renderContext` 中将 `hasConsole` 设为 `false`。

在可信项目的本地对话右侧，从 **＋** 菜单打开图形面板。想在每个桌面窗口首次进入该项目的
可信本地对话时恢复面板，可在 **＋ → 启动设置** 中开启对应的 **打开**。已有活动标签会保持选中。
点击 **现在打开** 可立即打开当前筛选结果中已勾选的面板，复用已有标签，不会启动 CLI。

只想提前准备界面时，在 **＋ → 启动设置** 展开面板名称，开启 **启动时后台预载**。
CodeShell 启动后会为可信项目中选中或最近的本地对话提前读取工作区和信任状态，不打开标签或终端。
在该对话点开面板即可复用已准备好的页面。更新安装包后需重新开启预载。

模板通过 `app/panel-startup.json` 声明可预载。只做图形界面也可以保留它。
复制模板时，隐藏阶段只读取本地数据，将写入、登录或启动任务延后到面板首次可见。
不需要预载时删除该文件。旧版宿主会在打开面板时照常读取工作区。

提供常驻入口时，在 **＋ → 面板 CLI** 中选择带 ID 和版本的条目会新开终端标签。
输入 `:status` 核对 `panel` 和 `project`。
切换标签时进程继续运行。要回到当前对话的控制台，点 **＋ → 已有 CLI**。
输入 `:quit` 结束进程后，标签保留输出。核对版本后点 **重新打开** 可启动新进程。

在 **启动设置** 中可单独设置 **运行 CLI**，点面板名称展开详情可复制常驻命令。
**桌面启动时运行 CLI** 默认关闭。开启后，下次启动桌面端并首次
进入该项目的可信本地对话时才运行。没有对话时会等待，不会新建对话。
在项目目录运行 `code-shell panel startup --desktop` 只查看自启动设置。
关闭自启动不会结束已运行的控制台。模板未声明后台服务。

**扩展 → Panel Apps → 终端启动页** 只影响在本机交互终端直接输入 `code-shell` 时打开的页面。
没有对话也能设置。保存时不会运行命令。

这个模板无需构建。制作 ZIP 时，将 `.codeshell-panel/`、`app/` 和 `README.md`
放在压缩包根目录。清单中声明了 Runtime Skill 时，一并放入 `agent/`。

也可以将目录推送到公开 GitHub 仓库，然后使用 **从 GitHub**。如果 Panel App
位于 monorepo 中，同时填写分支/标签和面板子目录。CodeShell 会先临时拉取，
再显示同一套权限及文件审查。

开发过程中继续修改原始文件夹。需要加载新版本时，回到 Panel Apps 管理页，
在应用卡片上点击 **从源码更新**，审查变更后应用。

Schema v2 可以在 `agent.skills` 声明只读的 `agent/skills/<id>/SKILL.md`。
模板已经声明 Runtime Skill。Panel App 包不能包含 Agents、Commands、Hooks、
MCP 或普通 Plugin manifest。完整格式和 Host API 见
[CodeShell Panel App 文档](https://github.com/cjhyy/codeshell/blob/main/docs/panel-apps.md)。

## 试用面板

模板先订阅项目变化，再读取当前工作区。连接失败或响应较慢时可点 **重新连接**。
只读或未绑定时，在 CodeShell 中确认项目和信任状态，再点 **刷新工作区** 重新读取。
此操作仅查询状态，不会授予权限或重置本页计数。
当 `context.visible === false` 或 `document.hidden` 时，面板继续接收工作区变化，不响应按钮和快捷键。
即使面板可见，用户也可能正在宿主中输入。工作区更新后若需移动键盘焦点，先检查 `document.hasFocus()`。
页面从浏览器缓存恢复后会重新订阅并读取，迟到的旧响应不会覆盖新项目。
恢复时若 CodeShell 连接中断，待宿主可用后点 **重新连接**，无需刷新页面。
长路径默认显示末尾，方便核对项目名。点 **展开路径** 可查看和选取全文。
若标题标有 **JSON 转义**，双引号标明路径边界，`\t`、`\u202e` 等表示特殊字符。
展开后可核对完整目录名，复制的内容仍含引号和转义符。若有常驻 CLI，还可与 `:status` 中的
`project` 字符串核对。

直接双击 `app/index.html` 时，浏览器可能拦截模块脚本。如已安装 Python 3，
可在面板源码根目录运行以下命令，再打开 [本机预览](http://127.0.0.1:8000/)。
预览结束后按 Ctrl+C 停止服务。

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory app
```

浏览器预览会标明未连接 CodeShell，仍可试用和重置计数。
每个窗口单独计数，重新连接时保留，刷新页面只重置本页计数，无需存储权限。
同一项目里，CLI 每次都重新读取输入文件，不会写回结果或改动页面计数。
若从其他目录用 `--project` 启动常驻 CLI，`--input-file` 的相对路径从 `context` 显示的项目目录算起。
修正文件后，可在原控制台按 ↑ 找到刚才的计数命令，再按回车重试。

用 Tab 切到计数按钮后，按 ↑ 加一，按 0 重置。快捷键只在这两个按钮获得焦点时有效。
用键盘展开长路径后，可以按方向键滚动查看。按 Tab 回到 **收起路径** 按钮。

## 常驻 CLI

在项目目录的交互终端运行 `code-shell panel console`，输入序号或面板 ID（如 `demo-counter`），
空行回车取消。面板菜单和启动页菜单都支持用 `/关键词` 筛选名称或 ID。例如中文标题为“团队计数器”时，
输入 `/计数` 即可找到它。筛选后按原序号或 ID 选择，输入 `/` 恢复全部。
在可信桌面项目中，点击工作区路径下方的命令或按 Tab 切到它，即可选中整条命令。
用 ⌘C 或 Ctrl+C 复制，粘贴到该目录的终端运行。
也可以先列出面板。请把下文的 `demo-counter` 换成清单里的 ID，未改名的模板用 `starter-panel`。
列表为空时，先确认当前目录，再到 **扩展 → Panel Apps** 检查项目绑定。

```sh
code-shell panel list
code-shell panel console demo-counter
```

进入后输入 `:help` 查看控制台用法，输入 `:status` 核对面板和项目，输入 `context` 试运行。
`:commands` 列出命令，`:help counter` 查看计数参数，`ops` 查看全部参数。按 Tab 补全。每行一条命令，含空格的参数用单引号、双引号或 JSON 数组传入。

可以按面板上的中文查找只读命令。`:commands --read-only 当前工作区` 会列出 `context`，
`:commands --read-only 计数` 会列出 `counter`。查询只显示命令名。

如果 `:help` 列出 `:switch`，单独输入 `:switch` 即可关闭当前控制台，返回同一项目的菜单。
临时选择或切换面板不会修改终端启动页。直接用 Node 启动、通过管道调用或使用旧版控制台时，
请用 `:quit` 退出，再指定面板 ID 或对应的 Node 入口。

要切换项目，输入 `:quit` 退出，在终端运行
`code-shell panel console demo-counter --project "/path/to/另一个项目"`。更新安装包后也要重新启动。

想在当前目录直接输入 `code-shell` 就进入面板，可在交互终端运行 `code-shell panel startup --choose`，
输入序号或面板 ID 保存，输入 `0` 恢复普通聊天，空行回车保留原设置。
也可用 `code-shell panel startup demo-counter` 直接指定。
想每次启动时再选，可运行 `code-shell panel startup --menu`。之后直接输入 `code-shell` 时，
可在菜单中选择面板，也可按回车进入聊天。
用 `code-shell panel startup` 查看当前目录的终端启动页，`code-shell repl` 临时进入聊天。
`code-shell panel startup --off` 只把终端启动页恢复为普通聊天。
更新安装包或替换项目目录后，请重新核对版本和路径，再开启桌面 CLI 自启动或重新指定固定启动页。

旧版 CLI 若不支持 `panel` 命令，可在项目目录直接用 Node.js 打开常驻控制台。
将下文的 `<package>` 换成当前项目所选安装包的绝对路径。

```sh
node -- "<package>/app/tools/console.mjs" --project .
```

## 单次 CLI

将 `<package>` 替换为当前项目所选安装包的绝对路径。单次脚本可以独立运行。
不带参数的 `context` 显示相对路径的起点。`context --project` 只查询指定目录，
不会切换下一条命令的工作目录。读取其他目录的文件时，给 `--input-file` 传绝对路径。

在项目目录准备 UTF-8 文件 `counter data.json`，大小不超过 16 KiB。
写入 `{"value":5,"amount":4}`，与 `ops` 返回的 `result.inputExamples.counter` 一致。
从该目录依次运行以下命令，最后一条应返回 `{"ok":true,"result":{"value":9}}`。

```sh
node -- "<package>/app/tools/starter.mjs" --help
node -- "<package>/app/tools/starter.mjs" ops
node -- "<package>/app/tools/starter.mjs" context
node -- "<package>/app/tools/starter.mjs" counter --input-file "counter data.json"
```

在常驻 CLI 里可用 `counter --input-file "counter data.json"` 或
`["counter","--input-file","counter data.json"]` 计算同一请求。
两种 CLI 与按钮复用 `app/counter.mjs`。计数不持久化，也不会同步到已打开的面板。
单次 CLI 输出一行 JSON，失败时返回非零退出码。

更改面板 ID 时可以保留 `starter.mjs` 文件名。若也重命名脚本，请同步更新
`app/tools/console.mjs` 中的导入、Runtime Skill 中的入口和 README 单次命令中的文件名。
始终从项目所选包内解析脚本，不要从其他版本或源码目录补找缺失文件。

若以后让界面和 CLI 共同编辑项目文件，双方应使用相同的文件格式，将版本检查与写入合并为一次原子操作。
发现冲突时保留本地草稿，提示用户重新加载或合并。写入结果不确定时先读取现状，避免重复提交。
