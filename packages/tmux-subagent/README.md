# pi-kit-tmux-subagent

pi 插件：`spawn_sub` 工具。把多步、耗时久或上下文很重的任务委派给一个隔离运行的 pi 子 agent（跑在专用 socket 的 tmux 会话里），主会话零 token 等待完成信号，然后读取交付物 `/tmp/pi-sub-<name>/result.md`。

## 工作原理

### 心智模型

一个子 agent 就是在 tmux 里另开的一个 pi 进程。它收到一份任务简报（brief.md），把最终结论写到
result.md，结束时发一个信号通知主会话。除此之外的细节（watchdog、钩子、退出码、socket）都是实现手段。

`spawn_sub` 工具把多步或上下文很重的任务委派给一个隔离的 pi 子 agent。

### 运行时文件

运行时靠文件传递真相（LLM 只声明意图，shell 命令负责确定性的动作）：

```
/tmp/pi-sub-<name>/
  ├── brief.md    主会话启动前生成：任务目标 + 从主会话蒸馏出的背景 + 工具使用策略
  │               + 交付物要求 + 行为边界
  ├── result.md   子 agent 写的交付物。等待方以 exit 文件判断这次委派成败
  ├── exit        子 agent 的退出码：0 = 正常收尾且有交付物；96 = 用户正常退出；98 = 收尾时没有交付物；其他非 0 = 失败；
  │               文件不存在 = 进程被强杀或崩溃（watchdog 路径由 ON_STOP 写入结果，非 watchdog 路径由 settle/quit 写入）
  ├── log         子 agent 的 stderr 日志（watchdog 路径也会写入，用于排查扩展加载错误）
  └── signals.log 子 agent 的飞行记录仪（诊断用）：运行中收到的外部信号、崩溃与退出码，
                  同步逐行落盘。排查「exit=0 却没有 result.md」的假成功时先读它：
                  有 signal 行 = 被外部信号杀（pi 收到 SIGTERM/SIGHUP 会优雅退出，
                  exit 码恰好是 0）；只有 process exit 行 = 事件循环自己耗尽了。
```

### 启动与收尾流程

全部使用交互式 `pi`。watchdog 只负责任务完成时的显式收尾；没有 watchdog 时，子 agent 在一个非 aborted 的 `agent_settled` 事件上收尾。
1. 用 tmux 新开一个后台 session 运行子 agent：

   ```bash
   # watchdog 开启：交互式 pi，完成时由 watchdog_decide 触发 ON_STOP
   TMUX= tmux -L pi-sub new-session -d \
     'pi --pi-kit-pane --pi-kit-watchdog --pi-kit-exit … --pi-kit-done … --pi-kit-debug … --pi-kit-artifact … --pi-kit-chunk-chars … --pi-kit-watchdog-config "timeout=5 max=50 mode=keep" --pi-kit-watchdog-pidfile … --pi-kit-watchdog-on-stop <引号包住的 shell 链> "Read the brief at …" 2> log ; pi_status=$?; if [ ! -e exit ]; then echo "$pi_status" > exit; fi'

   # watchdog 未开启：交互式 pi，agent_settled 负责判断交付物并结束 pane
   TMUX= tmux -L pi-sub new-session -d \
     'pi --pi-kit-pane --pi-kit-exit … --pi-kit-done … --pi-kit-debug … --pi-kit-artifact … --pi-kit-chunk-chars … "Read the brief at …"; pi_status=$?; if [ ! -e exit ]; then echo "$pi_status" > exit; fi'
   ```

   - **为什么面板契约走 CLI 参数而不是环境变量**：`tmux -e` 写的是 session 环境，面板里起的**每一个子进程**都会继承。一个被面板用 bash 拉起来的嵌套 pi 会因此认为「我就是面板」，把 97 写进**父运行**的 exit 文件并释放父方的 wait-for（真实事故：父会话提前读到失败码，而面板还在干）；同时继承的 `--pi-kit-artifact` 围栏会把父交付物当成自己的写入目标。argv 属于单个进程，不会传下去，所以这类错误从根上消失。坑：**主会话与面板必须跑同一个版本的包**——旧版不认这些 flag，pi 会直接报 `Unknown options: --pi-kit-pane…` 并 exit 1（环境变量时代没这个耦合）。
   - **现在没有任何 `tmux -e`**：面板需要的东西全在它自己的命令行里（包括 pi-watchdog 的
     `--pi-kit-watchdog-config` / `--pi-kit-watchdog-pidfile` / `--pi-kit-watchdog-on-stop`，由 pi-watchdog 自己注册并读取；
     人工用时 `PI_WATCHDOG` 系列环境变量仍然生效，但 flag 优先）。也因此：**主会话、面板里的
     tmux-subagent 与 pi-watchdog 三者必须同时升级**，任何一个不认识新 flag 都会让面板直接
     `Unknown options` 退出（旧版行为）。坑：ON_STOP 链里有 `;` `>` `$`，必须 shQuote 后作为单个
     argv 元素传入，否则 pane shell 会把它拆成多条命令，面板立刻死掉。

   - **watchdog 路径**：子 agent 用交互式 pi 启动（任务做完不会自己退出进程），额外注入
     ON_STOP 钩子：子 agent 调用 `watchdog_decide` 收尾时，由扩展本地依次：把退出码 0
     写进 exit 文件（pi 此刻仍在运行，先写 0 让等待方在信号时刻读到「正常完成」，不会把
     exit 缺失误判为崩溃）→ 用 wait-for 发完成信号 → 关闭 tmux 会话（pi 收到 SIGHUP
     走优雅退出，pane shell 一并死掉，抢不到机会用真实退出码覆盖预写的 0）。这样不需要
     子 agent 再跑一轮 bash 命令（之前试过，遇到 API 429 故障时等待方会永久挂起，踩过坑）。
   - **没有 watchdog 的路径**：仍然使用交互式 `pi`。一个非 `aborted` 的 `agent_settled` 是最终边界：`result.md` 非空写 exit `0`，没有交付物写 exit `98`，然后通知等待方并关闭该 pane。Esc 只中断当前回合，不结束子 agent。正常退出（Ctrl+D 遵循 Pi 默认的空编辑器规则，或 `/quit`）写 exit `96`；`/new`、`/resume`、`/fork` 和 reload 不写 `96`。

