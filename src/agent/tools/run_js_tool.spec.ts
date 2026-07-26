import {
    runJsTool,
    createRunJsTool,
    nodeMissingMessage,
    MAX_OUTPUT_CHARS,
} from "./run_js_tool.js";

describe("runJsTool", () => {
    it("should have the correct name", () => {
        expect(runJsTool.name).toBe("run_js");
    });

    it("should have a description", () => {
        expect(runJsTool.description).toBeTruthy();
        expect(typeof runJsTool.description).toBe("string");
    });

    it("should have a schema", () => {
        expect(runJsTool.schema).toBeDefined();
    });

    it("should execute simple code and return stdout", async () => {
        const result = await runJsTool.invoke({ code: "console.log(1 + 1)" });
        expect(result).toContain("Execution succeeded (exit code 0)");
        expect(result).toContain("--- stdout ---");
        expect(result).toContain("2");
    });

    it("should report an empty stdout instead of nothing", async () => {
        const result = await runJsTool.invoke({ code: "const a = 1;" });
        expect(result).toContain("Execution succeeded");
        expect(result).toContain("--- stdout ---\n(empty)");
    });

    it("should capture stderr of a successful run", async () => {
        const result = await runJsTool.invoke({
            code: "console.error('warn-here'); console.log('ok')",
        });
        expect(result).toContain("Execution succeeded");
        expect(result).toContain("ok");
        expect(result).toContain("warn-here");
    });

    it("should support require", async () => {
        const result = await runJsTool.invoke({
            code: "const os = require('node:os'); console.log('platform-type:' + typeof os.platform())",
        });
        expect(result).toContain("Execution succeeded");
        expect(result).toContain("platform-type:string");
    });

    it("should support ESM import and top-level await", async () => {
        const result = await runJsTool.invoke({
            code: [
                'import { basename } from "node:path";',
                'const value = await Promise.resolve("async-ok");',
                'console.log(value, basename("/a/b/c.txt"));',
            ].join("\n"),
        });
        expect(result).toContain("Execution succeeded");
        expect(result).toContain("async-ok c.txt");
    });

    it("should expose __dirname and __filename", async () => {
        const result = await runJsTool.invoke({
            code: "console.log(typeof __dirname, typeof __filename)",
        });
        expect(result).toContain("string string");
    });

    it("should run with the project directory as cwd", async () => {
        const result = await runJsTool.invoke({ code: "console.log(process.cwd())" });
        expect(result).toContain(process.cwd());
    });

    it("should report runtime errors with the user code line number", async () => {
        const result = await runJsTool.invoke({ code: 'throw new Error("boom")' });
        expect(result).toContain("Execution failed (exit code 1)");
        expect(result).toContain("boom");
        // 临时脚本路径应被还原成 code.js，且行号对应用户代码第 1 行
        expect(result).toContain("code.js:1");
        expect(result).not.toContain("script.mjs");
    });

    it("should report syntax errors", async () => {
        const result = await runJsTool.invoke({ code: "const = ;" });
        expect(result).toContain("Execution failed");
        expect(result).toContain("SyntaxError");
    });

    it("should report a non-zero exit code from process.exit", async () => {
        const result = await runJsTool.invoke({
            code: "console.log('before'); process.exit(3)",
        });
        expect(result).toContain("Execution failed (exit code 3)");
        expect(result).toContain("before");
    });

    it("should terminate code that exceeds the timeout", async () => {
        const result = await runJsTool.invoke({
            code: "while (true) {}",
            timeoutMs: 1000,
        });
        expect(result).toContain("timed out after 1000ms");
    }, 20_000);

    it("should truncate very large output", async () => {
        const result = await runJsTool.invoke({
            code: `console.log("x".repeat(${MAX_OUTPUT_CHARS + 5000}))`,
        });
        expect(result).toContain("Execution succeeded");
        expect(result).toContain("output truncated");
    }, 20_000);

    it("should tell the AI when Node.js is not installed", async () => {
        const toolWithoutNode = createRunJsTool({
            nodeCommand: "spark-nonexistent-node-binary",
        });
        const result = await toolWithoutNode.invoke({ code: "console.log(1)" });
        expect(result).toBe(nodeMissingMessage("spark-nonexistent-node-binary"));
        expect(result).toContain("Node.js is not available");
        expect(result).toContain("install Node.js");
    });
});
