import { Clarify } from "./money.ts";

const ROUTER = "https://router.huggingface.co/v1/chat/completions";
const MODELS = ["deepseek-ai/DeepSeek-V4.1-Flash-1214:deepinfra", "google/gemma-4-31B-it:deepinfra"];

export class InferenceError extends Error {}

export const complete = async <T>(hfToken: string, body: object, timeout = 9_000): Promise<T> => {
  for (const model of MODELS) {
    try {
      const res = await fetch(ROUTER, {
        method: "POST",
        headers: { Authorization: `Bearer ${hfToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, reasoning_effort: model === MODELS[0] ? "none" : undefined, temperature: 0, ...body }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) {
        await res.body?.cancel();
        if ([400, 401, 402, 403, 413].includes(res.status)) throw new InferenceError(`hf ${res.status}`);
        continue;
      }
      const { choices } = await res.json() as { choices?: { message: T; finish_reason: string }[] };
      if (choices?.[0]?.message && choices[0].finish_reason !== "length") return choices[0].message;
    } catch (error) {
      if (error instanceof InferenceError) throw error;
    }
  }
  throw new InferenceError("No inference response");
};

export const chat = async (hfToken: string, system: string, user: string): Promise<string> => {
  const message = await complete<{ content: string }>(hfToken, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });
  return message.content.trim();
};

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type AssistantMessage = { role: "assistant"; content: string | null; tool_calls?: ToolCall[] };
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export type Tool = { type: "function"; function: { name: string; description: string; parameters: object } };

export const chatWithTools = async (
  hfToken: string,
  messages: ChatMessage[],
  tools: Tool[],
  handler: (name: string, args: unknown) => Promise<unknown>,
  maxToolRounds = 8,
): Promise<string> => {
  const transcript: ChatMessage[] = [...messages];
  let answered = false;
  const unavailable = "I couldn’t verify that from your records.";
  for (let i = 0; i < maxToolRounds; i++) {
    const msg = await complete<AssistantMessage>(hfToken, {
      messages: transcript,
      tools,
      tool_choice: answered ? "auto" : "required",
    });
    if (!msg.tool_calls?.length) return answered && msg.content?.trim() || unavailable;
    transcript.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
    const replies = await Promise.all(msg.tool_calls.map(async (call, index): Promise<ChatMessage> => {
      let result: unknown;
      try {
        if (index >= 8) throw new Error("Too many calls. Narrow the query.");
        const args = JSON.parse(call.function.arguments);
        result = await handler(call.function.name, args);
        answered = true;
      } catch (e) {
        if (e instanceof Clarify) throw e;
        result = { error: e instanceof Error ? e.message : String(e) };
      }
      return { role: "tool", tool_call_id: call.id, content: JSON.stringify(result) };
    }));
    transcript.push(...replies);
  }
  if (!answered) return unavailable;
  const final = await complete<AssistantMessage>(hfToken, {
    messages: transcript,
  });
  return final.content?.trim() || unavailable;
};