2. 两条路都再注册一个 pane-died 钩子兜底：子 agent 进程异常退出（崩溃/被杀）时也发完成
   信号。等待方发现 exit 文件缺失，就能识别出这是异常终止。

3. 主会话用 `tmux wait-for` 阻塞等待完成信号（零 token 消耗），完成后 read result.md。

4. 主会话自己退出（`quit`，含 SIGTERM / 关终端发来的 SIGHUP）或被替换（`/new`、`/resume`、
   `/fork`）时，把**本会话启动的所有子 agent pane 一起关掉**（`src/session/reap.ts`，按
   `@pi-sub-parent-session` 过滤）。不这么做的后果：子 agent 的收尾只靠它自己跑到
   `watchdog_decide`，主会话先死就没人管——那个 pane 会一直活着继续跑命令，而它的 owner
   会话已经不存在，`/attach`（只列当前会话）永远看不到它。扩展重载（`reload`）**不关**：
   那时主进程还活着，用户可能正开着 `/attach` 看。

   **仍未覆盖**：主会话进程被 `SIGKILL`、或崩溃（`uncaughtException`）时，pi 内核不走优雅
   退出、不发 `session_shutdown`，这一层就收不到通知，pane 仍会变成孤儿。

### 注意事项

- **查看子 agent 的执行过程**：两条路径下任务完成后会话都会自动关闭（watchdog 路径由 watchdog_decide 触发，-p 路径随进程退出）。运行期间可以**实时围观**：主会话里输入 `/attach` 会弹出当前对话启动的子 agent 列表（选一个即开浮层；不会混入其他对话的子 agent），或 `/attach <会话名>`（Tab 补全会话名）直接开——在你的 tmux 上弹一个 display-popup 浮层，attach 到那个子 agent 的 pane：真实画面、实时推进。浮层做了整套视觉区分，不会和主 tmux 混淆：外层是 `rounded` 细边框（深紫色） + 居中标题（会话名用紫色高亮，退出提示弱化为灰色），内层子会话的 status 栏被染成深紫底，会话名与 `<前缀>` d 退出提示用紫色点缀。**退出只用前缀键 `d`（默认 `Ctrl-b d`），或单击浮层里内层子会话 status 栏右下角的 "click here to quit" 提示文字**（注意只有那一小段文字可点，状态栏其他区域保持 tmux 默认行为；前缀可在 tmux.conf 自定义，浮层提示会显示你实际的前缀）——只 detach 这个 attach，子 agent 不受影响。**`Ctrl-c` / `Esc` 不是退出**：它们会被原样送进子 agent（可能打断它），别按。浮层里前缀进内层，滚轮 / 前缀 + `[` 可回看历史。注意这是普通 attach：前缀 + `x`/`&`/`:` 会真的杀掉会话、键盘也会打进 pane（要防误杀可把命令里的 `attach` 换成 `attach -r`，代价是只读模式下不能滚动）。子 agent 结束时浮层自动关闭（需 tmux ≥ 3.3：`-b`/`-S`/`-T` 都是 3.3 起）。想回看已完成的，读 pi 的会话历史 jsonl（`~/.pi/agent/sessions/<按工作目录分目录>/`）。列表预览取每个 pane 的最后一条有效输出，主 pane 底部的 `🛡 bash-guard` 状态栏会被自动剔除，不占用预览。另注意 `/attach` 只列**本对话**（当前 pi 会话 id）启动的子 agent：`/new`、`/fork` 会产生新的对话 id，旧对话启动且仍在运行的子 agent 不会出现在新对话的列表里（`/resume` 回到同一会话，仍会显示）。
- **子 agent 列表（仅交互式 TUI）**：编辑器上方常驻一行 `▸ agents · N running`，每个子 agent 一行：状态点 + 会话名 +（混模式时）模式 + `│` + 最新一条真实输出。**点击标题行或 `ctrl+o`** 在折叠/展开间切换；展开时会话名下方跟几行屏幕尾部内容；**点任意一行子 agent 就是 attach**（等同于 `/attach <会话名>`，弹出和命令行一样的 tmux 浮层；折叠态也点得动）。鼠标只在全屏模式（`tuiMode: fullscreen`）可用，普通模式下终端自己管鼠标，提示里也会去掉“or click”。数据全部来自 tmux 本身（`list-sessions` 定位 + `capture-pane` 抓屏），不碰子 agent 代码、不新增文件；轮询每秒一次（无子 agent 时只是一次 `list-sessions`），会话结束后读 `/tmp/pi-sub-<会话>/exit` 显示 `✓ done` / `✗ <原因>` 并在 8 秒后消失。这个列表是纯显示增强：不参与 LLM 上下文，也不影响 `wait-for` / exit 协议；`/attach` 依然独立可用，鼠标只是快捷方式。
- **简报与回复直接打进 TUI**：三个工具（spawn_sub / advisor / web_research）启动后，子 agent 简报会以可折叠的纯显示条目出现在主会话里（默认一行摘要，点击或 `ctrl+o` 展开 Markdown，再次点击收起）；子 agent 完成后回复同样自动追加一条（内容取 result.md；异常终止时展示 stderr log 尾部）。这些条目只供阅读，不进 LLM 上下文，也不改变主会话模型自己的 `wait-for` + `read result.md` 等待/读取协议。
- **沙盒环境下的嵌套**：如果主会话的 pi 是在沙盒（如 SRT 限制）里启动的，子 agent 继承同样的环境，也会受沙盒限制（例如无法写 `~`、无法访问网络等）。

