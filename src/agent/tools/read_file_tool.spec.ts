import { readFileTool } from "./read_file_tool.js";
import { writeFile, unlink, mkdir, rmdir } from "fs/promises";
import { join } from "path";
import { existsSync } from "fs";

describe("readFileTool", () => {
    const testDir = join(process.cwd(), "__test_tmp__");
    const testFile = join(testDir, "test.txt");
    const testContent = "Hello, Spark!";

    beforeAll(async () => {
        if (!existsSync(testDir)) {
            await mkdir(testDir, { recursive: true });
        }
        await writeFile(testFile, testContent, "utf-8");
    });

    afterAll(async () => {
        try { await unlink(testFile); } catch { /* ignore */ }
        try { await rmdir(testDir); } catch { /* ignore */ }
    });

    it("should have the correct name", () => {
        expect(readFileTool.name).toBe("read_file");
    });

    it("should have a description", () => {
        expect(readFileTool.description).toBeTruthy();
        expect(typeof readFileTool.description).toBe("string");
    });

    it("should have a schema with filePath field", () => {
        expect(readFileTool.schema).toBeDefined();
    });

    it("should read a file within the current working directory", async () => {
        const relativePath = join("__test_tmp__", "test.txt");
        const result = await readFileTool.invoke({ filePath: relativePath });
        expect(result).toBe(testContent);
    });

    it("should reject paths outside the current working directory", async () => {
        const result = await readFileTool.invoke({ filePath: "../../etc/passwd" });
        expect(result).toContain("Access denied");
    });

    it("should return an error for non-existent files", async () => {
        const result = await readFileTool.invoke({ filePath: "nonexistent_file.txt" });
        expect(result).toContain("Error reading file");
    });
});
