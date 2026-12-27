# 背景

因为 watchdog 会在 agent_settled 之后继续发送消息，所以如果开启了 watchdog，那么 agent_settled 就不是最终的结束工作状态，最终工作状态由 watchdog 改写了，有些其他插件会依赖这些状态做出对应的动作，下面的列举的部分情况（不是所有情况）：
- pi-kitmux：tmux 和 kitty 上动态展示Pi Coding Agent的状态：⏳ 运行中 / ✅ 已完成
    - 依靠 agent_start 和 agent_settled 来判断 Pi Coding Agent 的运行状态，但是现在无法区分是 pi 是真的执行完了，还是几秒之后 watchdog 会接着执行，pi 也可能会因此继续执行。 
    - 所以依赖 watchdog 给个 running 状态，或者在需要时候（比如`/reload`）通过 watchdog:state:query 动态查询 watchdog 的状态。
- run-limit：统计 llm 执行任务的耗时，超过设定的耗时的时候，停止任务并发送一条提示
    - 那么 watchdog 工作时间其实并不属于 llm 实际的工作时间，因为这个只是 watchdog 的工作机制，它需要向 llm 确定一下状态。
    - 所以当 run-limit 收到 pi-watchdog:nudge 事件，得停止计时，收到 pi-watchdog:continuation / stopped / fold 这些事件的时候，代表 watchdog 已经执行，可以继续计时了。
- tmux-subagent：运行多种 subagent 在 tmux 上
    - 比如 verification subagent：如果某个文件被修改了，但是主 agent 没有调用 verification subagent 核对，在 agent_settled 的时候，插件会发送一条消息提醒主 agent 需要调用 verification subagent 核对。
    - 这时候就得查询 watchdog 状态并避开，否则会和 watchdog 冲突，比如在 watchdog decision 阶段，只能调用 watchdog_decision 这个工具，如果此时 verification 又发送了一条消息说你有哪些文件没有核对，需要调用 verification 核验一下，然后一调用被 watchdog 给拦截了。

根据上面的情况，需要插件之间的通信，Pi Coding Agent 提供了 EventBus 的机制，属于发布订阅模式，插件之间根据事件名字进行通信。它有几个特性：
- 同一个事件可以有多个消费者
- EventBus 本身不负责存储事件，并不是把事件放入一个消息队列，然后等待消费者逐个取走。而是直接通知所有已经订阅这个事件的监听器。
    - 没有消费者订阅时，事件不会被保存
    - 后续才订阅的消费者收不到过去的事件
    - 不存在内置的消息持久化和自动重新发送机制
- 发布方不等待消费者执行完成，但是会按注册顺序依次启动，不过消费者的完成顺序是不确定。

现在这个版本就是依赖 EventBus 来协调 watchdog 与其他插件的关系。大部分插件都需要处理有没有 watchdog 的情况，如果开启了 watchdog，得针对 watchdog 特定的状态来处理，如果没有开启，又是另外一个处理逻辑，这里耦合很严重。如果 watchdog 修改某一点，那么所有依赖于这一点的插件都得修改。

问题其实是没有一个标准来决定会话是否继续还是结束，因为任意插件可以在 agent_settled 插入后续的任务。

# 调研

（以下大部分复制于 AI）
使用 web search 研究了一下：当一个程序由许多可选组件构成，并且任意组件都可以提出‘等等，我还有任务要执行’时，要如何判定这个程序真正执行完毕？”

- Nodejs：一个 Node 程序中可能同时运行着上百个定时器、套接字、文件读取任务。进程该在何时终止？没有组件会主动通知“我已经完成”，不存在这类通知事件。
    - 在引擎内部维护一个计数器。所有被调度的任务（定时器、套接字任务等）都会被计数。当计数归零，引擎会触发一个名为 beforeExit 的 hook。巧妙之处在于：监听这个 hook 的代码可以在 hook 内继续调度新任务，让计数器重新增加，程序也就继续运行。计数器由引擎本身管控。所有任务都必须经由引擎调度，因此不会出现任务漏统计的情况。
- Claude Code：Anthropic 希望实现这样的能力：当 AI 尝试结束任务时，插件可以告知“还没结束，请继续执行”。
    - 为此它们设计了 Stop hook：AI 发起终止 → hook 执行 → hook 可以返回 block 并附带理由 → AI 收到理由后继续运行。
    - 出现的问题：部分 hook 会无限阻塞——AI 完成任务后被拦截，重试，再次被拦截……形成无限循环，持续消耗 token。因此在 v2.1.143 版本中增加了硬性上限：连续阻塞 8 次之后，host 会强制终止流程，忽略 hook 的否决。
- OpenHands: 与 Claude Code 一样
    - 智能体调用 finish 工具，插件可以否决这个请求，把运行状态切回“运行中”。
    - 出现的问题：官方文档里不得不注明，FINISHED 状态仅仅是提示，而非保证，因为否决信号有可能延迟到达。同时它们增加了 max_iteration_per_run = 500 作为紧急制动阈值。
- LangGraph —— “由多个AI步骤组成的图结构，什么时候才算执行完毕？”
    - 判定图执行结束的条件是所有节点都处于空闲状态，并且没有消息在传输途中——实时计算得出，而不是依靠组件上报结束信号。同时因为部分图结构可能无限循环，设置了硬性 recursion_limit（默认上限10000步）。

其他的系统：
```
### 4. Electron —— “用户点击退出，扩展程序是否可以拒绝退出？”

 它们的方案： 应用触发 will-quit 事件；监听该事件的代码可以调用 event.preventDefault() 取消退出（例如提示“文件仍在保存中”）。但因为任意监听方
 都可能滥用这个能力，Electron 同时提供了 app.exit() ——这个接口会跳过所有监听逻辑，强制退出程序。

 可供借鉴的思路： 每一个“等等，先别结束”的机制，都需要提供一个由宿主掌控的强制旁路。

 ### 5. Kubernetes —— “集群是否已经进入我期望的状态？”

 它们面临的问题： 控制器持续监控集群，修正状态偏差。过去依靠 Ready 标记判断“是否完成”，这个标记是由控制器写入存储的布尔值。

 出现的问题： 如果控制器崩溃，标记会一直保持 Ready。集群看起来一切正常，但已经没有组件在维持这个状态。修复方案：不再信任这个静态标记。现在每
 次查询时，都会实时计算判定结果，对比两个数值（generation 和 observedGeneration），同时会周期性重新校验全部状态；就算事件丢失或者漏报，也不会
 造成误判。

 可供借鉴的思路： 这和我们 watchdog:state 的缺陷完全一致。kitmux 直接复制标记状态；一旦看门狗进程宕机，复制下来的标记就会永久给出错误结果。解
 决方案同理：不要存储状态标记，在读取时实时重新计算。

 ### 6. VS Code —— “所有扩展是否加载完成 / 已经关闭？”

 它们的方案： 宿主给启动激活设置最长1秒等待时间，主动加载类扩展最长等待10秒；所有 deactivate() 注销函数加起来一共只有5秒执行时间，超时就强制
 终止。维护者的描述十分直白：“不允许扩展程序拖延关闭流程。”

 可供借鉴的思路： 截止时限由宿主管控，而不是无限等待插件。

 ### 7. Home Assistant —— “如何让2000个集成组件干净地完成关闭？”

 它们的方案： 关闭流程分为4个阶段，每个阶段都设置超时时间（20秒、100秒、60秒、30秒）。超时后会打印日志“任务X仍在运行”，强制取消该任务，继续执
 行后续流程。任何集成组件都不能挟持关闭流程。

 可供借鉴的思路： 和 VS Code 思路一致，到处设置时限，采用“记录日志并继续执行”，而非永久等待。
```