### 嵌套

子 agent 面板里本扩展只走「子角色」分支（启动命令带 `--pi-kit-pane`）：不注册 spawn_sub / web_research / advisor / verification，只装自检、写入围栏和 `deliverable_append`。委派只属于主会话，嵌套被硬性禁止。

## advisor（可选功能）

`advisor` 是一个「问更强模型要一次判断」的工具：主模型在实质开工前、卡住时、准备宣告完成前调用它，**不带任何参数**——它把主会话的 transcript 原样 fork 给子面板（`pi --fork <主会话 jsonl>`），advisor 模型读到全部工具输入输出后在轮次预算内作答（可顺带用 read/grep 和只读 bash 到磁盘上复核），结论经 `submit_verdict` 工具交回，落盘到 `/tmp/pi-sub-<name>/result.md`（首行 `VERDICT: PROCEED|REDIRECT|STOP`）。REDIRECT / STOP 的判断会作为下一条 user turn 注入（`deliverAs: "steer"`），PROCEED 直接作为本次工具返回值。

**轮次预算**：一轮 = 一条 assistant 消息（同一轮里批量调用的多个工具只算一轮），`piKit.tmuxsubagent.advisorMaxRounds` 控制（默认 4，`0` = 不限）。预算或引导次数（3 次，写死）用完后给**一轮强制提交**（不许再跑工具，立刻 `submit_verdict`）；连这轮也没交 → 预写 exit 98。硬超时 30 分钟（`ADVISOR_TIMEOUT_MS`）后 kill-session，与预算无关。

**收尾通道只有一个**：面板用 `--no-extensions -e <src/launch/verdict-extension.ts>` 启动（bash-guard 另显式挂载，只提供只读围栏），所以 watchdog 等已安装包都不在里面，`watchdog_decide` 不存在，模型无法选别的收尾路径。

** advisor 的工具**：`--tools submit_verdict,read,grep,bash`——能到磁盘上复核 transcript（verdict 落盘仍由扩展 handler 代写），但 bash 被 bash-guard 只读白名单围死（`--pi-kit-bash-guard-mode=advisor`，拒绝即报错，非静默），且没有 `edit`/`write`——advisor 只判断、不动手。旧的 brief/vcc 时代（`b897576`）曾靠 `PI_BASH_GUARD_MODE=advisor` 走 bash-guard；`3f97f74` fork 重构后围栏丢失（2026-12-14 记录为 open），2026-12-15 曾改用更激进的 option D（零内置工具）关闭，2026-12-18 放开为「只读复核 + 轮次预算」。历史见 `docs/ai-context/handovers/tmux-subagent/20261214-advisor-readonly-fence-lost.md`。

