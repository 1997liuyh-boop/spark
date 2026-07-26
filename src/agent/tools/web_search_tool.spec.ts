import {
    webSearchTool,
    createWebSearchTool,
    formatSearchResponse,
    MISSING_API_KEY_MESSAGE,
    DEFAULT_MAX_RESULTS,
    MAX_CONTENT_CHARS,
    type ClientOptions,
    type SearchClient,
    type SearchInput,
} from "./web_search_tool.js";

const SAMPLE_RESPONSE = {
    query: "langchain tavily",
    answer: "Tavily is a search API built for LLM agents.",
    results: [
        {
            title: "TavilySearch | LangChain",
            url: "https://docs.langchain.com/oss/javascript/integrations/tools/tavily_search",
            content: "TavilySearch is a tool that queries the Tavily Search API.",
        },
        {
            title: "Tavily",
            url: "https://tavily.com",
            content: "Search API for AI agents.",
        },
    ],
};

/** 记录调用参数的假客户端 */
function makeFakeClient(response: unknown = SAMPLE_RESPONSE) {
    const calls: { options: ClientOptions; input: SearchInput }[] = [];
    const createClient = (options: ClientOptions): SearchClient => ({
        invoke: async (input) => {
            calls.push({ options, input });
            if (response instanceof Error) throw response;
            return response;
        },
    });
    return { calls, createClient };
}

function makeTool(response?: unknown) {
    const { calls, createClient } = makeFakeClient(response);
    return { calls, tool: createWebSearchTool({ apiKey: "test-key", createClient }) };
}

describe("webSearchTool", () => {
    it("should have the correct name", () => {
        expect(webSearchTool.name).toBe("web_search");
    });

    it("should have a description", () => {
        expect(webSearchTool.description).toBeTruthy();
        expect(typeof webSearchTool.description).toBe("string");
    });

    it("should have a schema", () => {
        expect(webSearchTool.schema).toBeDefined();
    });

    it("should return formatted results for a query", async () => {
        const { tool } = makeTool();
        const result = await tool.invoke({ query: "langchain tavily" });

        expect(result).toContain("Search query: langchain tavily");
        expect(result).toContain("Answer: Tavily is a search API built for LLM agents.");
        expect(result).toContain("1. TavilySearch | LangChain");
        expect(result).toContain("https://docs.langchain.com");
        expect(result).toContain("2. Tavily");
    });

    it("should pass the query through to the client", async () => {
        const { tool, calls } = makeTool();
        await tool.invoke({ query: "who won the 2026 world cup" });

        expect(calls).toHaveLength(1);
        expect(calls[0].input.query).toBe("who won the 2026 world cup");
    });

    it("should use the default maxResults and topic", async () => {
        const { tool, calls } = makeTool();
        await tool.invoke({ query: "hello" });

        expect(calls[0].options.maxResults).toBe(DEFAULT_MAX_RESULTS);
        expect(calls[0].options.topic).toBe("general");
        expect(calls[0].options.apiKey).toBe("test-key");
    });

    it("should forward maxResults and topic to the client constructor", async () => {
        const { tool, calls } = makeTool();
        await tool.invoke({ query: "market news", maxResults: 7, topic: "news" });

        expect(calls[0].options.maxResults).toBe(7);
        expect(calls[0].options.topic).toBe("news");
    });

    it("should forward per-call filters to invoke", async () => {
        const { tool, calls } = makeTool();
        await tool.invoke({
            query: "langgraph release",
            timeRange: "week",
            includeDomains: ["docs.langchain.com"],
            excludeDomains: ["example.com"],
        });

        expect(calls[0].input).toMatchObject({
            timeRange: "week",
            includeDomains: ["docs.langchain.com"],
            excludeDomains: ["example.com"],
        });
    });

    it("should omit filters that were not provided", async () => {
        const { tool, calls } = makeTool();
        await tool.invoke({ query: "hello" });

        expect(calls[0].input).not.toHaveProperty("timeRange");
        expect(calls[0].input).not.toHaveProperty("includeDomains");
        expect(calls[0].input).not.toHaveProperty("excludeDomains");
    });

    it("should accept a JSON string response", async () => {
        const { tool } = makeTool(JSON.stringify(SAMPLE_RESPONSE));
        const result = await tool.invoke({ query: "langchain tavily" });

        expect(result).toContain("1. TavilySearch | LangChain");
    });

    it("should report when there are no results", async () => {
        const { tool } = makeTool({ query: "asdkjhaskdjh", results: [] });
        const result = await tool.invoke({ query: "asdkjhaskdjh" });

        expect(result).toContain("No search results found");
    });

    // TavilySearch 不抛异常，而是返回 { error: "..." }
    it("should surface an error returned in the error field", async () => {
        const { tool } = makeTool({
            error: 'Error 401: {"detail":{"error":"Unauthorized: missing or invalid API key."}}',
        });
        const result = await tool.invoke({ query: "hello" });

        expect(result).toContain("Error searching the web");
        expect(result).toContain("401");
        expect(result).not.toContain("No search results found");
    });

    it("should treat a no-results error as no results rather than a failure", async () => {
        const { tool } = makeTool({
            error: "No search results found for 'zzz'. Suggestions: try a broader query.",
        });
        const result = await tool.invoke({ query: "zzz" });

        expect(result).toContain("No search results found");
        expect(result).not.toContain("Error searching the web");
    });

    it("should return an error message instead of throwing when the search fails", async () => {
        const { tool } = makeTool(new Error("401 unauthorized"));
        const result = await tool.invoke({ query: "hello" });

        expect(result).toContain("Error searching the web");
        expect(result).toContain("401 unauthorized");
    });

    it("should tell the AI when the API key is missing", async () => {
        const { createClient } = makeFakeClient();
        const original = process.env.TAVILY_API_KEY;
        delete process.env.TAVILY_API_KEY;

        try {
            const toolWithoutKey = createWebSearchTool({ createClient });
            const result = await toolWithoutKey.invoke({ query: "hello" });
            expect(result).toBe(MISSING_API_KEY_MESSAGE);
            expect(result).toContain("TAVILY_API_KEY");
        } finally {
            if (original !== undefined) process.env.TAVILY_API_KEY = original;
        }
    });

    it("should read the API key from the environment at call time", async () => {
        const { createClient, calls } = makeFakeClient();
        const original = process.env.TAVILY_API_KEY;
        process.env.TAVILY_API_KEY = "key-from-env";

        try {
            const envTool = createWebSearchTool({ createClient });
            await envTool.invoke({ query: "hello" });
            expect(calls[0].options.apiKey).toBe("key-from-env");
        } finally {
            if (original === undefined) delete process.env.TAVILY_API_KEY;
            else process.env.TAVILY_API_KEY = original;
        }
    });
});

describe("formatSearchResponse", () => {
    it("should truncate very long content", () => {
        const formatted = formatSearchResponse({
            query: "q",
            results: [{ title: "t", url: "https://x.dev", content: "y".repeat(MAX_CONTENT_CHARS + 500) }],
        });

        expect(formatted).toContain("[truncated]");
        expect(formatted.length).toBeLessThan(MAX_CONTENT_CHARS + 500);
    });

    it("should work without an answer field", () => {
        const formatted = formatSearchResponse({
            query: "q",
            results: [{ title: "t", url: "https://x.dev", content: "c" }],
        });

        expect(formatted).not.toContain("Answer:");
        expect(formatted).toContain("1. t");
    });

    it("should tolerate missing fields", () => {
        const formatted = formatSearchResponse({ results: [{}] });
        expect(formatted).toContain("(no title)");
    });
});