共用的模式：
- “完成状态”在查询的那一刻实时计算，绝不静态存储。（Node 的计数器、K8s 的数值比对、LangGraph 的空闲校验都属于这类。）静态存储的“已完成”标记，会随着写入它的进程消亡而失效。
- “尚未完成”的否决机制，永远附带时间上限。（Claude 的8次阻塞上限、Electron 的强制退出旁路、VS Code 的5秒时限、Home Assistant 的分阶段超时、LangGraph 的步数上限。）没有限制的“还没结束”，就是一个随时会触发的无限循环。


# 前置知识

## steering 和 followUp 队列
- 都是先进先出的 PendingMessageQueue
- 当 session 正在 streaming（_isAgentRunActive === true）时，任何 sendUserMessage/sendMessage 都不能立刻开新 run，pi 就把消息放进这两个队列之一，放哪个由发送方的 deliverAs 参数决定
- steering：打断队列，在 turn 与 turn 之间插入，一次只取一条（可配置），作为下一次 LLM 请求的输入
- followUp：跑完继续跑队列，agent 本身的任务执行完之后，一次只取一条（可配置），作为下一次 LLM 请求的输入，同一个 run 里继续跑 turn
- 两个队列在 agent_end 之前都会被清空

## run 和 turn
```
run（_runAgentPrompt 一次调用）
│  ★ 进入 _runAgentPrompt 的第一行，_isAgentRunActive = true     ← 唯一置 true 处，此后全程保持 true

│  首次：steering 队列先查一遍（用户可能在 run 开始前已插话），如果有数据，取一条，然后赋值给 pendingMessages
│
├─ 外层 while(true)                    ← "run 还要不要继续" 的循环
│   │  hasMoreToolCalls = true        ← 保证首轮的执行
│   └─ 内层 while (hasMoreToolCalls || pendingMessages 非空)   ← turn 循环
│       │  从第二个 turn 起，首轮 lastCompletedTurn 是 undefined，跳过）
│       │  prepareNextTurn(lastCompletedTurn)：
│       │    ├─ 作用对象 = 上一个"已完成"的 turn（它的 message + toolResults + context）
│       │    ├─ 压缩检查，context 满了就执行 auto-compaction
│       │      ├─ 可能耗时很久；结束后：
│       │          ├─ 再轮询一次 steering（压缩期间插进来的话） → 非空 → 默认一次取一条 → 赋值给 pendingMessages
│       │    
│       │  触发 turn_start 事件
│       │
│       │── 1个 turn ──────────────────────────────
│       │  把 pendingMessages 逐条移动到 currentContext.messages（每条先发一对 message_start/message_end 事件）， pendingMessages = []
│       │     
│       │  streamAssistantResponse: 一次 LLM 请求        
│       │  解析返回体：
│       │    error/aborted → turn_end → agent_end → 整个 run 直接 return
│       │    工具调用（一次可返回多个）→ executeToolCalls → 结果入 context
│       │       hasMoreToolCalls = !terminate                
│       │    纯文本 → 就是产出，hasMoreToolCalls = false
│       │  触发 turn_end 事件                                      
│       │  shouldStopAfterTurn hook？→ agent_end → return   
│       │   
│       │  轮询 steering 队列
│       │     非空 → 默认一次取一条 → 赋值给 pendingMessages）→ 下一 turn 的输入（内层条件里 pendingMessages 非空成立）
│       │     空   → 靠 hasMoreToolCalls 决定是否还有下一 turn
│       └──────────────────────────────────────────────
│       内层循环条件成立（模型还要工具 / 有 steering 插话）→ 又一个 turn
│
│   内层退出（没有工具了，也没插话）= "agent 本来要停"
│   检查 followUp 队列                                        
│   ├─ 非空 → 默认一次取一条 → 赋值给 pendingMessages
│   │        → continue 回到内层 = 同一个 run 的下一个 turn    
│   └─ 空 → break
│
├─ agent_end 事件（带本次 run 的全部 newMessages）            
│
└─ 回到 _runAgentPrompt 的善后循环，依次判断、条件处理即返回 true                           
        ├─ 重试检查（网络错误 → willRetry，重跑）
        ├─ 压缩检查（_checkCompaction → 压缩后继续）
        └─ 队列检查：agent_end 的 handler 又塞了 followUp？
            └─ agent.continue() → 默认一次取一条 → 作为新 run 首条输入，再跑一遍上面的外层循环
    全部 false → finally → _emitAgentSettled()    
                          │
                          ├─ ★ _isAgentRunActive = false   ← 唯一置 false 处  
                          │
                          └─ 发出 agent_settled 事件 (handler 里读 isIdle() → 已是 true）
```

- `agent.continue()` 是在同一次 _runAgentPrompt 内重入 agent 外层循环，并不重新进入 _runAgentPrompt，所以不会重新置 true，_isAgentRunActive 仍为 true



## ctx.isIdle()
```
 get isIdle(): boolean { return !this._isAgentRunActive; }
```

## async 和 await
- 在函数前面的 “async” 这个单词表达了一个简单的事情：即这个函数总是返回一个 **promise**。
- 关键字 await 让 JavaScript 引擎等待直到 **promise** 完成（settle：reject或者resolve）并返回结果。
    - 相比于 promise.then，它只是获取 promise 的结果的一个更优雅的语法。并且也更易于读写。
- await 实际上会暂停函数的执行，直到 promise 状态变为 settled，然后以 promise 的结果继续执行。这个行为不会耗费任何 CPU 资源，因为 JavaScript 引擎可以同时处理其他任务：执行其他脚本，处理事件等。