**默认不注册**：未配置时主模型看不到这个工具，promptGuidelines 也不注入（零开销）。开启即配置：

- settings.json `piKit.tmuxsubagent`（全局 `~/.pi/agent/settings.json`，可用 `PI_CODING_AGENT_DIR` 重定向目录）：

  ```json
  {
    "piKit": {
      "tmuxsubagent": {
        "advisorModel": "anthropic/claude-opus-4-6:high",
        "advisorEnabled": true,
        "advisorDisabledModels": ["openai/gpt-4o", "google/gemini-2.5-flash-*", "kimi-k2"]
      }
    }
  }
  ```

  配了 `advisorModel` 即视为启用；`advisorEnabled: true` 而不配 `advisorModel` 则**不开**（advisor 的意义在更强的模型，沿用默认模型没有意义），pi 会在会话里提示补配置；`advisorEnabled: false` 显式关闭。

配置只有这一处（piKit），旧 `subagent_advisor.json` 已删除、不再读写。模型/thinking 由配置决定，调用方不能通过参数传 `--model`。

按主模型禁用可在 `advisor.disabledModels` 配置：

- 带 `/` 的项匹配完整的 `provider/id`，不带 `/` 的项只匹配模型 `id`；支持 `*` 通配符，匹配不区分大小写。
- 例如 `"openai/gpt-4o"`、`"google/gemini-2.5-flash-*"`、`"kimi-k2"`。主模型的 thinking 档位不参与匹配。
- 命中后 advisor 工具会被移出当前会话的 active tools，页脚显示 `advisor:off（主模型禁用）`；切换到未命中的主模型后会在下一轮恢复。
- `piKit.tmuxsubagent.advisorModel` 指定 advisor 子 agent 的默认模型，`disabledModels` 对当前主模型的过滤仍然生效。

### 快捷设置（`/advisor` 命令）

面板式配置：**开关 / 模型 / 思考档位**。命令**始终注册**——关掉 advisor 后仍能从这里把它打开。

```
/advisor
```

- **模型 / 思考档位：下次调用 advisor 生效**。advisor 每次调用都新起子进程并现读配置，所以面板改完不必重启；模型列表可在会话限定模型（`--models`/`enabledModels`）非空时取限定集，否则取全部已配 auth 的可用模型；输入即模糊搜索，非空且不等于任何候选时列表顶部给一条「使用自定义」以覆盖本地 catalogue 里没有的模型。思考档位行只列出该模型支持的档位（`reasoning: false` 只给 `off`；`thinkingLevelMap[level] === null` 视为不支持被剔除；`xhigh`/`max` 必须显式映射），模型不在本地 catalogue 时退化为列出全部；切换模型后若原思考档位不被新模型支持，会自动重置为模型默认。
- **开关：下次启动 pi 生效**。工具是否注册在扩展加载时决定，本会话内无法即时增删。页脚状态会显示未生效的改动（如 `advisor:on →off(重启)`）。
- 改动**即时写回**全局 `settings.json` 的 `piKit.tmuxsubagent` 段（读-改-写，段外键原样保留；只读全局文件，项目级 settings.json 的 `piKit` 覆盖一律不支持）。
- 页脚常驻显示当前状态：开关取本会话已生效值，模型取下次调用将使用的值（如 `advisor:on · kimi-k3:max`）。
- 旧环境变量 `PI_ADVISOR_MODEL` 与旧配置文件 `subagent_advisor.json` 均已删除：`piKit.tmuxsubagent` 是唯一配置源。

### 为什么不再需要 vcc 取证

advisor 早期是「自包含 context + 简报」的流程，靠 pi-vcc 把主会话压缩成摘要（`advisor.vccCli`）再让子 agent 取证。
现在改成 `pi --fork`：子面板直接读主会话 jsonl 的原始 transcript（每条工具输入与输出都在），所以压缩摘要与 recall CLI
都已删除，`vccCli` 配置项也不再被任何代码读取。The advisor judges the forked transcript and returns its decision through `submit_verdict`; it may double-check on disk with read/grep and read-only bash, but never modifies anything. The main agent should still collect task-specific evidence before calling advisor.

## web_research（默认开启）

`web_research` 把联网搜索/抓取委派给 tmux 隔离的 web-research 子 agent：原始搜索结果与网页正文全部留在子 agent 上下文里，主会话只读蒸馏后的结论（写入 `/tmp/pi-sub-<name>/result.md`，每条附来源 URL）。它复用 spawn_sub 的全部基础设施，只是给子 agent 换了简报模板、系统提示词，并把工具限制为 `read,bash,edit`（另显式排除 pi 的整文件 write）+ pi-web-access 联网工具（默认 `web_search` / `source_check` / `fetch_content` / `get_search_content`，实际名单运行时从 pi-web-access 的 `web-search.json` 解析 `toolNames` 与 `tools.*.enabled` 得出，与扩展真实注册的工具保持同步）；bash 仅限搜索/检索相关的辅助工作。

