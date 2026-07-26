import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { TavilySearch } from "@langchain/tavily";

/** 默认返回的搜索结果条数 */
export const DEFAULT_MAX_RESULTS = 3;
/** 单条结果正文的最大字符数，超出则截断 */
export const MAX_CONTENT_CHARS = 1_500;

/** 缺少 API key 时给 AI 的提示 */
export const MISSING_API_KEY_MESSAGE = [
    "Error: Tavily API key not found.",
    "Web search is unavailable because TAVILY_API_KEY is not set.",
    "Tell the user to add TAVILY_API_KEY to the .env file (get one at https://tavily.com), then retry.",
].join("\n");

/** Tavily 返回结果里我们关心的字段 */
interface TavilyResultItem {
    title?: string;
    url?: string;
    content?: string;
}

interface TavilyResponse {
    query?: string;
    answer?: string;
    results?: TavilyResultItem[];
    /** TavilySearch 不会抛异常，出错时把消息放在这个字段里返回 */
    error?: string;
}

/** 传给底层客户端的检索参数（maxResults / topic 只能在构造时设置） */
export interface SearchInput {
    query: string;
    timeRange?: "day" | "week" | "month" | "year";
    includeDomains?: string[];
    excludeDomains?: string[];
}

/** 底层搜索客户端（TavilySearch 即符合该形状，测试时可注入假实现） */
export interface SearchClient {
    invoke(input: SearchInput): Promise<unknown>;
}

export interface ClientOptions {
    apiKey: string;
    maxResults: number;
    topic: "general" | "news" | "finance";
}

function truncate(text: string): string {
    if (text.length <= MAX_CONTENT_CHARS) return text;
    return `${text.slice(0, MAX_CONTENT_CHARS)}... [truncated]`;
}

/**
 * 把 Tavily 的返回整理成便于模型阅读的文本
 */
export function formatSearchResponse(response: TavilyResponse): string {
    const results = response.results ?? [];

    if (results.length === 0) {
        return `No search results found for "${response.query ?? ""}". Try a different or broader query.`;
    }

    const parts: string[] = [];
    if (response.query) parts.push(`Search query: ${response.query}`);
    if (response.answer) parts.push(`Answer: ${response.answer}`);

    const items = results.map((item, index) => {
        const lines = [`${index + 1}. ${item.title ?? "(no title)"}`];
        if (item.url) lines.push(`   URL: ${item.url}`);
        if (item.content) lines.push(`   ${truncate(item.content).replace(/\n/g, "\n   ")}`);
        return lines.join("\n");
    });

    parts.push(`Results (${results.length}):\n\n${items.join("\n\n")}`);
    return parts.join("\n\n");
}

/**
 * Tavily 返回值可能是对象，也可能是 JSON 字符串，统一成对象
 */
function parseResponse(raw: unknown): TavilyResponse {
    if (typeof raw === "string") {
        try {
            return JSON.parse(raw) as TavilyResponse;
        } catch {
            // 不是 JSON 就当成纯文本答案
            return { answer: raw, results: [] };
        }
    }
    if (raw && typeof raw === "object") return raw as TavilyResponse;
    return {};
}

export interface CreateWebSearchToolOptions {
    /** Tavily API key，默认读取 process.env.TAVILY_API_KEY */
    apiKey?: string;
    /** 创建底层搜索客户端，测试时可注入假实现 */
    createClient?: (options: ClientOptions) => SearchClient;
}

const defaultCreateClient = ({ apiKey, maxResults, topic }: ClientOptions): SearchClient =>
    new TavilySearch({
        tavilyApiKey: apiKey,
        maxResults,
        topic,
        includeAnswer: true,
    });

/**
 * 创建联网搜索工具（可注入 apiKey / 客户端，便于测试）
 */
export function createWebSearchTool({
    apiKey,
    createClient = defaultCreateClient,
}: CreateWebSearchToolOptions = {}) {
    return tool(
        async ({ query, maxResults, topic, timeRange, includeDomains, excludeDomains }) => {
            // 在调用时才读取 key：模块加载阶段 .env 可能还没载入
            const key = apiKey ?? process.env.TAVILY_API_KEY;
            if (!key) return MISSING_API_KEY_MESSAGE;

            try {
                const client = createClient({
                    apiKey: key,
                    maxResults: maxResults ?? DEFAULT_MAX_RESULTS,
                    topic: topic ?? "general",
                });

                // maxResults / topic 只能在构造时设置，其余参数支持按次覆盖
                const input: SearchInput = { query };
                if (timeRange) input.timeRange = timeRange;
                if (includeDomains?.length) input.includeDomains = includeDomains;
                if (excludeDomains?.length) input.excludeDomains = excludeDomains;

                const raw = await client.invoke(input);
                const response = parseResponse(raw);

                // TavilySearch 内部吞掉了异常，把错误放在 error 字段里返回，
                // 不识别的话 401/限流都会被当成"没有搜到结果"。
                if (response.error) {
                    // 库把"确实没有结果"也包装成 error，这类不算失败
                    if (/^No search results found/i.test(response.error)) return response.error;
                    return `Error searching the web for "${query}": ${response.error}`;
                }

                return formatSearchResponse(response);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                return `Error searching the web for "${query}": ${message}`;
            }
        },
        {
            name: "web_search",
            description:
                "Search the web with Tavily and get back the most relevant pages (title, URL and an extract), plus a short answer when available. " +
                "Use it for current events, facts you are unsure about, documentation, or anything that may have changed after your training data. " +
                "Prefer a specific, keyword-rich query. Cite the returned URLs when you use them.",
            schema: z.object({
                query: z.string().describe("The search query. Be specific and keyword-rich."),
                maxResults: z
                    .number()
                    .int()
                    .min(1)
                    .max(10)
                    .optional()
                    .describe(`Number of results to return (default ${DEFAULT_MAX_RESULTS}, max 10).`),
                topic: z
                    .enum(["general", "news", "finance"])
                    .optional()
                    .describe('Search category. Use "news" for recent events, "finance" for markets. Default "general".'),
                timeRange: z
                    .enum(["day", "week", "month", "year"])
                    .optional()
                    .describe("Only return results published within this time range."),
                includeDomains: z
                    .array(z.string())
                    .optional()
                    .describe("Only search within these domains, e.g. [\"docs.langchain.com\"]."),
                excludeDomains: z
                    .array(z.string())
                    .optional()
                    .describe("Exclude these domains from the results."),
            }),
        },
    );
}

/**
 * 使用 Tavily 进行联网搜索的工具
 */
export const webSearchTool = createWebSearchTool();
