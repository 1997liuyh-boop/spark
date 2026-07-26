import { ChatAnthropic } from '@langchain/anthropic'
import { AIMessageChunk } from '@langchain/core/messages';
import { createAgent } from 'langchain'
import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { readFileTool, runJsTool, webSearchTool, webFetchTool } from "./tools/index.js";

type MessageStreamMetadata = {
    langgraph_node?: string;
};

type MessageStreamChunk = [AIMessageChunk, MessageStreamMetadata];

function extractChunkText(content: AIMessageChunk["content"]): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";

    return content
        .map((block) => {
            if (typeof block === "string") return block;
            if (
                typeof block === "object" &&
                block !== null &&
                "type" in block &&
                block.type === "text" &&
                "text" in block &&
                typeof block.text === "string"
            ) {
                return block.text;
            }
            return "";
        })
        .join("");
}

// ─── Memory: 使用 MemorySaver 作为 checkpointer ───
// MemorySaver 是 LangGraph 内置的内存检查点存储器，
// 同一 thread_id 下的对话会自动持久化，实现多轮记忆。
const checkpointer = new MemorySaver();

const model = new ChatAnthropic({
    model: "deepseek-v4-flash",
    apiKey: process.env.ANTHROPIC_API_KEY,
    anthropicApiUrl: "https://api.deepseek.com/anthropic",
    streaming: true
});

export const agent = createAgent({
    model,
    tools: [webSearchTool, webFetchTool, readFileTool, runJsTool],
    systemPrompt:
        "You are a helpful assistant that can search the web, read local files, and run JavaScript code with the local Node.js runtime. " +
        "When a task needs calculation, data transformation or verification, write the code and run it with the run_js tool instead of guessing the result. " +
        "When a question involves current events or facts you are unsure about, use the web_search tool and cite the URLs it returns, " +
        "and use the web_fetch tool to read the full content of a specific URL.",
    checkpointer,
});

/**
 * 以流式方式运行 agent，将 token 逐个回调给调用方
 * @param userMessage - 当前用户输入（历史已由 checkpointer 自动续接）
 * @param onToken - 每个 token 到来时的回调
 * @param threadId - 会话 ID，相同 ID 自动续上历史记录（记忆功能）
 * @param abortSignal - 可选的 AbortSignal，用于取消流式请求
 * @returns 完整的 AI 回复文本
 */
export async function runAgentStream(
    userMessage: string,
    onToken: (token: string) => void,
    threadId: string = 'default-session',
    abortSignal?: AbortSignal,
): Promise<string> {
    const config = { configurable: { thread_id: threadId } };

    const stream = await agent.stream(
        { messages: [{ role: 'user', content: userMessage }] },
        { ...config, streamMode: 'messages', signal: abortSignal },
    );

    let fullResponse = '';

    // 如果提供了 abortSignal，创建一个在 abort 时 reject 的 promise
    // 这样可以中断 for-await 循环中等待下一个 chunk 的阻塞
    let abortRejected = false;
    const abortPromise = abortSignal
        ? new Promise<never>((_resolve, reject) => {
            const onAbort = () => {
                abortRejected = true;
                reject(new DOMException('The user aborted a request.', 'AbortError'));
            };
            if (abortSignal.aborted) {
                onAbort();
                return;
            }
            abortSignal.addEventListener('abort', onAbort, { once: true });
        })
        : null;

    try {
        // 使用 race 竞争：流迭代 vs abort 信号
        // 这样当 abort 触发时，等待下一个 chunk 的阻塞会被立即打断
        const iterator = stream[Symbol.asyncIterator]();

        while (!abortSignal?.aborted) {
            const nextPromise = iterator.next();
            const result = abortPromise
                ? await Promise.race([nextPromise, abortPromise])
                : await nextPromise;

            if (result.done) break;

            const [message, metadata] = result.value as MessageStreamChunk;

            if (!AIMessageChunk.isInstance(message)) continue;
            if (metadata?.langgraph_node !== 'model_request') continue;

            const content = extractChunkText(message.content);
            const toolCallChunks = message.tool_call_chunks ?? [];

            if (!content || toolCallChunks.length > 0) continue;

            onToken(content);
            fullResponse += content;
        }
    } catch (err) {
        if ((err as Error).name === 'AbortError' || abortRejected) {
            // 用户取消，正常退出
        } else {
            throw err;
        }
    }

    return fullResponse;
}