子 agent 的联网工具由启动器直接用 pi 的公开 CLI 参数挂载：`webResearchPresetFlags()` 拼 `--extension <pi-web-access 入口>`（路径查找在 `src/core/web-access.ts`：settings.json `piKit.tmuxsubagent.webAccessEntry`，设了就只信它，指向不存在的路径按「未找到」处理，不静默回退；否则 Node 解析 `pi-web-access/package.json`；否则同级 checkout），再加上 `--append-system-prompt` 注入研究纪律。全局安装了 pi-web-access 也没关系：重复挂载同一入口在 pi 侧是幂等的，面板照常工作。若最终找不到，面板没有联网工具，简报要求把失败原因写进交付物并停止。

主会话默认不带任何联网工具，一切搜索/抓取都走 `web_research`（工具 guideline 强导向），防止原始网页内容进入主会话上下文。任务模式的 `spawn_sub` 子 agent 不注入引导变量，保持无网；任务中途要搜的活儿由主会话拆给 `web_research`。

## verification（硬门，默认开启）

`verification` 移植了 Claude Code 的 verification agent：一个对抗式验证子 agent，专职“把刚做完的实现弄坏”——跑 build、测试、linter、边界输入，报告必须以 `VERDICT: PASS / FAIL / PARTIAL` 结尾，每个 PASS 都必须带真实命令输出（只有阅读代码没有命令的 PASS 视为跳过，会被拒绝）。

三档结论的含义写在 brief 里给验证方看：`PASS` = 原任务达成、没发现阻塞问题；`PARTIAL` = 任务达成，但有明确没覆盖到的部分或前提假设，必须在报告里写出来；`FAIL` = 任务没达成，或引入了回归、崩溃、数据丢失。**PARTIAL 不是软 FAIL**——它跟 PASS 一样放行，所以只能用来表示“验过了，但有这些限制”。验证范围之外的东西（改动之前就有的缺陷、假设性环境、没人要求的加固）统一进报告的 `## Observations (non-blocking)` 段，不许改变 VERDICT。

### 硬门：不验证不许收尾

与 advisor 的“建议”不同，verification 是代码层的强制（这正是移植它要解决的问题）：开启后，只要有非平凡改动（默认 ≥ 3 个不同文件被 write/edit 成功落盘，可用配置改）在收尾时没有验证结论，门会在结算时注入一条 user message 要模型先跑 `verification` 工具再报告完成。改动的记账来自工具执行结果（成功落盘时的 path+mtime），不来自模型自己的描述，所以模型口头上说“改完了”骗不过门。路径统一先过 `resolve()`，同一个文件写成相对路径还是绝对路径都算同一个文件。账本存在会话 custom entries 里，`/reload`、resume 之后状态不丢（重放前先清空，不会因为重复的 `session_start` 翻倍）。

**一轮对话 = 一个 burst，3 轮验证**：用户每回一句话开一个新 burst，预算重置。burst 内是 `改 → 验 → 改 → 验 → 改 → 验`，`ROUND_LIMIT`（3，写死在代码里）用完就停：`edit`/`write` 被拒，`verification` 也被拒，模型只能向用户汇报「哪些验过了、哪些没验」。PASS 之后停不停由模型自己决定——想收尾就收尾，想再用一轮修个真问题也行，但不能拿多出来的轮次做无意义的打磨。被拒时用户会收到一次警告（每个 burst 一次），不会出现「门自己停了但没人知道」。

门只拒三种情况，且都是**在工具调用那一刻拒**（`tool_call` 可以 block），不是排队发消息——拒绝在读到的那一刻永远是真的，也不占地、不会积压：

1. 预算用完还想再验一轮 → 拒。
2. 改动集没变（没有新落盘的文件）还想验 → 拒：同一份字节验第二遍，PASS 也证明不了任何东西。
3. 还有没验的文件就 `watchdog_decide("done")` 收尾 → 拒，并列出那些文件。预算用完之后不再拦 done（否则改不了、验不了、也收不了尾，直接死锁），改成给用户一条带「未验证文件」的警告。

旧版是「每改一个文件就排队发一条消息」：一句话的改动会排 5 条，`followUp` 每个回合只投递一条，于是工作结束 20 分钟后还有消息在喊「刚刚改过」，而那时文件早就没动过——两次事故（qmdr、floor-gold）都是这么烧掉几十分钟的。现在每个 burst 只有一条消息，内容是**投递那一刻现算的**，没有未验证文件就不发，所以「刚刚改过」这种会过期的说法在结构上不可能出现。

