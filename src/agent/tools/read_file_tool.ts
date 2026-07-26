import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { readFile } from "fs/promises";
import { resolve, relative, isAbsolute } from "path";

/**
 * 检查目标路径是否在当前工作目录内
 */
function isPathWithinCwd(targetPath: string): boolean {
    const cwd = process.cwd();
    const resolved = resolve(targetPath);
    const rel = relative(cwd, resolved);
    // 如果相对路径以 ".." 开头或是绝对路径，说明在 cwd 之外
    return !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 读取本地文件内容的工具
 * 只允许读取当前工作目录及其子目录下的文件
 */
export const readFileTool = tool(
    async ({ filePath }) => {
        const cwd = process.cwd();
        const resolvedPath = resolve(filePath);

        if (!isPathWithinCwd(filePath)) {
            return `Error: Access denied. Can only read files within the current working directory: ${cwd}`;
        }

        try {
            const content = await readFile(resolvedPath, "utf-8");
            return content;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return `Error reading file "${filePath}": ${message}`;
        }
    },
    {
        name: "read_file",
        description:
            "Read the contents of a local file. Only files within the current working directory and its subdirectories can be accessed. Use a relative or absolute path.",
        schema: z.object({
            filePath: z
                .string()
                .describe(
                    "The path to the file to read. Can be relative to the current directory or absolute (will be validated to be within the current working directory).",
                ),
        }),
    },
);
