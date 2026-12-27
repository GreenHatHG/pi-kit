# 背景
像这种`/tmp`的就不需要校验了：
```
[verification gate] 6 changed file(s) are unverified: 
/tmp/doubao-threshold/test.mjs, 
/tmp/doubao-threshold/round2.mjs, 
/tmp/doubao-threshold/ai-channel.js, 
/tmp/doubao-threshold/ai-channel2.js, 
/tmp/doubao-threshold/ai-channel3.js, 
/tmp/doubao-threshold/ai-channel4.js. 
Run the verification tool now with the original task and these files: 
/tmp/doubao-threshold/test.mjs, 
/tmp/doubao-threshold/round2.mjs, 
/tmp/doubao-threshold/ai-channel.js, 
/tmp/doubao-threshold/ai-channel2.js, 
/tmp/doubao-threshold/ai-channel3.js, 
/tmp/doubao-threshold/ai-channel4.js (round 1 of 3).
Do not report completion until a verdict covers them.
```

# 方案
让 AI 自己决定哪些需要哪些不需要校验，因为很难通过程序去判断这些，给 verification 添加一个 action，可以选择 exclude：
```ts
verification({
    action: "exclude",
    paths: ["/tmp/test.mjs"],
    reason: "Temporary reproduction script; not a deliverable"
})
```
exclude 只是给文件标记上 excluded，并不是物理删除文件。

原本是想通过启用 codemode 来实现的，但是也得注册一个 codemode 工具，后来发现还不如增加一个参数，好像 watchdog_decide 那样。

# 实现
verification 的 description 和 guide 继续保持精简，详细的说明放到下面：

在`[verification gate]`消息中增加简短的说明，例如：
```text
Cannot report completion: 6 changed files still need verification.

You can:
1. Run verification; or
2. Exclude files only when they are throwaway scratch files.

Scratch files must not be user-requested outputs or project deliverables.
The exclusion action does not delete files.
```

假设 LLM 调用：
```ts
verification({
    action: "exclude",
    paths: ["/tmp/report.json"],
    reason: "Temporary experiment output"
})
```

但是没有通过程序性校验，则工具返回下面的提示：
```
Cannot exclude /tmp/report.json: 具体原因
```

# 程序性校验

因为不能完全依赖 agent 的决策，特别是降智的时候，所以还是需要一下程序性校验，所以我们需要规范一下临时目录为 /tmp，这里不是设置在仓库下面，是我觉得这个路径更普遍一点，并且发生这种情况的概率太小了：程序把真正需要新增的文件放到了/tmp，而不是项目路径下。但是我们还是需要将 /tmp 的修改放到校验列表，只不过从 /tmp exclude 的时候，不需要额外的规则检查（例如是否被 git 跟踪）。

这种情况发生的概率大点，把临时脚本放到了项目路径下，而不是 /tmp。这样 verification 仍会提醒 agent，然后此时 agent 可能会意识到这是个临时文件，然后挪到 /tmp，并调用 exclude 操作，是麻烦了点，多了两个工具调用，但是对于降智的模型没办法，因为它没有按照规定办事，最差的情况就是对临时脚本执行一次 verification。

还得讨论一下 agent 移动文件后，verification 如何处理：工具什么都不要动，等工具需要发通知，或者调用工具时候再校验文件列表，如果文件原本是在 /tmp，现在没有了，那么直接校验列表删除掉；如果是在项目目录下面，满足下面的条件才被移除：
- 该路径确实不存在
- 未被 git 跟踪文件（区别删除操作，不然verification无法判断是移动还是删除了之前的文件）

所以程序性校验规则可以总结为：
```
When the gate needs the current file list:

   - Missing file under /tmp:
       remove it from active verification scope.

   - Missing file outside /tmp:
       remove it only when Git confirms that it was never tracked.

   - Missing tracked file:
       keep it in verification scope.
```

上述可以同时处理这两种情况：
 ```text
   temporary project file → moved to /tmp
   real project file       → deleted
 ```
 
那么我们就需要在 system prompt 说明一下，这个由插件完成，prompt 与插件共存共亡：
```text
   Use /tmp for temporary test scripts, reproduction scripts, logs, and generated results.
   Do not create temporary files in a project directory.
   If a temporary file was created in a project directory by mistake, move it to /tmp or keep it as a deliverable.
 ```

# 持久化

如果 verification 的数据在内存，关闭对话之后再 resume 就没有了。所以需要持久化：
```ts
pi.appendEntry("verification-gate", entry)
```

resume 之后，verification 根据记录的 entry 回放之前的数据。

```text
verification-gate.ts
        ↓
pi.appendEntry("verification-gate", entry)
        ↓
current Pi session JSONL
        ↓
ctx.sessionManager.getEntries()
        ↓
rebuild GateState on resume/reload
```

# 跨项目修改

所有 /tmp 之外发生变更的路径都属于校验范围，包含其他项目中的文件。

# 流程

```text
   write/edit
       ↓
   record absolute path + mtime in the session ledger
       ↓
   agent tries to finish
       ↓
   programmatic reconciliation
       │
       ├─ file exists and mtime is unchanged
       │      → keep as pending
       │
       ├─ file is missing and is under /tmp
       │      → persist an automatic prune/exclude entry
       │
       ├─ file is missing and was not tracked by Git
       │      → it may be removed from pending
       │        only after the explicit exclude action
       │
       └─ file is missing and is tracked by Git
              → keep as pending
              → this may be a real deletion
       ↓
   pending files remain?
       │
       ├─ no
       │    → completion allowed
       │
       └─ yes
            ↓
         agent chooses:
            ├─ verify
            └─ exclude
 ```
 
 