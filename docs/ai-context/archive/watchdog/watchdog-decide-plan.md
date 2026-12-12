# 方案：`stop_watchdog` → `watchdog_decide(decision, note)`（讨论稿，未动代码）

基线：`a9a42d1`，工作区只有 `docs/` 未跟踪。
所有行号对应这一版。

> v2：过了一遍 advisor 审计，改了三处（§3 换独立 flag、§6 定论、§9 补漏），并新增 §10 待你拍板的五项。审计结论是**方向对，可以照做**，但有三处我原稿写错或漏了。

---

## 0. 为什么要改

现在决策回合的信号走的是「文字」：

- `onMessageEnd`（`src/watchdog.ts:257`）把 assistant 的文字抄进 `decisionWindow.replyText`，再把文字块从落盘消息里删掉；
- `decisionOutcome`（`src/watchdog.ts:773-779`）把「有文字」读成 `continue`。

于是同一段文字被当两种东西用：模型当交付物，系统当布尔信号。**模型写得越用心，被删得越彻底。**

现场证据 `/Users/jooooody/.pi/agent/sessions/--Users-jooooody-Projects-pi-watchdog--/2026-10-06T07-31-35-958Z_*.jsonl`：

- 第 68 行发决策消息；
- 第 69 行 thinking 明确写「还有活，回一句文字再接着干」——**它读懂了映射**——然后调了 `bash`；
- 第 70/71 行返回拦截原因，`isError: true`；
- 第 75/76/77 行又调一次，又被拦；
- 第 81 行 thinking 写 *"Weird — the bash tool is returning that same message? That looks like the output guard is misbehaving"*，以为**系统坏了**；
- 然后调 `stop_watchdog` → 判成 `stop` → 那段分析被折叠掉，卡片只留 300 字。

结论：模型想干活，但决策回合里**没有「我要接着干」这个正当动作**，只能去撞墙，撞不明白就按唯一的出口（stop）。

---

## 1. 工具长什么样

改名 `stop_watchdog` → `watchdog_decide`（`src/constants.ts:30` 的 `TOOL_NAME`）。

```ts
watchdog_decide({
  decision: "continue" | "done" | "wait_user",   // 必填，三选一
  note: string,                                  // 可选，一行话，给卡片/用户看
})
```

**`note` 的约束要写进参数描述里**（`parameters` 的 `description`），不能只靠代码截断：

> `One short human-readable line (under ~100 characters). It is only shown to the user in the watchdog card; the model must not put deliverables here.`

代码侧只留一个**兵底截断**：超过 200 字符就切掉。描述负责让模型写短，截断负责防意外（也防卡片无限长）。

不写描述、只靠截断是不行的：模型真写 500 字进去，截断后卡片显示的是一句半截话，人看不懂，而模型以为写全了。

**三值还是两值**：`done` 和 `wait_user` 行为完全一样（keep 挂起 / once 停死，后续都不再催）。区别只在卡片文案。
推荐三值：把「我在等你拍板」变成一个**具体取值**，比写在 prompt 正文里更难被忽略——这正是 flash 模型跑偏的点。
（要极简就两值 `continue | stop`，但会丢掉这条保障。）