**触发时机跟 watchdog 协调（完成顺序，不是文件顺序）**：watchdog 在跑时，`agent_settled` 只说明「这一轮结束了」，不说明「任务做完了」（watchdog 会继续催，断流也会 settle）。所以门在 watchdog 活跃时对普通 settle 保持沉默，只认 watchdog 的 done 信号（`watchdog_decide` 收尾，pi-watchdog 发出的 `watchdog:stopped`，常驻模式打盹也发）之后的那个 settle，在那时刻才催验证；没有 watchdog（或已停/额度用完）时退回「settle 即完成」的旧行为兜底。这样断流恢复永远由 watchdog 负责，验证只发生在活真正干完之后。verifier 子 agent 侧同样按完成顺序记账：主会话的轮询等 exit 文件出现（收尾真跑完）才从 result.md 读 verdict，避免把断流后即将被改写的半截报告当成结论。

开关与命令：

- 一个键管到底：`piKit.tmuxsubagent.verificationEnabled`，`false` = **整体关闭**——门不生效，且 `session_start` 时用 `setActiveTools` 把 `verification` 工具从模型面前移除（工具本身仍注册，所以 `/verification on` 能当场恢复，不用重启；变化在下一个 agent turn 生效）。会话覆盖 > 项目配置 > 全局配置，页脚显示生效层：`(session)` / `(project)` / 无后缀。
- `/verification [on|off] [--global]` 开关，**立即生效**（可见性和门一起切：off 时工具被隐藏、门关闭；on 只恢复本模块自己隐藏过的工具，CLI `--exclude-tools` 等外部隐藏不会被推翻）。默认只改**本会话**（内存态，settings.json 不动，会话结束即失效）；加 `--global` 才写入 `piKit.tmuxsubagent.verificationEnabled` 并清掉会话覆盖。
- **项目级关闭**：在受信任项目的 `<project>/.pi/settings.json` 里写 `piKit.tmuxsubagent.verificationEnabled: false`，该项目下整体关闭。读取走 pi 自己的 `getSettings()`（全局+项目合并，项目部分只在项目已信任时存在——不绕过 pi 的项目信任机制；factory 阶段它不可用，所以是 `session_start` 时读一次缓存进会话）。
- **默认开启**：不需要任何配置，任何一层都没有 `verificationEnabled: false` 也照样拦截。

### 刹车：别让「改一版 → 验一轮 → 又 FAIL」无限转

验证子 agent 的默认人设是「把刚做完的弄坏」，很容易挖出永远修不完的边角问题。实测过一场 3 小时的会话：9 轮验证、112 分钟在等验证子 agent。所以门里加了几道代码级的刹车，模型说什么都不算数：

- **验证 brief 自带范围闸**：只验原任务 + 本次改动引入的回归；改动之前就有的缺陷、假设性环境（老版本工具、诡异文件系统、并发会话）、没人要求的加固，一律写进报告里固定的 `## Observations (non-blocking)` 段，**不许改变 VERDICT**。判 FAIL 必须点名它破坏了原任务的哪一条。
- **burst 预算**（见上一节）：一个 burst 最多 3 轮，用完拒绝继续改、继续验。`ROUND_LIMIT` 写死在 `src/core/config.ts`，**不读配置文件**：刹车要是能靠改配置绕开，就等于没有。旧版按「指纹」计次，每次改动 mtime 一变就是新指纹、预算自动续杯，所以那种刹车等于没有刹车。
- **分流阈值**：`failStreak` 记连续 FAIL 轮数（FAIL +1，PASS 归零，PARTIAL 不加不减）。到 2 轮（`FAIL_SOFT_LIMIT`）时，那条唯一的消息后面追加一段分流提示：剩下的失败到底破坏了原任务，还是可以记成 observation 就算了。
- **工具入口**：轮数检查在 `verification` 工具自己里也查一遍，所以哪怕会话一直不 settle（每轮在 bash 里阻塞 15 分钟等 verifier）也照样停得住；而且这条检查不依赖 `enabled`，关着门也刹得住——实测那场 9 轮就是门关着的时候跑出来的。

刹车的逃生口是用户本人：pi 的 `input` 事件带来源标记（`interactive` / `rpc` / `extension`），只有不是 `extension` 的那才开新 burst——预算重开，被自己的门卡死这种事不会发生。用来源标记而不是猜消息内容，是因为别的扩展也会往主会话里 `sendUserMessage`（goal-mode 的续跑、watchdog、本门自己的消息），那些都不算“用户决定”，也不会因为多插一条就把用户刚才的授权顶掉。

