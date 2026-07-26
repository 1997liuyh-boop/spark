import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

const execFileAsync = promisify(execFile);

/** 默认执行超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 10_000;
/** 允许的最大执行超时（毫秒） */
export const MAX_TIMEOUT_MS = 60_000;
/** 返回给 AI 的单个输出流最大字符数，超出部分截断 */
export const MAX_OUTPUT_CHARS = 10_000;

const MAX_BUFFER_BYTES = 1024 * 1024;

/**
 * 前置代码（固定占 1 行）
 * 脚本以 ES module 运行，注入 require / __filename / __dirname，
 * 这样 AI 写的代码既能用 require，也能用 import 和顶层 await。
 */
const PRELUDE =
    'import { createRequire as __sparkCreateRequire } from "node:module"; ' +
    'import { fileURLToPath as __sparkFileURLToPath } from "node:url"; ' +
    'import { dirname as __sparkDirname } from "node:path"; ' +
    "const require = __sparkCreateRequire(import.meta.url); " +
    "const __filename = __sparkFileURLToPath(import.meta.url); " +
    "const __dirname = __sparkDirname(__filename);\n";

const PRELUDE_LINE_COUNT = 1;

type ExecFailure = Error & {
    code?: number | string;
    killed?: boolean;
    signal?: NodeJS.Signals | null;
    stdout?: string;
    stderr?: string;
};

/** 本机没有 Node.js（或不在 PATH 中）时给 AI 的提示 */
export function nodeMissingMessage(nodeCommand: string): string {
    return [
        `Error: Node.js is not available - failed to spawn "${nodeCommand}".`,
        "Node.js does not seem to be installed on this machine, or it is not in the PATH.",
        "Tell the user to install Node.js (https://nodejs.org) and make sure it is on the PATH, then retry.",
    ].join("\n");
}

/**
 * 把临时脚本路径还原成 code.js，并把行号减去前置代码占用的行数，
 * 让报错里的位置和 AI 写的代码一致。
 */
function normalizeOutput(text: string): string {
    return text
        .replace(
            /(?:file:\/\/)?\S*script\.mjs:(\d+)/g,
            (_match, line: string) =>
                `code.js:${Math.max(Number(line) - PRELUDE_LINE_COUNT, 1)}`,
        )
        .replace(/(?:file:\/\/)?\S*script\.mjs/g, "code.js");
}

function truncate(text: string): string {
    if (text.length <= MAX_OUTPUT_CHARS) return text;
    const rest = text.length - MAX_OUTPUT_CHARS;
    return `${text.slice(0, MAX_OUTPUT_CHARS)}\n... [output truncated, ${rest} more characters]`;
}

function section(title: string, body: string): string {
    const normalized = normalizeOutput(body ?? "");
    const content = normalized.trim().length ? truncate(normalized) : "(empty)";
    return `--- ${title} ---\n${content}`;
}

export interface CreateRunJsToolOptions {
    /** 执行代码所用的 node 命令，默认从 PATH 查找 "node" */
    nodeCommand?: string;
}

/**
 * 创建执行 JavaScript 代码的工具（可注入 node 命令，便于测试）
 */
export function createRunJsTool({
    nodeCommand = "node",
}: CreateRunJsToolOptions = {}) {
    return tool(
        async ({ code, timeoutMs }) => {
            const timeout = Math.min(
                Math.max(timeoutMs ?? DEFAULT_TIMEOUT_MS, 1),
                MAX_TIMEOUT_MS,
            );

            let dir: string | undefined;

            try {
                dir = await mkdtemp(join(tmpdir(), "spark-run-js-"));
                const scriptFile = join(dir, "script.mjs");
                await writeFile(scriptFile, PRELUDE + code, "utf-8");

                try {
                    const { stdout, stderr } = await execFileAsync(
                        nodeCommand,
                        [scriptFile],
                        {
                            cwd: process.cwd(),
                            timeout,
                            maxBuffer: MAX_BUFFER_BYTES,
                            windowsHide: true,
                        },
                    );

                    return [
                        "Execution succeeded (exit code 0).",
                        section("stdout", stdout),
                        section("stderr", stderr),
                    ].join("\n\n");
                } catch (err) {
                    const failure = err as ExecFailure;

                    // node 不存在
                    if (failure.code === "ENOENT") {
                        return nodeMissingMessage(nodeCommand);
                    }

                    // 输出过大（注意：这种情况 killed 也为 true，要先于超时判断）
                    if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
                        return [
                            `Error: The code produced more than ${MAX_BUFFER_BYTES} bytes of output and was terminated. Print less data.`,
                            section("stdout (partial)", failure.stdout ?? ""),
                            section("stderr (partial)", failure.stderr ?? ""),
                        ].join("\n\n");
                    }

                    // 超时被杀掉
                    if (failure.killed || failure.code === "ETIMEDOUT") {
                        return [
                            `Error: Execution timed out after ${timeout}ms and the Node.js process was terminated.`,
                            section("stdout (partial)", failure.stdout ?? ""),
                            section("stderr (partial)", failure.stderr ?? ""),
                        ].join("\n\n");
                    }

                    const exitCode =
                        typeof failure.code === "number" ? failure.code : "unknown";

                    return [
                        `Execution failed (exit code ${exitCode}).`,
                        section("stdout", failure.stdout ?? ""),
                        section("stderr", failure.stderr ?? failure.message),
                    ].join("\n\n");
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return `Error: Failed to run JavaScript code: ${message}`;
            } finally {
                if (dir) {
                    await rm(dir, { recursive: true, force: true }).catch(() => {
                        /* ignore cleanup errors */
                    });
                }
            }
        },
        {
            name: "run_js",
            description:
                "Execute JavaScript code with the local Node.js runtime and get back its stdout, stderr and exit code. " +
                "Useful for calculations, data transformation and verifying snippets. " +
                "The code runs as an ES module in a temporary file with the project directory as cwd; " +
                "`require`, `import`, top-level `await`, `__dirname` and `__filename` are all available. " +
                "Print what you need with console.log - the code's return value is NOT captured. " +
                "If Node.js is not installed on this machine the tool reports that instead of running anything.",
            schema: z.object({
                code: z
                    .string()
                    .describe(
                        "The JavaScript code to execute. Use console.log to output the results you want to see.",
                    ),
                timeoutMs: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe(
                        `Optional execution timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
                    ),
            }),
        },
    );
}

/**
 * 使用本地 Node.js 执行 JavaScript 代码的工具
 */
export const runJsTool = createRunJsTool();