```js
// 模拟异步操作
function delay(ms, data) {
  return new Promise(resolve => {
    setTimeout(() => resolve(data), ms);
  });
}

// 获取用户
async function getUser(userId) {
  console.log("开始获取用户");

  const user = await delay(500, {
    id: userId,
    name: "Alice"
  });

  console.log("用户获取完成");
  return user;
}

// 获取用户文章
async function getPosts(userId) {
  console.log("开始获取文章");

  const posts = await delay(500, [
    { id: 1, title: "JavaScript 入门" },
    { id: 2, title: "理解 Promise" }
  ]);

  console.log("文章获取完成");
  return posts;
}

// 加载用户主页
async function loadUserPage(userId) {
  try {
    const user = await getUser(userId);
    const posts = await getPosts(user.id);

    return {
      user,
      posts
    };
  } catch (error) {
    console.error("加载失败:", error);
    throw error;
  } finally {
    console.log("加载流程结束");
  }
}

// 执行
loadUserPage(1).then(result => {
  console.log("最终结果:", result);
});
```

下面是对应的 Promise 版本，整个代码不再使用 async 和 await：
```js
// 模拟异步操作
function delay(ms, data) {
  return new Promise(resolve => {
    setTimeout(() => resolve(data), ms);
  });
}

// 获取用户
function getUser(userId) {
  console.log("开始获取用户");

  return delay(500, {
    id: userId,
    name: "Alice"
  }).then(user => {
    console.log("用户获取完成");
    return user;
  });
}

// 获取用户文章
function getPosts(userId) {
  console.log("开始获取文章");

  return delay(500, [
    { id: 1, title: "JavaScript 入门" },
    { id: 2, title: "理解 Promise" }
  ]).then(posts => {
    console.log("文章获取完成");
    return posts;
  });
}

// 加载用户主页
function loadUserPage(userId) {
  return getUser(userId)
    .then(user => {
      return getPosts(user.id).then(posts => {
        return {
          user,
          posts
        };
      });
    })
    .catch(error => {
      console.error("加载失败:", error);
      throw error;
    })
    .finally(() => {
      console.log("加载流程结束");
    });
}

// 执行
loadUserPage(1).then(result => {
  console.log("最终结果:", result);
});
```
```js
async function wait() {
  await new Promise(resolve => setTimeout(resolve, 1000));

  return 10;
}

// 如何 在 f 中 调用 wait 并使用其结果
function f() {
  // 1 秒后显示 10
  // 只需要把 async 调用当作 promise 对待，并在它的后面加上 .then 即可：
  wait().then(result => alert(result));
}

f();
```

## 微任务
- promise 的处理程序 .then、.catch 和 .finally 都是异步的。
- 当一个 promise 准备就绪（settled）时，它的 .then/catch/finally 处理程序就会被放入微任务队列中：但是它们不会立即被执行。当 JavaScript 引擎执行完当前的代码（当前的同步代码），它会从队列中获取任务并执行它。

## 两个同级别 await

```ts
await handler1()
await handler2()
```

换为 promise 版本则是：
```ts
handler1().then(() => handler2());
```

假设 handler1、handler2 都是 async 函数，因为前面有 await。

1. 执行 handler1()：调用时，函数体会立即开始执行，同步执行到函数结束，或者遇到第一个 await。假设这里 handler1 只有同步代码，所以会立即执行完毕，函数正常 return 后，async 函数返回一个已经 fulfilled 的 Promise。
2. 执行 then()：因为 then 前面的 promise 满足条件了， 接着 then 把 callback `() => handler2()` 放到微任务队列，并返回一个新的 promise，自此同步代码部分全部完成。
4. 检查并开始执行微任务队列里面的任务，那么就是执行 `() => handler2()`，然后等于是调用 handler2()。handler2() 的同步代码部分立即执行，执行完毕后返回它自己的 Promise。then() 返回的新 Promise 会采用 handler2() 返回的 Promise 的最终状态。

---

```js
const p1 = handler1().then(() => handler2());
```
实际涉及三个 Promise：
- Promise 1：handler1() 返回的 Promise，负责表示 handler1 的执行结果。
- Promise 2：handler2() 返回的 Promise，handler2 被调用时，async 函数返回的 Promise。
- Promise 3：then() 返回的 Promise，由 then() 创建，负责表示整个后续链式操作的结果。
- p2 和 p3 是不同的 Promise 对象，p3 会跟随 p2 的最终状态。

注意：如果 handler2 没有返回 promise，只是返回普通值，那么就只有两个 promise。

## for await
```ts
async function _emitAgentSettled() {
    _isAgentRunActive = false;
    await runner.emit(agent_settled);
}

async function emit(event, ctx) {
    for (const ext of extensions) {
        for (const handler of ext.handlers) {
            await handler(event, ctx);
        }
    }
}
```
假设有两个 extension，每个 extension 有两个 handler，并且 handler 里面没有 await，只有同步代码，并且返回普通值：
```
_emitAgentSettled()
    │
    ├── ① _isAgentRunActive = false
    │
    └── ② await runner.emit(agent_settled)
              │
              ├── Extension A
              │     ├── await handler A1()
              │     └── await handler A2()
              │
              └── Extension B
                    ├── await handler B1()
                    └── await handler B2()
```

上述代码转为 promise：
```js
function emit(event, ctx) {
    let chain = Promise.resolve();

    for (const ext of extensions) {
        for (const handler of ext.handlers) {
            chain = chain.then(() => {
                return handler(event, ctx);
            });
        }
    }

    return chain;
}
```

执行过程：
```js
chain = Promise.resolve();
chain = chain.then(() => handlerA1());
```
1. 同步执行 Promise.resolve，创建一个 fulfilled promise p0。
2. 接着第一次循环执行到 chain.then()，then() 发现前面的 promise 已经 fulfilled，把 `() => handlerA()` 放到微任务队列（后面简写为 handlerA 这种形式）。
3. then 会返回一个新的 promise p1，但是这个 p1 还处于 pending 状态，因为 handlerA1 还没有执行。
4. 后续循环，handlerA2 注册在 p1 上面，接着 then() 继续创建 p2，handlerB1 注册在 p2，同理 handlerB2 注册在 p3。注册的意思是把一个函数交给 promise，让 promise 知道将来满足某个条件时应该执行这个函数。注册是建立关联，入队是安排执行。
    ```js
    chain = chain.then(() => handlerA2());
    chain = chain.then(() => handlerB1());
    chain = chain.then(() => handlerB2());
    ```
5. 同步执行 return chain，返回 p4，同步阶段执行完成。目前的情况是：微任务队列中只有 handlerA1，promise 在同步阶段就已经全部创建了：
    ```js
    let chain = Promise.resolve();              // 创建 P0

    chain = chain.then(() => handlerA1());      // 创建 P1
    chain = chain.then(() => handlerA2());      // 创建 P2
    chain = chain.then(() => handlerB1());      // 创建 P3
    chain = chain.then(() => handlerB2());      // 创建 P4，因为没有继续调用 P4.then()，所以没有给 P4 注册后续 callback
    ```
    - 创建 Promise：调用 .then() 时立即发生。
    - 执行 promise 的 callback：满足 promise 的执行条件后，才安排进入微任务队列。
    - promise 链是提前创建好的，但 callback 是逐个获得执行机会的。