验证子 agent 的工具白名单是 `read` / `bash` / `edit` / `deliverable_append`（+ watchdog 路径的 `watchdog_decide`）。edit 会经 write-fence 拦住：verifier 只能编辑交付文件本身（result.md 路径），改别的地方会被 block，算是把“不许改项目”从只靠 prompt 约束升级成了硬防线；交付报告用 `deliverable_append` 逐节追加。**残余风险**：verifier 要跑 build/test，所以 bash 不能像 advisor 那样收只读（build 产物要写盘），verifier 用 bash 重定向写项目文件没有防线——这与 Claude Code 原版一致（原版同样只靠 prompt 约束 bash）。如果后续给 pi-kit-bash-guard 加一个 verifier 档位（允许 build/test/写 /tmp、拦项目目录写），这里接入即可。

edit/deliverable_append 还有第二道闸门：**payload 限长**（`--pi-kit-chunk-chars`，字符数，启动时由 `paneFlags` 写入面板命令，默认 4000；运维可用环境变量 `PI_SUB_WRITE_CHUNK_CHARS` 在主会话覆盖，它只被读一次并变成参数传下去）。一次 deliverable_append 的 `content` 或一次 edit 的 `edits[].newText` 之和超过上限会被 block，原因里写明上限和分块协议。背景：tool call 参数是模型输出，某些 API 在请求到达本机之前就拒掉超大参数——模型看不到任何报错，整轮静默失败、交付物一个字都没写。限长把这种死法变成可见、可重试的 block（只要 API 还能承载这次调用）。配套的写作协议在三个模式的 brief 和 verifier system prompt 里：**用 `deliverable_append` 逐节追加**（无 path 参数，天然只写交付文件；首次调用创建文件，之后每次在末尾追加一节，每节一次调用；修正已写内容用 edit），守协议的调用永远碰不到闸门；上限设成无效值（如 `0`、`abc`）等于关闭闸门。追加的结果回显文件尾部（`Ends with: …`），模型可以据此发现并修剪重试导致的重复小节（append 不幂等，crash 恰好落在写入与结果返回之间时可能重发同一节）。pi 自带的 write 工具在所有子 agent 模式里都被排除（`--exclude-tools write` / 白名单不含 write）：整文件 payload 是文档化的失败大户（输出截断导致 content 缺失/半截），逐节追加是唯一写法。

## 上下文与 token 开销

### 常驻开销（每次对话都在）

工具注册后会进入上下文，模型每一轮请求都能看到。来自 `src/tools/advisor.ts` 的固定字符串：

| 内容 | 来源字段 | 大约 token |
|---|---|---|
| 工具一句话描述 | `description` | ~24 |
| 系统提示里的一行摘要 | `promptSnippet` | ~21 |
| 何时该用 / 怎么写 context 两条准则 | `promptGuidelines` | ~76 |
| 两个参数的填写说明 | 参数 `description` | ~108 |

合计约 230 token（英文按 ~4 字符/token 估算），外加参数 schema 的 JSON 结构开销。这是一个只要装了扩展就要付的固定成本，与调用次数无关。

### 每次调用的开销（线性累积）

每调用一次 spawn_sub，主会话的对话里新增两条消息：

- **tool call**：模型写的 `question` 和 `context` 参数全文（写多少花多少输出 token，同时也进上下文）。其中 context 是主要的变数：它是子 agent 唯一的背景来源，多花几十到几百 token 写清文件路径和已有结论，能省下子 agent 盲目重新探索的大量开销，通常很划算。
- **tool result**：启动说明 + 等待指引（wait-for 命令、timeout 限时要求、timeout 命中后的 has-session 判读、exit 判读），比改动前的单句说明长，约 100 token。常用运维命令速查表只渲染给你看，不会写进主会话的对话。

### 等待阶段：零 token，但 timeout 机制不是免费的

主会话用 tmux wait-for 这条 shell 命令阻塞等待完成信号。阻塞发生在 shell 进程里，不是让模型反复轮询"好了没有"，所以等待期间不发 API 请求，一个 token 都不消耗。

不过这条命令必须用 bash 工具的 timeout 参数限时（建议 1800s）。正常情况下信号会按时到达，但如果出现代码 bug，比如 hook 注册失败、子 agent 挂死，信号可能永远不来，主会话就会永久阻塞。加 timeout 是为了兜住这种异常情况。

timeout 的取值逻辑要兼顾两边：

- 长度不影响 token（等待零成本），影响的只是异常场景的恢复速度。
- 但 timeout 命中后的「判读 + 重等」是一个完整的 tool call 回合：命令文本和结果说明都要进上下文、走一次 API 请求。单次很便宜（几十 token），重试太频繁就把「等待零 token」的优势磨掉了。
- 所以取值要压过真实的运行尾巴，让正常任务一次等到：1800s。实测 109 次完成的 advisor 运行（result.md mtime − brief.md mtime）中位数 243s、p90 688s、最长 3186s，**37% 超过 300s、15% 超过 600s** —— 用 600s 等于每六次就有一次白付一个恢复回合。1800s 覆盖约 97% 的运行，同时仍能给挂死兜底；pi 的 bash timeout 上限约 2147483s，离得很远。