**三块文字都要写**（`ToolDefinition` 都支持，见 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:344-377`）：

- `description`：说清这两件用法——决策回合里用它回答；工作回合里用它主动收尾。
- `promptSnippet`：默认系统提示的 Available tools 段里的一行。
- `promptGuidelines`：默认系统提示的 Guidelines 段里追加的条目。

这样约束进了系统提示，不依赖模型在决策回合里主动去读 tool description。

---

## 2. A 方案：`continue` 之后由 watchdog 发继续消息

- 决策回合里调 `watchdog_decide(decision="continue")` → 工具执行时 `ctx.abort()` 结束这一轮；
- 结算走原来的 `onAgentSettled`（`src/watchdog.ts:291`）→ 发 continuation（`src/constants.ts:12-13`）开真正的干活回合。

好处：**折叠协议一个字不用改**。「决策回合不干活」这条不变量保住（`src/fold.ts` 顶部注释），交换仍是封闭区间，前缀字节不变，prompt cache 不受影响。

不走 B（同一回合继续干活）：折叠终点要改成「按工具名找 toolResult」，而且「决策回合不干活」这条防线没了。

---

## 3. 我们自己触发的 abort 必须和用户按 Esc 分开（A 方案的必要修复）

现在只有 stop 路径 `ctx.abort()`，而且它先 `running = false`，所以 `onAgentEnd` 里 `runWasAborted` 那条路直接跳过（`src/watchdog.ts:225-227` 的注释）。

改成 continue 之后 **`running` 还是 true**，这个 abort 会被 `runWasAborted` 读成「用户按了 Esc」→ `state.interrupted = true` → 整个空闲期不再催。

**做法：新开一个 flag，别复用 `stopAbortPending`。** 这是我原稿写错的地方。理由三条：

1. `stopAbortPending` 会被 `onMessageEnd` 的幻影清理顺手吃掉（`src/watchdog.ts:265-267`）。而 pi 有时**先落幻影消息、后落 aborted 行**，顺序一变，flag 在 `onAgentEnd` 读到之前就没了。
2. 它在 `onAgentSettled:295` 又被无条件清一次，两个 abort 来源共用一个 flag 很脆。
3. 语义不同：它的契约是「可能落一条 provider 报错消息，要清掉」，不是「这次 abort 是我自己发的」。

所以新增 `selfAbortPending`（或 `decisionAbortPending`），在工具 `execute` 的 continue 分支里、`ctx.abort()` 之前置上，`onAgentSettled` 里清掉。三处配合：

- `onAgentEnd`（`src/watchdog.ts:236`）：`if (!state.running || selfAbortPending || !runWasAborted(...)) return;`
- `onAgentSettled`（`src/watchdog.ts:300`）：`const superseded = selfAbortPending ? false : (!ctx.isIdle() || ctx.hasPendingMessages() || window.aborted === true);`

第二处是冗余保险，但只有一行，能把「用户真按了 Esc」和「我们自己 abort」这整类混淆一刀切死。

顺带说清 abort 之后落盘长什么样（顾问查了 pi 0.85.1 的 `normalizeAborted`）：**已提交的那条 assistant 行被原地改写**成 `stopReason: "aborted"`，content 保留，不产生新的空行。所以折叠照着老路走，不用特殊处理。

`stopAbortPending` 保持原样，「幻影 `error` 消息」那段也**不要**因为这次改动去放宽（`src/watchdog.ts:265` 只匹配 `stopReason === "error"`，而实测那个幻影行是 `"stop"`，本来就不匹配，是另一件 cosmetic 的事）。

---

## 4. 拒绝时返回引导性错误（你点名要的）

### 4a. 决策回合里调别的工具

`onToolCall`（`src/watchdog.ts:213-222`）照旧拦，但：

- 文案改名，跟决策 prompt 用**同一份措辞**（现在是两段不同的话，模型从 tool result 里读到的更少）；
- 明说「这不是报错，是这一回合的规则」，避免再出现「系统坏了」那种误判。

### 4b. 非决策回合调 `watchdog_decide`

- `decision="continue"` → 空操作，返回引导语：「当前不是决策回合，正常干活就行；只有 watchdog 发决策检查时才需要调它。」
- `decision="done"` / `"wait_user"` → 走原来的主动收尾（`pendingProactiveStop`，`src/watchdog.ts:117-130`）。

### 4c. 决策回合里参数非法 / 缺 `decision`

返回 `isError: true` + 枚举取值引导，让模型**在同一回合里**自己纠正重试。

**关键语义：非法参数不算「答过了」。** 这一步定了以后，`decisionWindow.decision` 保持未设值：

- 模型收到 `isError` 引导，同一个回合里再调一次正确的 → 正常成交；
- 如果它就这样结束了回合（没再调）→ `decisionOutcome` 落进 `empty`：写卡片、发折叠标记、不发继续消息、重走倒计时，**照样扣一次 `max` 预算**。

也就是说「写错一次」不会自动变成一次「还有活」，得模型自己拿回正解；它拿不回来就跟完全不调一样，白等一段倒计时。这是故意选严的。

---

## 5. 不 fallback：只用 tool call 判定

模型只回文字、一个工具都不调 → 落进 `empty`：写卡片、发折叠标记、**不发继续消息**、重走倒计时，照样扣 `max` 预算（现在的 `a9a42d1` 行为不变）。
始终不会用工具的模型会在 `max` 次后按「催不动」停掉。

代价要认下来：等于主动关掉了「模型很弱时还能勉强催下去」这条路。原来 `text = 还有活` 那条映射虽然丑，但至少是个兜底。

---

## 6. 可以顺手删的东西

`decisionOutcome`（`src/watchdog.ts:773-779`）里靠文本猜的判据整条能删：

```ts
if (window.stopCalled) return "stop";
if (superseded) return "superseded";
if (window.failed === true) return "failed";
if (window.decision === undefined) return "empty";   // 只看有没有调工具
return window.decision === "continue" ? "continue" : "stop";
```

连带要动的点：

- `DecisionWindow` 的 `replyText` / `sawToolCall`（`src/watchdog.ts:44,46`）；
- `onMessageEnd` 剥离文字块的逻辑（`src/watchdog.ts:274-288`）；
- `DECISION_REPLY_MAX_CHARS` 的用法（`src/constants.ts:50`）——`note` 直接进卡片，文字不再需要「先抄后删」。

**定论：决策回合那段剥离逻辑直接删掉，不留护栏。**

它存在的唯一理由是服务「文字当信号」这套旧协议——把模型那句收尾文字从落盘消息里抹掉，免得它顶在折叠区间里。新协议下工具调用和它的返回本来就在区间内，折叠兜得住，这段剥离一分钱不值。

删干净之后，连锁要一起处理的：

- `replyText` / `sawToolCall` 两个字段（`src/watchdog.ts:44,46`）；
- `DECISION_REPLY_MAX_CHARS`（`src/constants.ts:50`）——但 `note` 要截断，换个常量名字留着；
- 卡片的 `reply` 取值改成：`note`（截断）→ provider 报错原文 → `EMPTY_REPLY_NOTE`。

`note` 的截断长度单独定：**上限 200 字符**（`DECISION_REPLY_MAX_CHARS` 改名，比如 `DECISION_NOTE_MAX_CHARS`）。
描述里要求模型写一行 100 字以内，200 只是兵底。

**这条是有测试代价的**（见 §9）。

---

## 7. 改名不会破坏旧会话的折叠

`src/fold.ts` 的关联靠 `customType` + `exchangeId` + `toolCallId`，**从来不认工具名**。旧 session 照常折。
`STOP_MESSAGE_TYPE = "pi-watchdog:stopped"` 等字符串值同样不要动（`src/constants.ts:41-46` 有叮嘱）。

---

## 8. 参数形状（已确认）

工具就两个入参：一个必填 `decision`（三选一），一个可选 `note`。

（你之前说的「加三个参数」，指的是 `decision` 的取值三选一，这点已经对齐。）

---

## 9. 容易被漏掉的改动点（顾问点出来的）

按文件说，这几处不在这轮改动里就会出问题：

- **`src/constants.ts:4-9` `DEFAULT_MESSAGE`** 正文里有两处写着 `stop_watchdog`。这条每轮继续消息都重发，漏了就是每轮都在让模型调一个已经不存在的工具。
- **`src/watchdog.ts:220` 拦截原因**：既写了旧工具名，又有「reply with a brief acknowledgement if work remains」这半句——它正好在**教模型走那条已经被废掉的文字映射**。
- **`EMPTY_REPLY_NOTE`（`src/constants.ts:53-55`）** 的文案要改成「指令」口气（点名该调什么），因为它现在是唯一出路。
- **现有测试直接可见的断言**：`tests/decision-retry.test.ts:174` 断言 `reply:"answered after retry"`（走的就是 `replyText`），`tests/decision-card.test.ts:97` 断言 `reply:"all done"`。删了剥离逻辑这两处必须重写。
- **必须新增、不能只改的用例**：
  1. continue 走 A → 有 continuation、没有 `interrupted`、没有 fold marker（这是 §3 那个坑的回归守门员，要在这个回合里模拟一条 `stopReason:"aborted"` 的 `agent_end`）；
  2. 只回文字 → `empty`、不发继续消息（把「不 fallback」钉死）；
  3. 决策回合里 `decision` 取值非法 → `isError: true`、`decisionWindow.decision` 未设值、结局按 `empty` 处理（§4c）。
- **主动收尾那条路要拆成三支**（`src/watchdog.ts:931-953`）：窗口内 continue / 窗口内 done|wait_user / 窗口外。窗口外 `done|wait_user` 必须原样保留 `pendingProactiveStop`，因为 `fold.ts` 的 `stopMarker` 靠「assistant 行里带着那次调用」+「标记点名它的 `toolCallId`」定位（`src/fold.ts:18-29,44-55`）。窗口外 `continue` 是空操作 + 引导语。
- **验收命令**：`grep -rn "stop_watchdog\|stopWatchdog" src/ tests/ docs/`，这是收口标准，别靠文件清单。

不动的：五个 `customType` 字符串值（`src/constants.ts:36-46`）一个字都不能改，旧会话回放和渲染器都认它们。工具表仍是一个工具、注册时机不变（`src/watchdog.ts:691-694`），prompt cache 前缀稳定。

---

## 10. 已定下来的几点

1. **abort 用独立 flag**（§3），不复用 `stopAbortPending`。这是必修项，不是选项。
2. **决策回合的文字剥离整段删掉**（§6），文字活着进折叠区间。
3. **枚举 3 值**（`continue` / `done` / `wait_user`），区别落在卡片文案上；`wait_user` 的文案要能指导行动。
4. **`note` 要写描述、限字数**（§1），代码侧留 200 字符兵底截断；卡片 `reply` 取值链是 `note` → 报错原文 → `EMPTY_REPLY_NOTE`。
5. **非法参数不算「答过了」**（§4c），落 `empty`，照样扣预算。

还没定的只剩小事：工具名最终叫不叫 `watchdog_decide`。