6. 检查微任务队列里面的任务，执行 handlerA1，因为只有同步代码，那么就同步执行完成。
7. handlerA1 执行完成后，返回普通值，p1 fulfilled，js 引擎的 promise 规范算法把 handlerA2 放到微任务队列。
8. 检查检查微任务队列里面的任务，执行 handlerA2。
9. 最终全部执行完成：
    ```
    执行 handlerA1
        ↓
    handlerA1 返回普通值
        ↓
    P1 fulfilled
        ↓
    handlerA2 对应的回调进入微任务队列
        ↓
    执行 handlerA2
        ↓
    P2 fulfilled
        ↓
    handlerB1 对应的回调进入微任务队列
        ↓
    执行 handlerB1
        ↓
    P3 fulfilled
        ↓
    handlerB2 对应的回调进入微任务队列
        ↓
    执行 handlerB2
        ↓
    P4 fulfilled
    ```

逻辑相当于：
```js
Promise.resolve()
    .then(() => handlerA())
    .then(() => handlerB())
    .then(() => handlerC());
```

## 嵌套 await

```js
function delay(ms) {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

async function handlerA1() {
    console.log("A1 开始");

    await delay(1000);

    console.log("A1 完成");
}

async function handlerA2() {
    console.log("A2 开始");

    await delay(500);

    console.log("A2 完成");
}

await handerA1()
await handerA2()
```

1. 同步代码执行，创建 Promise 链，此时创建了三个 Promise，微任务队列里面只有 handlerA1：
    ```js
    let chain = Promise.resolve(); // P0，fulfilled

    chain = chain.then(() => handlerA1()); // P1，pending
    chain = chain.then(() => handlerA2()); // P2，pending
    ```
2. 微任务队列开始执行 handlerA1，先打印"A1 开始"，接着调用 delay，创建一个 pending promise D1。
    - await 得等待 D1 执行完成，因为这里 D1 需要等待 1000 ms 才能 resolve。
        - 这样 await 会暂停 handlerA1 执行。
        - js 会把「await 后面剩余的代码」与 D1 建立关联，类似于上面的讲的注册到 D1。等 D1 fulfilled 时，再把恢复执行的任务放进微任务队列。
    - 与之前的场景不一样，之前的 handler 都是同步代码，没有 await，所以函数直接就是同步执行完了。如果还有 promise 链，那么 handler 对应的 promise 也是立马 resolve 了，所以链可以接着执行下去。
    - 因为 handlerA1 还没有执行完成，那么自然后面的 handlerA2 也不能执行。
3. handlerA1 返回一个 pending Promise H1，H1 和 D1 是两个不同的 promise，H1 是 调用 `async function handlerA1()` 时，async 函数自身创建并返回的 Promise。
    - async 函数遇到 await 暂停时，不会一直占着当前微任务，而是返回一个尚未完成的 promise。
4. 回到调用 handlerA1 的代码：`chain = chain.then(() => handlerA1())`，`() => handlerA1()` 这里返回了 H1，并且 then 创建的 P1 会自动采用 H1 的最终状态。
    ```
    P0 fulfilled
        │
        ▼
    执行 handlerA1()
        │
        ├── 输出 A1 开始
        │
        ├── await delay(1000)
        │
        └── 返回 pending Promise H1
                │
                ▼
            P1 等待 H1 完成
                │
                ▼
            P1 仍然 pending
    ```
    这时候的 promise：
    | Promise | 状态 |
    | ---- | ---- |
    | D1（delay 返回） | pending |
    | H1（handlerA1 返回） | pending |
    | P1（第一个 then 返回） | pending |
    | P2（第二个 then 返回） | pending |
5. `chain = chain.then(() => handlerA1())` 外层 chain.then 的 callback 执行完毕。这里不是一个微任务一直挂着等待 1000ms，所以当前微任务已经执行完毕。
    ```
    handlerA1 暂停
        ↓
    返回 pending Promise H1
        ↓
    外层 then 的回调执行完毕
        ↓
    P1 继续等待 H1
        ↓
    当前微任务结束
    ```
6. 等待阶段：等待定时器到期，JS 可以继续处理其他任务，handlerA1 不占用执行线程。
7. 1000ms 到期后，Event Loop 会在适当的调度时机执行定时器 callback（宏任务阶段）。
    - 就会执行 `resolve()`：
        - 那么 D1 从 pending 变成 fulfilled
        - 把恢复执行的任务添加到微任务队列（前面注册过了）。
    - 定时器 callback return，自此定时器 callback 执行完毕。
8. Event Loop 执行微任务检查，执行恢复执行的任务，所以 handlerA1 继续执行，输出"A1 完成"。此时 handlerA1 执行完成，H1 变成 fulfilled，随后外层的 P1 也变成 fulfilled。
9. 接着 handlerA2 放入微任务队列，同理继续执行。

实际上逻辑就是：
```js
function handlerA1() {
    console.log("A1 开始");

    return delay(1000).then(() => {
        console.log("A1 完成");
    });
}

Promise.resolve()
    .then(() => handlerA1())
    .then(() => handlerA2());
```

## AgentSettled 处理 handler 的顺序
```ts
pi calls _emitAgentSettled():
    ① _isAgentRunActive = false  
    ② await runner.emit(agent_settled) 
```

runner.emit：
```ts
for (ext of extensions)
     for (handler of handlers)
       await handler(event, ctx)
```
比如这里有四个handler，当 emit 执行到 await handler()：
1. 第一个 handler 里面的同步代码片段会立刻执行，然后返回一个 promise。
2. await 会 suspend emit，启动下一个 handler 的那部分会被调度成微任务，等第一个 handler 返回的 promise resolve 之后再跑。
3. 当前同步代码执行完毕。此时事件循环会清空整个微任务队列，严格按 FIFO 顺序全部跑完，才会碰任何宏任务（定时器、IO、llm 调用都属于宏任务）。
4. 后续 handler 逻辑作为微任务执行，也就是按照如此逻辑接着处理后面三个 handler。
5. 微任务执行完之后，才到宏任务，所以这时候才开始执行 llm 的网络调用。

它们之间存在微任务边界，但不存在宏任务边界，定时器、模型调用这类逻辑，没法插到它们中间执行，也就是执行顺序是：A 开始 → A 结束 → B 开始 → B 结束 → C … → emit 结束。

