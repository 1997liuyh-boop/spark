import { tool } from "@langchain/core/tools";
import { z } from "zod";

/** 默认请求超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** 允许的最大请求超时（毫秒） */
export const MAX_TIMEOUT_MS = 60_000;
/** 默认返回给 AI 的最大字符数 */
export const DEFAULT_MAX_CHARS = 20_000;
/** maxChars 的上限 */
export const MAX_MAX_CHARS = 100_000;
/** 允许下载的最大响应体（字节），超过则拒绝 */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const USER_AGENT =
    "Mozilla/5.0 (compatible; SparkAgent/1.0; +https://github.com/spark-cli)";

/** 可以按文本处理的 content-type */
const TEXT_CONTENT_TYPES =
    /^(text\/|application\/(json|xml|xhtml\+xml|javascript|x-ndjson|ld\+json)|application\/[\w.+-]*\+json)/i;

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

const HTML_ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    "#39": "'",
};

/** 解码常见 HTML 实体 */
function decodeEntities(text: string): string {
    return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
        const key = entity.toLowerCase();
        if (key in HTML_ENTITIES) return HTML_ENTITIES[key];
        if (key.startsWith("#x")) {
            const code = Number.parseInt(key.slice(2), 16);
            return Number.isNaN(code) ? match : String.fromCodePoint(code);
        }
        if (key.startsWith("#")) {
            const code = Number.parseInt(key.slice(1), 10);
            return Number.isNaN(code) ? match : String.fromCodePoint(code);
        }
        return match;
    });
}

/**
 * 把 HTML 粗略转成纯文本：去掉脚本/样式/标签，保留段落换行
 * 网页原文里大量是 script/style/属性，直接丢给模型既费 token 又难读
 */
export function htmlToText(html: string): string {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();

    let text = html
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style|noscript|template|svg)[^>]*>[\s\S]*?<\/\1>/gi, "")
        // 这些标签在视觉上会换行，转成换行符以保留结构
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)\s*>/gi, "\n")
        .replace(/<li[^>]*>/gi, "- ")
        .replace(/<[^>]+>/g, " ");

    text = decodeEntities(text)
        .split("\n")
        .map((line) => line.replace(/[ \t ]+/g, " ").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    return title ? `Title: ${decodeEntities(title)}\n\n${text}` : text;
}

function truncate(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    const rest = text.length - maxChars;
    return `${text.slice(0, maxChars)}\n... [truncated, ${rest} more characters. Use maxChars to get more.]`;
}

/** 校验 URL，返回错误信息或 null */
function validateUrl(url: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return `Error: "${url}" is not a valid URL. Provide an absolute URL such as https://example.com/page.`;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return `Error: Unsupported protocol "${parsed.protocol}". Only http:// and https:// URLs can be fetched (use the read_file tool for local files).`;
    }
    return null;
}

export interface CreateWebFetchToolOptions {
    /** 发起请求的实现，默认使用全局 fetch（测试时可注入） */
    fetchImpl?: FetchImpl;
}

/**
 * 创建抓取网络资源的工具（可注入 fetch 实现，便于测试）
 */
export function createWebFetchTool({
    fetchImpl = globalThis.fetch,
}: CreateWebFetchToolOptions = {}) {
    return tool(
        async ({ url, raw, maxChars, timeoutMs }) => {
            const invalid = validateUrl(url);
            if (invalid) return invalid;

            const limit = Math.min(maxChars ?? DEFAULT_MAX_CHARS, MAX_MAX_CHARS);
            const timeout = Math.min(
                Math.max(timeoutMs ?? DEFAULT_TIMEOUT_MS, 1),
                MAX_TIMEOUT_MS,
            );

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeout);

            try {
                const response = await fetchImpl(url, {
                    signal: controller.signal,
                    redirect: "follow",
                    headers: {
                        "User-Agent": USER_AGENT,
                        Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
                    },
                });

                const contentType = response.headers?.get("content-type") ?? "";
                // 用规范化后的 URL 比较，否则 "https://a.com" → "https://a.com/"
                // 这种末尾斜杠补全会被误报成重定向
                const normalizedUrl = new URL(url).href;
                const finalUrl =
                    response.url && response.url !== normalizedUrl ? response.url : null;

                if (!response.ok) {
                    return [
                        `Error: Request to ${url} failed with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
                        finalUrl ? `Final URL after redirects: ${finalUrl}` : null,
                    ]
                        .filter(Boolean)
                        .join("\n");
                }

                // 二进制内容没法给模型看，直接说明而不是塞一堆乱码
                if (contentType && !TEXT_CONTENT_TYPES.test(contentType)) {
                    return `Error: ${url} returned non-text content (content-type: ${contentType}). This tool can only return text such as HTML, plain text, JSON or XML.`;
                }

                const declaredLength = Number(response.headers?.get("content-length") ?? "");
                if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
                    return `Error: ${url} is too large (${declaredLength} bytes, limit ${MAX_RESPONSE_BYTES}).`;
                }

                const body = await response.text();

                let content: string;
                if (raw) {
                    content = body;
                } else if (/json/i.test(contentType)) {
                    try {
                        content = JSON.stringify(JSON.parse(body), null, 2);
                    } catch {
                        content = body; // 声明是 JSON 但解析不了，原样返回
                    }
                } else if (/html|xml/i.test(contentType) || /^\s*<(!doctype|html)/i.test(body)) {
                    content = htmlToText(body);
                } else {
                    content = body;
                }

                const header = [
                    `Fetched ${url}`,
                    finalUrl ? `(redirected to ${finalUrl})` : null,
                    `- HTTP ${response.status}`,
                    contentType ? `- ${contentType.split(";")[0].trim()}` : null,
                    `- ${content.length} characters`,
                ]
                    .filter(Boolean)
                    .join(" ");

                return `${header}\n\n--- content ---\n${truncate(content, limit)}`;
            } catch (err) {
                const error = err as Error;
                if (error?.name === "AbortError" || error?.name === "TimeoutError") {
                    return `Error: Request to ${url} timed out after ${timeout}ms.`;
                }
                // fetch 的网络错误常把真正原因放在 cause 里
                const cause = (error as { cause?: unknown }).cause;
                const causeMessage =
                    cause instanceof Error ? ` (${cause.message})` : "";
                const message = error instanceof Error ? error.message : String(err);
                return `Error fetching ${url}: ${message}${causeMessage}`;
            } finally {
                clearTimeout(timer);
            }
        },
        {
            name: "web_fetch",
            description:
                "Fetch a URL over http(s) and return its content as text. " +
                "Use it to read a specific web page, API response or raw file when you already know the URL " +
                "(use web_search first when you need to find one). " +
                "HTML is converted to readable plain text and JSON is pretty-printed; " +
                "set raw=true if you need the original markup. Errors are returned as text describing what went wrong.",
            schema: z.object({
                url: z
                    .string()
                    .describe("The absolute http:// or https:// URL to fetch."),
                raw: z
                    .boolean()
                    .optional()
                    .describe(
                        "Return the raw response body instead of converting HTML to plain text. Default false.",
                    ),
                maxChars: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe(
                        `Maximum number of characters to return (default ${DEFAULT_MAX_CHARS}, max ${MAX_MAX_CHARS}).`,
                    ),
                timeoutMs: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe(
                        `Request timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
                    ),
            }),
        },
    );
}

/**
 * 根据 URL 抓取网络资源的工具
 */
export const webFetchTool = createWebFetchTool();
