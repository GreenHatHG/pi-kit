jiti是什么：
- jiti: A popular, zero-dependency Node.js runtime tool by UnJS that lets you run TypeScript and ES modules directly without compiling them first (powering frameworks like Nuxt and Tailwind CSS).
    - ES modules(ESM): https://www.w3schools.com/nodejs/nodejs_modules_esm.asp
- it's just a file loader ("loader" = the thing that runs when some code says import "./state.ts" and hands back the module). 返回 import 的模块展开后 js 代码。

为什么 pi 要用 jiti：
- Your extension is a TypeScript file. Node.js cannot import() a .ts file directly (it only runs JavaScript). jiti is a library that solves this: it's a loader that reads TypeScript, compiles it on the fly in memory, and gives you the module back — no build step, no temp files.
- makes sure the extension's imports (typebox, pi itself) resolve correctly no matter whether pi is running as a compiled binary, from TypeScript source, or from a normal JS install.
- 兼容性：pi 不能要求用户装最新 Node；jiti 在任何 Node 版本都能运行。
- 缓存：代码动态加载，扩展一改代码，使用 `/reload` 就能重新加载，或者是 `/new` 创建新对话的时候也能加载新代码等等。Node 没有这个机制。
- 历史：jiti 在 Node 原生支持 TS 之前就是成熟方案

怎么跑 TS：
- 能直接跑 TS 的 runtime：Node 22.6 加了 --experimental-strip-types，Node 23.6 / 22.12+ 开始默认开启，另外还有一些额外的限制；Deno、Bun 一开始就原生支持 TS
- 提前编译：tsc 或者别的工具生成 js 代码，然后用 Node 运行，得有 build 步骤
- 运行时转换：在 Node 加载文件的时候直接把 TS 转为 JS，然后直接执行，没有 build，jiti 属于这一类

watchdog 的缓存问题：
-  Normally, a loader keeps a cache. If file A and file B both import state.ts, they both get the same copy. One copy = shared variables. That's how modules normally share state.
- But pi loads extensions with moduleCache: false — no cache. So the same state.ts can be loaded more than once into the same process (extension reload, a second import path, a rebuilt factory). Each load makes a fresh copy.