```
agent_settled emit 开始（_isAgentRunActive 已置 false）

    A 的 handler 开始，以下同步执行完成：
    A 调 sendMessage("1")（不 await）
        isStreaming === false → triggerTurn → 调 _runAgentPrompt
            _isAgentRunActive = true       
            agent.prompt("1") 被调用
                → provider 被调，HTTP 请求发起（I/O 启动，返回未完成的 promise）
    A 的 handler 不等这些 promise
    A 的 handler 继续……return

    B 的 handler 开始（此刻 isStreaming === true，isIdle() === false），以下同步执行完成：
    B 调 sendMessage("2")（不 await）
        isStreaming === true → agent.followUp("2")  → "2" 入 followUp 队列
    B 的 handler 继续……return

    emit 结束
    （此刻：run-1 已启动但响应还没回来；"2" 在队列里）

    ── A 的 handler 返回之后，宏任务/微任务接管 ──
    [宏任务] 网络 I/O：LLM 响应回来
    [微任务] 编排 run-1："1" 的回合 → 工具调用 → turn_end
    [微任务] 内层循环本要停 → 到达 followUp 检查点
            → 排空 followUp 队列 → "2" 作为 run-1 内的新回合接上
            （仍在同一次 agent.prompt() 调用里，不是新 run）
    [微任务] "2" 的回合走完 → agent_end
    [微任务] 外层 while：_handlePostAgentRun() → hasQueuedMessages() === false → 退出
    [微任务] finally → _emitAgentSettled() → 第二次 agent_settled emit
 ```

## handler 里面不能 await
某个 handler 内部没有写 await，正常情况是这样的：
```js
A: onAgentSettled() {
        sendMessage("1")        // no await — returns immediately
        // more code
      }                          // A ends here
```

sendMessage 返回一个 promise，但没人去等待它，但是逻辑已经处理完成了：要发送的消息进入队列，_isAgentRunActive = true。其他一切（LLM 调用、工具调用等）发生在后面，在宏任务上，独立进行。

写了 await 就会变成这样：
```js
 A: async onAgentSettled() {
        await sendMessage("1")   // ← A now WAITS for the whole run to finish
        // "more code" runs MUCH later
      }
```

await 将 A 分成了两半：
- await 之前的一切：同步运行，然后 A 在此暂停。
- await 之后的一切：仅在等待的 promise resolves 之后运行——也就是说，在 run-1 完全结束后：LLM 调用、工具调用等全部完成。

pi 的 emit 循环卡在 await handler(A) 上，等 run-1 运行、结束后，pi 触发了一个新 的 agent_settled。而这个新的 settle 意味着第二次 emit 开始，而第一次 emit 仍在进行中：
```
emit #1 开始
    A 的前半部分运行 → 在 await 处暂停
        …… run-1 运行并结束 ……
    emit #2 开始（嵌套！）
        A 的处理器再次运行        ← A 在其第一次运行仍处于暂停状态时被重新进入
        B 的处理器运行             ← B 的第一次运行
        C 的处理器运行
    emit #2 结束
        …… 只有现在 A 的 await 才 resolve ……
    A 的后半部分运行              ← A 的第一次运行，继续
    A 结束（第一次执行）
    emit #1 恢复：B 再次运行     ← B 的第二次运行
    C 再次运行
emit #1 结束
```

执行顺序则变成了：：A, A, B, C, A, B, C。第一个 A 在 run-1 之前看到了“空闲 (idle)”；在 run-1 结束后的第二个 A 可能再次看到“空闲”，从而 A 发送了两次请求。


# 旧方案

holdUntil 是 globalThis 上的一个时间戳，由 hold(ms) 写入：
```ts
hold(ms)  →  holdUntil = max(holdUntil, Date.now() + ms)
alive()   →  Date.now() < holdUntil
```

定义四个插件：
| Plugin         | Lease | maxSends |
|----------------|-------|----------|
| V verification | 20s   | 2        |
| G goal-mode    | 30s   | 2        |
| W watchdog     | 60s   | 3        |
| K kitmux       | —     | —        |

run-1 结束后，触发 agent_settled，T0时间，插件的触发逻辑如下：
```
microtasks(one MS chain inside the emit):

T0  [MS] run-1 ends → pi calls _emitAgentSettled():
        ① _isAgentRunActive = false      (sync, before anyone is told)
        ② await runner.emit(agent_settled)   ← this is where V, G, W, K handlers run

T0  [MS] V.onAgentSettled (同步执行, 没有 await，后面的插件都是这样):
            isIdle() = true, queue empty
            owes work? YES (files unverified)
            → send fire-and-forget
                [MS, sync slice] queue push + _isAgentRunActive = true
                (the LLM call itself happens LATER, on MT/MS — V is not waiting)
            hold(20s) → holdUntil = T0+20s
            schedule [MT] wake-timer @ T0+20s
            return

T0  [MS] G.onAgentSettled:
            isIdle() = FALSE  ← V's send already started run-2
            → do NOT send (defer)
            hold(30s) → holdUntil = max(T0+20s, T0+30s) = T0+30s
            schedule [MT] wake-timer @ T0+30s
            return

T0  [MS] W.onAgentSettled:
            isIdle() = FALSE → do NOT send
            hold(60s) → holdUntil = max(T0+30s, T0+60s) = T0+60s
            schedule [MT] wake-timer @ T0+60s
            return

T0  [MS] K.onAgentSettled: read-only, alive() = true.  →  虽然这一轮 settle 了，但还有插件想继续，不能显示 ✅
        [MS] runner.emit done. run-2 (V's verification) is now active.
```