（TUI 里那条「已完成的回复」挂件自己另有一个 600s 的轮询兜底，那是纯显示层、循环自愈的，和这里的建议值无关。）

另外，timeout 命中后**直接重发 wait-for 即可**：tmux 会记住已发出的信号（无等待者时
`-S` 发出的信号不会丢失，稍后的 `wait-for` 立即返回，已实测验证），不会因错过窗口期而永久阻塞。

但等待必须有界：信号可能根本不会来——比如子 agent LLM 没调 `watchdog_decide`、watchdog 催促
次数（`max=50`）耗尽后自动停止监控、或 watchdog 未接管。连续 2–3 次 timeout 且会话仍在时，
先看现场再决定：

```bash
TMUX= tmux -L pi-sub capture-pane -t <会话名> -p | tail -30
```

- 子 agent 还在正常工作 → 继续等；
- 已挂死/无进展 → `tmux -L pi-sub kill-session -t <会话名>` 回收，按 exit 文件缺失判失败。

循环下去要么等到信号，要么人工处置，不会无限阻塞。

### 完成阶段：读回交付物是唯一的大额回流

任务完成后 `read result.md` 会把交付物全文写进主会话的对话。这是子 agent 的产出进入主会话的唯一通道，好处是子 agent 中间读过的文件、跑过的命令都不会带回来，坏处是如果 result.md 写得太长，主会话上下文会一下子变大。这个约束由扩展单方面保证：子 agent 的 brief（`buildTaskBrief` / `buildAdvisorBrief` / `buildWebResearchBrief`）固定要求交付物「结论优先、克制篇幅」。

### prompt cache 的利弊

API 对同样的对话前缀会缓存折扣价，但缓存有过期时间。委派期间主会话不发请求：短任务等完回来，缓存还在，基本无损；连着等几个长时间子 agent 再回来，缓存已过期，那一整段对话要按全价重新计费 input token。

## 安装

推荐用 pi 的包管理器安装（会自动跑 `npm install`，装好依赖）：

```bash
pi install npm:pi-kit-tmux-subagent
```

也可以从 GitHub 直接装（任选一种，`pi install` 写入全局设置，`-l` 写入项目设置）：

```bash
pi install git:github.com/GreenHatHG/pi-extension-tmux-subagent
# 或锚定 tag（之后需手动 pi install <...>@新tag 才会升级）
pi install git:github.com/GreenHatHG/pi-extension-tmux-subagent@v1.0.0
```

临时试用（不写入设置，只对本次运行生效）：

```bash
pi -e npm:pi-kit-tmux-subagent
```

管理命令：

```bash
pi list                          # 查看已安装的包
pi update npm:pi-kit-tmux-subagent   # 更新这个包
pi remove npm:pi-kit-tmux-subagent   # 卸载
```

安装后重启 pi（或 `/reload`）即可生效。

### 手动复制（不推荐）

把本包的全部 `src/` 下的 `.ts` 文件（保持目录结构，入口是 `src/index.ts`）一起放入 `~/.pi/agent/extensions/`（自动发现，入口由 `package.json` 的 `pi.extensions` 指定），重启或 `/reload` 后生效。这些文件只依赖 pi 内置的包（`typebox`、`@earendil-works/pi-tui` 与 pi 核心包都是内置的 peer dependency），所以直接复制也能跑；但如果之后引入了外部依赖，手动复制会漏装依赖，建议优先用 `pi install`。

## 开发（pi-kit workspace）

本包住在 `pi-kit/packages/tmux-subagent`，测试跑 vitest（原来用 `bun test`）。在包目录里：

```bash
pnpm --dir packages/tmux-subagent install      # 在仓库根执行一次即可
pnpm --dir packages/tmux-subagent typecheck    # tsc --noEmit（开了 5 个严格 flag）
pnpm --dir packages/tmux-subagent check:biome  # lint + format 检查
pnpm --dir packages/tmux-subagent test         # vitest run，89 个用例
cd packages/tmux-subagent && pnpm test         # 同上，在包目录里
```

仓库根还有两项门禁：

```bash
pnpm knip        # 死导出检测（锁定 5.88.1），必须零输出
pnpm -r test     # 全部包
```

`tsconfig.json` 启用了 `noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
`noFallthroughCasesInSwitch`、`noImplicitOverride`、`noImplicitReturns`；`biome.json` 启用了
type-aware 的 `noFloatingPromises` / `noMisusedPromises`。提交前的 biome 检查由仓库根的 lefthook 负责
（`lefthook.yml`），不再使用包内 `.githooks`。

迁移与验证记录：`docs/ai-context/handovers/tmux-subagent/20261214-tmux-subagent-migration-comment-cleanup.md`。

## License

MIT
