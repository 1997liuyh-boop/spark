import { Command } from "commander";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// 读取 package.json 获取版本和描述
// 编译后 dist/command.js → package.json 在 ../package.json
const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(resolve(__dirname, "../package.json"), "utf-8")
);

export const program = new Command();

program
  .name("spark")
  .description(pkg.description || "Spark AI Agent CLI")
  .version(pkg.version, "-v, --version", "输出当前版本号");

program
  // isDefault: 不带任何子命令时（如 `spark` / `pnpm dev`）默认进入聊天
  .command("chat", { isDefault: true })
  .description("启动 AI Agent 对话（支持多轮记忆，不带子命令时为默认命令）")
  .option("-t, --thread <id>", "会话线程 ID，相同 ID 续接历史", "default-session")
  .action(async (options: { thread: string }) => {
    // 延迟导入，避免启动时加载 AI 依赖
    const { runAgentStream } = await import("./agent/agent.js");
    await startChat(runAgentStream, options.thread);
  });

program
  .command("greet <name>")
  .description("向指定用户打招呼")
  .action((name: string) => {
    console.log(`Hello, ${name}! Welcome to Spark.`);
  });

/**
 * 交互式聊天循环
 * @param runAgentStream - agent 流式运行函数
 * @param threadId - 会话线程 ID，相同 ID 自动续接 checkpointer 中的历史
 */
async function startChat(
  runAgentStream: (msg: string, onToken: (t: string) => void, threadId: string, abortSignal?: AbortSignal) => Promise<string>,
  threadId: string = "default-session",
): Promise<void> {
  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  // 启用 readline 的 keypress 事件，允许我们在 AI 回复时监听按键
  readline.emitKeypressEvents(process.stdin);

  // stdin 结束（管道输入读完 / Ctrl+D）后 readline 会 close，
  // 此时再调 readline 提问会抛 ERR_USE_AFTER_CLOSE，所以用 null 表示"没有更多输入"
  let closed = false;
  let pendingResolve: ((value: string | null) => void) | null = null;

  // ─── 多行粘贴支持 ───
  // readline 按行触发 line 事件，粘贴一段多行代码会一次性触发多个 line，
  // 若每行各发一次，模型只会看到第一行（比如只看到 "/**"）。
  // 粘贴时各行在几毫秒内连续到达，而手动输入时两次回车的间隔远大于该窗口，
  // 因此在最后一行之后等待一个静默窗口再合并成一条消息。
  const PASTE_JOIN_WINDOW_MS = 75;
  let lineBuffer: string[] = [];
  let flushTimer: NodeJS.Timeout | null = null;

  function cancelFlushTimer(): void {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
  }

  function flushLines(): void {
    cancelFlushTimer();
    // 没有人在等输入（例如 AI 回复期间输入的行）就先留在缓冲区，下一轮再取
    if (!pendingResolve || lineBuffer.length === 0) return;

    // 终端粘贴的最后一行通常不带换行，readline 不会为它触发 line 事件，
    // 而是留在编辑缓冲 rl.line 里。不取走它这一行就会丢，
    // 并且会在下次 rl.prompt() 重绘时出现在 "You: " 后面（看起来像用户输入了它）。
    // 这里模拟一次回车让 readline 按正常方式提交它：只输出 "\r\n"，
    // 不会像 Ctrl+U 那样重绘并擦掉屏幕上已显示的粘贴内容。
    if (!closed && rl.line) {
      rl.write(null, { name: "return" }); // 同步触发 line 事件 → 进入 lineBuffer
      cancelFlushTimer(); // 上面那次 line 事件又设了定时器，这里清掉
    }

    const text = lineBuffer.join("\n");
    lineBuffer = [];
    const resolvePending = pendingResolve;
    pendingResolve = null;
    resolvePending(text);
  }

  rl.on("line", (line: string) => {
    lineBuffer.push(line);
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(flushLines, PASTE_JOIN_WINDOW_MS);
  });

  rl.on("close", () => {
    closed = true;
    // stdin 结束前缓冲区可能还有未提交的行，先交出去，避免丢输入
    if (pendingResolve && lineBuffer.length > 0) {
      flushLines();
      return;
    }
    const resolvePending = pendingResolve;
    pendingResolve = null;
    resolvePending?.(null);
  });

  function prompt(question: string): Promise<string | null> {
    if (closed) {
      // 已关闭就不要再操作 readline，但缓冲区里剩下的输入仍要交出去
      if (lineBuffer.length === 0) return Promise.resolve(null);
      const remaining = lineBuffer.join("\n");
      lineBuffer = [];
      return Promise.resolve(remaining);
    }
    return new Promise((resolve) => {
      pendingResolve = resolve;
      rl.setPrompt(question);
      rl.prompt();
      // 上一轮 AI 回复期间输入的行可能已在缓冲区里
      if (lineBuffer.length > 0 && !flushTimer) flushLines();
    });
  }

  async function chat(userInput: string): Promise<void> {
    const abortController = new AbortController();
    let cancelled = false;

    rl.pause();

    if (process.stdin.isTTY) {
      // ─── TTY 模式（真实终端）───
      // 使用 setRawMode + keypress 事件直接捕获 ESC
      const wasRaw = process.stdin.isRaw;
      process.stdin.setRawMode(true);
      process.stdin.resume();

      const onKeyPress = (str: string, key: any) => {
        if (key.name === "escape" || (str && str.charCodeAt(0) === 27)) {
          cancelled = true;
          abortController.abort();
        }
      };

      process.stdin.on("keypress", onKeyPress);

      try {
        process.stdout.write("\nAI: ");
        await runAgentStream(
          userInput,
          (token: string) => { if (!cancelled) process.stdout.write(token); },
          threadId,
          abortController.signal,
        );
      } catch (err) {
        if (!cancelled && (err as Error).name !== "AbortError") throw err;
      } finally {
        process.stdin.removeListener("keypress", onKeyPress);
        process.stdin.setRawMode(wasRaw ?? false);
        process.stdin.pause();
      }
    } else {
      // ─── 非 TTY（管道模式）───
      // 使用 data 事件直接检测 ESC 字节
      const onData = (chunk: Buffer) => {
        if (chunk[0] === 0x1b) {
          cancelled = true;
          abortController.abort();
        }
      };
      process.stdin.on("data", onData);
      process.stdin.resume();

      try {
        process.stdout.write("\nAI: ");
        await runAgentStream(
          userInput,
          (token: string) => { if (!cancelled) process.stdout.write(token); },
          threadId,
          abortController.signal,
        );
      } catch (err) {
        if (!cancelled && (err as Error).name !== "AbortError") throw err;
      } finally {
        process.stdin.removeListener("data", onData);
      }
    }

    if (cancelled) {
      process.stdout.write("\n\n⚠ Request cancelled by user (ESC)\n");
    } else {
      process.stdout.write("\n\n");
    }

    rl.resume();
  }

  console.log(`=== Spark Agent 聊天控制台 (thread: ${threadId}) ===`);
  console.log('输入 "exit" 退出 | 按 ESC 取消 AI 回复\n');

  while (true) {
    const userInput = await prompt("You: ");

    // stdin 已结束，正常收尾而不是抛异常
    if (userInput === null) {
      console.log("\n再见！");
      break;
    }

    // trim 同时会去掉 PowerShell 管道输入首行可能带的 BOM(﻿)
    const input = userInput.trim();

    if (!input) continue;
    if (input.toLowerCase() === "exit") {
      console.log("再见！");
      rl.close();
      break;
    }

    try {
      await chat(input);
    } catch (err) {
      console.error("请求出错:", (err as Error).message);
    }
  }
}
