import { ChatAnthropic } from '@langchain/anthropic'
import { AIMessageChunk } from '@langchain/core/messages';
import { tool } from "@langchain/core/tools";
import { createAgent } from 'langchain'
import { MemorySaver } from '@langchain/langgraph-checkpoint'
import { z } from "zod";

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

const checkpointer = new MemorySaver();
const search = tool(
    async ({ query }) => {
        console.log(`\n[Tool] searching: ${query}`);
        if(query.toLowerCase().includes("sf")) return "San Francisco is a city in the United States.";
        if(query.toLowerCase().includes("san francisco")) return "San Francisco is a city in the United States.";
        return "I don't know that information.";
    },
    {
        name: "search",
        description: "Search the web for information",
        schema: z.object({
            query: z.string().describe("The query to search for"),
        }),
    }
);

const model = new ChatAnthropic({
    model: "astron-code-latest",
    apiKey: process.env.ANTHROPIC_API_KEY,
    anthropicApiUrl: "https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic",
    streaming: true
});

export const agent = createAgent({
    model,
    tools: [search],
    systemPrompt: "You are a helpful assistant that can search the web for information.",
    checkpointer,
});

/**
 * 以流式方式运行 agent，将 token 逐个回调给调用方
 * @param userMessage - 当前用户输入（历史已由 checkpointer 自动续接）
 * @param onToken - 每个 token 到来时的回调
 * @param threadId - 会话 ID，相同 ID 自动续上历史记录
 * @returns 完整的 AI 回复文本
 */
export async function runAgentStream(
    userMessage: string,
    onToken: (token: string) => void,
    threadId: string = 'default-session',
): Promise<string> {
    const config = { configurable: { thread_id: threadId } };

    const stream = await agent.stream(
        { messages: [{ role: 'user', content: userMessage }] },
        { ...config, streamMode: 'messages' },
    );

    let fullResponse = '';

    for await (const chunk of stream) {
        const [message, metadata] = chunk as MessageStreamChunk;

        if (!AIMessageChunk.isInstance(message)) continue;
        if (metadata?.langgraph_node !== 'model_request') continue;

        const content = extractChunkText(message.content);
        const toolCallChunks = message.tool_call_chunks ?? [];

        if (!content || toolCallChunks.length > 0) continue;

        onToken(content);
        fullResponse += content;
    }

    return fullResponse;
}