时间来到：T0 ~ T0+45s 区间内的某一刻，run-2 (V's verification) 正在运行。

run-2 的大模型请求与工具调用是宏任务/微任务的混合。在此过程中，即使某个运行处于活跃状态，时钟也会继续推进，定时器会触发：


 ```
T0+20s  [MT] V's wake-timer fires (V's own deadline).
            V re-checks: isIdle() = FALSE (run-2 still going)
            → V does NOTHING. Its lease timestamp just expired;
              V will re-decide at the next settle.

T0+30s  [MT] G's wake-timer fires.
          isIdle() = FALSE → G does nothing. Its lease expired.

T0+45s  [MT] run-2 ends.
 ```

时间来到 T0+45s，run-2 已经结束了，也就是验证的任务结束了，触发 agent_settled 事件。

这里假设验证结果回来之后，agent 又修改了内容，又需要再次触发验证

```
T0+45s  [MS] _emitAgentSettled: _isAgentRunActive = false
        [MS] V.onAgentSettled:
            isIdle() = true, queue empty
            owes work? YES still (model didn't verify)
            sent once, maxSends=2 → send 2nd time, fire-and-forget
                [MS, sync slice] queue push + _isAgentRunActive = true
            hold(20s) → holdUntil = max(T0+60s, T0+65s) = T0+65s   ← RENEWAL, pushes the shared clock
            schedule [MT] wake-timer @ T0+65s
            return

T0+45s  [MS] G.onAgentSettled:
            isIdle() = FALSE (V's send started run-3) → do NOT send
            still owes → RENEW: hold(30s) → holdUntil = max(T0+65s, T0+75s) = T0+75s
            schedule [MT] wake-timer @ T0+75s
            return

T0+45s  [MS] W.onAgentSettled:
            isIdle() = FALSE → do NOT send
            lease still alive (T0+60s) → keep, no change
            return

T0+45s  [MS] K: alive() = true (holdUntil = T0+75s).
 ```

时间来到 T0+75s，run-3 已经结束了：
```
T0+70s  [MS] V.onAgentSettled:
            V has sent twice (maxSends=2) → V does NOT send again.
            V drops its lease (no re-hold). holdUntil stays T0+75s (取最大的，所以是 G 设置的时间).
            return

T0+70s  [MS] G.onAgentSettled:
            isIdle() = true, queue empty
            owes work? YES (still no verdict)
            G has NOT sent yet (it kept getting blocked by V's sends)
            → send NOW, fire-and-forget → run-4 starts, _isAgentRunActive = true
            hold(30s) → holdUntil = max(T0+75s, T0+100s) = T0+100s
            schedule [MT] wake-timer @ T0+100s
            return

T0+70s  [MS] W.onAgentSettled:
            isIdle() = FALSE (run-4) → skip send
            W's lease expired at T0+60s; W still wants to escalate if things stall
            → RENEW: hold(60s) → holdUntil = max(T0+100s, T0+130s) = T0+130s
            schedule [MT] wake-timer @ T0+130s
            return

T0+70s  [MS] K: alive() = true (holdUntil = T0+130s).
 ```

---

实际上不要 holdutil 也行，a插件触发了工作了，后面的插件都不能干活了，但是a干完了，又触发了settled，那么就可以轮到下一个插件工作了，根本没有计时器的事情。

怎么确定插件的先后顺序？比如网络正常的时候，自然不需要 watchdog，可能得放在后面，但是网络出问题了呢？比如 verification 发送之后挂了，然后这时候 watchdog 介入，但是现在在 setting.json 里面通过排序来决定插件的触发顺序，只能 verification 和 goal 都发完了之后，watchdog 才能介入，所以最终有没有完成任务，verification 和 goal 检查不了了。因为在 v 和 g 都花费完重试额度之后，然后在 w 的消息之后，ai 说做完了，但是有没有真的做完了，不知道，比如 v 和 g 可能都有什么文件检测之类的机制，但是现在检测不了了。

然后 watchdog 怎么和各个插件协调，都是又能保证各个插件能单独安装，不依赖别的插件，同时又得优雅的实现，符合软件工程，方便维护。

ai 给出的方法是通过事件将 verification 和 goalmode 连接起来，比如通过 done-query 事件，v和g插件提前发送事件说最终要检查这两个才行，保证v和g重试额度完了也能继续检查。然后通过动态 import 判断某个在不在，然后在代码里面决定触发顺序，来解决插件单独安装的问题。我觉得这两个又耦合回去了。

让 ai 搜索了一下，这种动态反向 import 是不可取的，所以问题实际上是现在的 Pi Coding Agent 缺少一个 hook，是不是能停止了，并且这个 hook 是 agent_settled 取代不来的？也就是说停止之前发一个 hook，由插件决定能不能停止，现在 agent_settled 实际上是停止后发的，不是停止之前发的。这个 hook claude code 是有的，并且设置了只能调用 8 次，避免一直死循环。

# agent_before_settle

叫 ai 联网搜索了一下，发现 Pi Coding Agent 0.87.0 多了一个 agent_before_settle hook：
- agent_before_settle：Agent 即将结束，但 Extension 仍然有机会介入。
- agent_settled：Agent 已经彻底结束，适合做通知、状态同步和资源收尾。

这个 hook handler 得返回 entries 和 continue。

continue：是否再执行一次模型请求。

截止到 0.87.1 版本，支持这些 entries：
 | 类型 | 作用 |
| ---- | ---- |
| custom | 保存 Extension 自定义数据 |
| custom_message | 向对话上下文追加自定义消息 |
| context_edit | 修改模型使用的历史上下文，不直接改写原始历史 |
| compaction | 追加压缩记录，改变后续上下文 |

例如：
```
{
    type: "custom_message",
    customType: "final-review",
    content: "请检查最终代码变更，并运行相关测试。",
    display: false
}
```

它会产生一条隐藏的自定义消息：

- display: false：不在普通对话展示中显示。
- content：消息内容仍然可以进入模型上下文。
- customType：用于识别和区分不同 Extension 的自定义消息。

因此，它非常适合做自动化工作流中的内部指令注入。

---

对于有多个 agent_before_settle hook handler：
- 后执行的 Handler 可以看到前面 Handler 提出的 entries。
- continue 也可以被后面的 Handler 覆盖；不返回该字段则保留之前的决定。
- 单个 Handler 报错会被记录，其他 Handler 仍然可以继续执行。

---
更新后的流程图：
```
run（_runAgentPrompt 一次调用）
│
│  ★ 函数第一行：_isAgentRunActive = true          ← 唯一置 true 处，此后全程保持 true
│
│  首次：先轮询一遍 steering 队列（用户可能在 run 开始前已插话）
│         非空 → 默认取一条 → 赋值给 pendingMessages
│
├─ 外层 while(true)                                ← 「run 还要不要继续」的循环
│     hasMoreToolCalls = true                      ← 保证首轮执行
│  │
│  └─ 内层 while (hasMoreToolCalls || pendingMessages 非空)   ← turn 循环
│      │
│      │  prepareNextTurn(lastCompletedTurn)       ← 首轮 lastCompletedTurn 为 undefined，直接跳过
│      │    ├─ 作用对象 = 上一个「已完成」的 turn（它的 message + toolResults + context）
│      │    └─ 压缩检查：context 满了就 auto-compaction（可能耗时很久）
│      │         └─ 结束后再轮询一次 steering（压缩期间插进来的话）→ 取一条 → pendingMessages
│      │
│      │  触发 turn_start 事件
│      │
│      │  ── 一个 turn ──────────────────────────────
│      │  pendingMessages 逐条移入 currentContext.messages（每条先发一对 message_start / message_end）
│      │    → pendingMessages = []
│      │
│      │  streamAssistantResponse：一次 LLM 请求，解析返回体：
│      │    ├─ error / aborted → turn_end → agent_end → 整个 run 直接 return
│      │    ├─ 工具调用（一次可返回多个）→ executeToolCalls → 结果入 context
│      │    │     hasMoreToolCalls = !terminate
│      │    │      ← terminate 由工具 execute() 返回的结果（一般都是返回 true，代表继续接着执行）、beforeToolCall / afterToolCall hook 设置
│      │    │         ← 整批每个结果都置 true 才生效（ESC 走的是 abort，另一条路径）
│      │    └─ 纯文本 → 就是产出，hasMoreToolCalls = false
│      │
│      │  触发 turn_end 事件（0.87.1 起可以监听这个事件，然后可以新加 entries，继续跑新一轮 turn，适用于关注每一条回复，而不是最终结果）
│      │  shouldStopAfterTurn hook？→ agent_end → return
│      │
│      │  轮询 steering 队列：
│      │    非空 → 取一条 → pendingMessages（作为下一 turn 的输入，内层条件成立）
│      │    空   → 是否还有下一 turn 由 hasMoreToolCalls 决定
│      └──────────────────────────────────────────────
│      内层条件成立（模型还要工具 / 有 steering 插话）→ 又一个 turn
│
│   内层退出（没工具了，也没插话）=「agent 本来要停」
│   检查 followUp 队列：
│   ├─ 非空 → 取一条 → pendingMessages
│   │        → continue 回到内层 = 同一个 run 的下一个 turn
│   └─ 空 → break → 触发 agent_end 事件（带本次 run 的全部 newMessages）
│
├─ 善后循环：while (!abortRequested)，依次判断、条件处理即返回 true
│   │
│   ├─ ① _handlePostAgentRun()：
│   │    ├─ 重试检查（网络错误 → willRetry）
│   │    ├─ 压缩检查（_checkCompaction → 压缩后继续）
│   │    └─ 队列检查（agent_end handler 又塞了 followUp？）
│   │         任一命中 → agent.continue() → 重跑一遍上面的外层循环
│   │
│   ├─ ② ① 为 false → _runBeforeSettleBoundary()        ★ 0.87.1 新增
│   │    ├─ 没注册 agent_before_settle handler → 退化为普通队列检查（不发事件）
│   │    ├─ 有 handler → 发出 agent_before_settle 事件（带 outcome: completed / error / aborted）
│   │    │     handler 可补写 entries / 塞消息，返回 continue: true 保证还有一次 provider 请求
│   │    ├─ 返回 true（handler 要继续 / 队列非空）→ agent.continue() → 重跑一遍上面的外层循环
│   │    └─ 返回 false → break
│   │
│   └─ ※ 期间任何时候收到 abort 请求 → 直接 break，跳过 ②，进 finally
│
└─ break 出善后循环 → finally → _emitAgentSettled()
        ├─ ★ _isAgentRunActive = false                ← 唯一置 false 处
        └─ 发出 agent_settled 事件（handler 里读 isIdle() → 已是 true）
            走到这里 = 确认不会再有重试 / 压缩 / 队列续跑 / before_settle 续跑
```

# 新方案

升级到 Pi Coding Agent 0.87.0 以上，使用 agent_before_settle 事件。

首先需要在 settings.json 固定一下插件的顺序，从而决定 handler 的触发顺序，比如先 verification 再 goal mode 最后 watchdog。

然后每个插件都监听 agent_before_settle，如果前一个插件触发了continue了，那么后面的插件直接跳过，这样就能只执行一个校验。

比如 verification 触发一个对话之后，跑完，然后又来到 agent_before_settle，这时候 verification 又可以检测一下，假如通过，这时候就可以 goal mode 检查了，就可以如此检查下去了，直到最后都满足条件。

这个的好处是按顺序执行，而 agent_settled 并不是，所以需要很多东西得协调，其实 agent_settled 也可以实现类似的效果，因为 agent_settled 也是串行按照插件顺序触发，可以设置一个变量，前面的触发了后面检查一下变量就不触发了，也可以解决这个问题。（前面没有想到这个东西。。。）

但是对于 pi-kitmux 来说，则需要实时调用 isIdle() 计算状态，如果使用 agent_settled，可能会出现先完成再继续的情况，所以 agent_before_settle 这个事件正好。

## watchdog

注册在最后一个插件，所以在最后触发，如果前面的插件返回了 continue:true，那么 watchdog 直接跳过，反之执行 watchdog 的流程，同样需要保留现在的回合制，因为要回收消息，避免污染上下文。

watchdog 在 agent_before_settle 最多触发 8 次，避免一直循环下去，因为每次触发，都会重新走一次 agent_before_settle handler 的检查，会再次遍历一次所有的 handler，有些 handler 会重新判断是否满足条件，如果没有满足的话则会继续触发发送消息，叫 llm 重新执行某个任务，所以这种循环最多8次，避免一直循环下去。

## run-limit

因为这个不能统计 verification subagent 和 watchdog 回合的耗时，对于前者，是通过识别 agent 调用的 tmux 命令来跳过，后者则是通过 watchdog 插入的 custom message 来判断。

这两个都得字符串判断，所以得引用一个第三方，字符串的来源从这个第三方包里面拿，这样改动字符串的话，就不用改代码了。

## pi-retry 与 watchdog

默认开启 pi-retry，可选开启 watchdog，如果开启了 watchdog，两者必定不能冲突。

- pi-retry 负责重试，watchdog 负责任务完成状态检查。
- pi-retry 重试期间，watchdog 不会启动倒计时，也不会消耗次数。

| 场景说明 | pi-retry | 看门狗（已开启时） |
| ---- | ---- | ---- |
| 正常、可用的响应 | 无需恢复 | 检查是否还有未完成工作 |
| 连接错误或服务商临时错误 | 在配额范围内重试 | 等待 |
| 显式输出长度终止 | 继续输出响应 | 等待 |
| 空响应 | 尝试执行恢复操作 | 等待 |
| 恢复成功 | 交还控制权 | 校验最终响应 |
| 重试配额耗尽或出现永久性错误 | 停止并上报失败 | 遵从该终止状态 |
| 用户取消 | 终止恢复流程 | 不再发送后续内容 |

看门狗默认处于关闭状态。当你希望会话持续检测未完成任务时，可以手动开启。开启后，标准流程为：
```
Model run → pi-retry finishes recovery → watchdog checks
                                            │
                            ┌─────────────────┴──────────────┐
                        Finished                       Work remains
                            │                               │
                        Stop                         Model run
                                                            │
                                                    pi-retry again
 ```

watchdog 的检测本身也是一次模型调用。如果该检测遇到传输错误，优先由 pi-retry 执行恢复。watchdog 会维持当前 decision 窗口，直到恢复流程结束；不能把中间某次失败尝试当作最终结果。

实现：
当 Pi Coding Agent 请求错误的时候，Pi 会把错误信息作为 assistant message 保存下来，然后触发 agent_end，此时 pi-retry 就会介入重试，但是此时 pi-retry 只是等待了重试前需要等待的时间，并不触发模型调用，agent_end handler 会执行下面的操作：
- 会对最新一条 assistant message 分类，比如是错误、返回空等。
- 发出 pi-retry:started 事件。
- 等待，比如退避式重试（backoff）会在重试前等待，（2秒 → 4秒 → 8秒……）。
- 设置内部标记，例如“重试已就绪”，然后返回。该阶段不会入队消息，也不会发起请求。

然后到 agent_before_settle handler，pi-retry 见到能重试的标识，并且检测最新一条 assistant message 是不是还是 agent_end handler 判断的那一条，如果都满足，返回：

```
{
    entries: [{ type: "context_edit", targetId, replacement: null }], // 去除失败的那一行，仅对下一次模型请求隐藏这条记录
    continue: true,                                                   // 重新跑一次调用
}
```

watchdog 一是见到已经设置了 continue:true 就返回了，二是还会判断最新的 assistant message，如果还是失败的，那么代表 pi-retry 重试过了或者是重试还是不成功，watchdog 此时不会触发，因为 watchdog 的作用仅仅是判断这样的场景：模型返回成功，但是被截断了，因为截断的文本会重新带入到上下文发送给 llm，llm 看到截断了自然说没有完成。

但是这里 watchdog 不会引入跟 pi-retry 一样的判断错误代码，因为 watchdog 只需要白名单判断就行了，什么时候算是正常的消息：
```ts
const USABLE = new Set(["stop", "toolUse"]);
```

---

```json
{
    "packages": [
        "https://github.com/monotykamary/pi-retry",
        "../../Projects/pi-kit/packages/watchdog"
    ],
    "piRetry": {
        "messageFreeRetries": true
    }
}
```

关于 pi-retry 的messageFreeRetries
- false：在 agent_end handler 退避等待结束之后，会注入一条隐藏的消息（display: false、triggerTurn: true），流程如下：
    ```
    failed response
        │
        ▼
    agent_end ── pi-retry starts a DETACHED loop (fire-and-forget, not awaited)
        │          the loop: wait for idle → yield → sleep (backoff) → later send hidden message
        ▼
    _handlePostAgentRun returns "no continuation"
        (native retry was suppressed by pi-retry, queue is empty)
        │
        ▼
    agent_before_settle ── nobody books a continuation
        │                    watchdog sees the failed raw row, yields
        ▼
    run SETTLES → agent_settled fires          ← the spell is over
        │
        ... backoff still sleeping outside ...
        │
        ▼
    hidden message lands (triggerTurn: true) → a BRAND-NEW run starts
        │
        ▼
    that new run eventually ends and hits agent_before_settle again
    ```
    - 这时候又回到上文提到的问题，触发了 agent_settled，但是还不是真的agent_settled，因为下一轮要重试。比如 tmux 的 PI_WATCHDOG_ON_STOP 会出问题。
- true：就是上文说的逻辑，在 agent_end 完成 backoff 的等待，然后在 agent_before_settle 返回 continue:true，自然没有 agent_settled，流程变成：
    ```text
   failed response
      │
      ▼
   agent_end ── pi-retry AWAITS the backoff inside the handler
      │          (pi blocks here; nothing settles)
      ▼
   agent_before_settle ── pi-retry: context_edit + continue: true
      │
      ▼
   same spell continues → new provider request → ...
      │
      ... only when a usable response finally arrives does the spell agent settle
    ```

---

如果没安装 pi-retry，那么就降级回默认的 watchdog 的逻辑，如果前面的 agent_before_settle handler 没发 continue:true，那么 watchdog 就会接着发消息，不用判断什么东西。

方法是通过一个配置项去管理，这个配置项统一放到一个文件里面，就是pi-kit里面的插件共享，虽然pi-kit每个插件都能单独安装，但是配置文件是共享的，如果设置了某个功能，但是没安装插件，自然跳过不会生效，这样也方便管理。

```ts
"onError": "nudge" | "stop"
```

下面说明下三种情况的配置：
- 只开启 pi-retry，配置没生效，因为 watchdog 没有安装
- 两个都开启，onError 设置为 stop：
  ```json
    {
      "packages": ["https://github.com/monotykamary/pi-retry", ".../packages/watchdog"],
      "piRetry": { "messageFreeRetries": true },
      "piKit": { "watchdog": { "onError": "stop" } }
    }
  ```
  - pi-retry 发出 continue:true，watchdog 跳过，不执行核心 nudge 逻辑
  - 不是 USABLE row，且没有 continue:true，代表 pi-retry 重试次数达到上限，或者是永久性失败，watchdog 只是显示通知，没有执行核心 nudge 逻辑。
  - USABLE row：watchdog 执行核心 nudge 逻辑。
  - 如果是打算用 watchdog 来处理回复截断，用这个配置就行了，因为回复截断就是 USABLE row，它不是错误，只是没有返回完整，那么执行能执行 watchdog 的核心 nudge 逻辑。
- 只开启 watchdog，且 onError 设置为 nudge：
    ```json
      { "piKit": { "watchdog": { "onError": "nudge" } } }
    ```
    - 这个是默认策略，不用配置也是这个策略。
    - 不是 USABLE row：pi 自带的重试策略执行完成之后，还是失败，执行 watchdog 核心的 nudge 逻辑。
    - USABLE row：和上述一样。


## tmux-subagent 与 watchdog

因为之前 subagent 依赖了 watchdog 的 onStop 来退出，现在可能会不开启 watchdog。

如果开启了 watchdog，不管有没有 pi-retry，都使用 watchdog 的 onStop，这点和上面的 【pi-retry 和 watchdog】章节一致：

也就是两个都开启的情况下，watchdog 依旧正常运行，只不过行为稍微规范一点，也就是得配置 onError。
- stop：此时 subagent 依旧走 onStop 退出，但是没有结果，因为用户设置了 stop，是承认 pi-retry 能捕捉所有错误，但是错误重试都失败了，watchdog 再重试也没有什么意义。
- nudge：watchdog 会 nudge，走 nudge 核心逻辑后 onStop 退出。

如果没有开启 watchdog，那么就依靠 agent_settled 状态来标记：
- result.md 内容不为空，则标记成功并关闭 subagent。
- 没有 result.md，则标记失败并关闭。

这里有一个问题就是，agent 还没有写完结论，就停止了，那么这时候的 result.md 也是只有一半，这也算是回复截断的问题，只能开 watchdog。

对于没有 result.md，这个不增加额外干预，因为 pi-retry 或者是 pi 原生重试都已经试过了，额外干预不如引入 pi-retry，或者是提高重试次数。

---

用户按下 esc 是否算退出？这个是不算的，很多时候使用交互性 tmux 是为了能够方便介入，使用 esc 打断并重新发送指令，我建议是监听 ctrl + d 算退出。