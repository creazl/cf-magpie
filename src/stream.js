// 流式（SSE）转换：各家上游事件流 -> 规范 chunk -> 各家客户端需要的 SSE 格式
import { parseSSE, sseFormat, newId } from "./util.js";
import { openAIFinishFromAnthropic, anthropicStopFromOpenAI, openAIFinishFromGemini, safeParseJson } from "./translate.js";

function chunk(ctx, delta, finishReason = null, usage) {
  const c = {
    id: ctx.id,
    object: "chat.completion.chunk",
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) c.usage = usage;
  return c;
}

// ---------------------------------------------------------------- 上游 -> 规范 chunk

export async function* openAIStreamToCanonical(body, onStart) {
  for await (const { data } of parseSSE(body)) {
    if (data === "[DONE]") continue;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    yield j;
  }
}

export async function* anthropicStreamToCanonical(body, ctx) {
  const toolMap = new Map();
  let tcCount = 0;
  let started = false;
  let finish = null;
  let usageIn = 0;
  let usageOut = 0;

  const start = () => ({
    id: ctx.id,
    object: "chat.completion.chunk",
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });

  for await (const { data } of parseSSE(body)) {
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.type === "error") throw new Error(j.error?.message || "upstream anthropic error");
    if (!started && (j.type === "message_start" || j.type === "content_block_start" || j.type === "content_block_delta")) {
      started = true;
      if (j.type === "message_start") usageIn = j.message?.usage?.input_tokens || 0;
      yield start();
    }
    switch (j.type) {
      case "content_block_start":
        if (j.content_block?.type === "tool_use") {
          const idx = tcCount++;
          toolMap.set(j.index, idx);
          yield chunk(ctx, {
            tool_calls: [
              {
                index: idx,
                id: j.content_block.id || newId("toolu_"),
                type: "function",
                function: { name: j.content_block.name || "", arguments: "" },
              },
            ],
          });
        }
        break;
      case "content_block_delta":
        if (j.delta?.type === "text_delta") yield chunk(ctx, { content: j.delta.text || "" });
        else if (j.delta?.type === "thinking_delta") yield chunk(ctx, { reasoning_content: j.delta.thinking || "" });
        else if (j.delta?.type === "input_json_delta") {
          const idx = toolMap.get(j.index) ?? 0;
          yield chunk(ctx, { tool_calls: [{ index: idx, function: { arguments: j.delta.partial_json || "" } }] });
        }
        break;
      case "message_delta":
        if (j.delta?.stop_reason) finish = openAIFinishFromAnthropic(j.delta.stop_reason);
        if (j.usage?.output_tokens != null) usageOut = j.usage.output_tokens;
        break;
      default:
        break;
    }
  }
  if (!started) yield start();
  const usage = { prompt_tokens: usageIn, completion_tokens: usageOut, total_tokens: usageIn + usageOut };
  yield chunk(ctx, {}, finish || "stop", usage);
}

export async function* geminiStreamToCanonical(body, ctx) {
  let started = false;
  let tcCount = 0;
  let finish = null;
  let usage = null;

  const start = () => ({
    id: ctx.id,
    object: "chat.completion.chunk",
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
  });

  for await (const { data } of parseSSE(body)) {
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(j.error.message || "upstream gemini error");
    if (!started) {
      started = true;
      yield start();
    }
    const cand = j.candidates?.[0];
    for (const p of cand?.content?.parts || []) {
      if (p.thought) {
        if (p.text) yield chunk(ctx, { reasoning_content: p.text });
        continue;
      }
      if (typeof p.text === "string" && p.text) yield chunk(ctx, { content: p.text });
      if (p.functionCall) {
        const idx = tcCount++;
        yield chunk(ctx, {
          tool_calls: [
            {
              index: idx,
              id: newId("call_"),
              type: "function",
              function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
            },
          ],
        });
      }
    }
    if (cand?.finishReason) finish = openAIFinishFromGemini(cand.finishReason);
    if (j.usageMetadata) {
      const um = j.usageMetadata;
      const prompt = um.promptTokenCount || 0;
      const completion = (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0);
      usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: um.totalTokenCount || prompt + completion };
    }
  }
  if (!started) yield start();
  yield chunk(ctx, {}, finish || "stop", usage || undefined);
}

// ---------------------------------------------------------------- 规范 chunk -> 下游 SSE

export async function* canonicalToOpenAIStream(chunks, ctx) {
  for await (const c of chunks) {
    const out = {
      id: c.id || ctx.id,
      object: "chat.completion.chunk",
      created: c.created || ctx.created,
      model: ctx.model,
      choices: c.choices || [],
    };
    if (c.usage) out.usage = c.usage;
    yield sseFormat(null, out);
  }
  yield "data: [DONE]\n\n";
}

export async function* canonicalToAnthropicStream(chunks, ctx) {
  let started = false;
  let nextBlock = 0;
  let textBlock = null;
  let thinkingBlock = null;
  const toolBlocks = new Map();
  let finish = "end_turn";
  let outputTokens = 0;

  const msgStart = (inputTokens = 0) =>
    sseFormat("message_start", {
      type: "message_start",
      message: {
        id: ctx.id,
        type: "message",
        role: "assistant",
        model: ctx.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });

  for await (const c of chunks) {
    if (!started) {
      started = true;
      yield msgStart(c.usage?.prompt_tokens || 0);
    }
    if (c.usage) outputTokens = c.usage.completion_tokens ?? outputTokens;
    const delta = c.choices?.[0]?.delta || {};
    const fr = c.choices?.[0]?.finish_reason;

    if (delta.reasoning_content) {
      if (thinkingBlock === null) {
        thinkingBlock = nextBlock++;
        yield sseFormat("content_block_start", {
          type: "content_block_start",
          index: thinkingBlock,
          content_block: { type: "thinking", thinking: "" },
        });
      }
      yield sseFormat("content_block_delta", {
        type: "content_block_delta",
        index: thinkingBlock,
        delta: { type: "thinking_delta", thinking: delta.reasoning_content },
      });
    }

    if (delta.content) {
      if (thinkingBlock !== null) {
        yield sseFormat("content_block_stop", { type: "content_block_stop", index: thinkingBlock });
        thinkingBlock = null;
      }
      if (textBlock === null) {
        textBlock = nextBlock++;
        yield sseFormat("content_block_start", {
          type: "content_block_start",
          index: textBlock,
          content_block: { type: "text", text: "" },
        });
      }
      yield sseFormat("content_block_delta", {
        type: "content_block_delta",
        index: textBlock,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    for (const tc of delta.tool_calls || []) {
      let entry = toolBlocks.get(tc.index);
      if (!entry) {
        if (thinkingBlock !== null) {
          yield sseFormat("content_block_stop", { type: "content_block_stop", index: thinkingBlock });
          thinkingBlock = null;
        }
        entry = { blockIndex: nextBlock++, id: tc.id || newId("toolu_"), name: tc.function?.name || "" };
        toolBlocks.set(tc.index, entry);
        yield sseFormat("content_block_start", {
          type: "content_block_start",
          index: entry.blockIndex,
          content_block: { type: "tool_use", id: entry.id, name: entry.name, input: {} },
        });
      }
      if (tc.function?.arguments) {
        yield sseFormat("content_block_delta", {
          type: "content_block_delta",
          index: entry.blockIndex,
          delta: { type: "input_json_delta", partial_json: tc.function.arguments },
        });
      }
    }

    if (fr) finish = anthropicStopFromOpenAI(fr);
  }

  if (!started) {
    started = true;
    yield msgStart(0);
  }
  if (thinkingBlock !== null) {
    yield sseFormat("content_block_stop", { type: "content_block_stop", index: thinkingBlock });
  }
  if (textBlock !== null) {
    yield sseFormat("content_block_stop", { type: "content_block_stop", index: textBlock });
  }
  for (const entry of [...toolBlocks.values()].sort((a, b) => a.blockIndex - b.blockIndex)) {
    yield sseFormat("content_block_stop", { type: "content_block_stop", index: entry.blockIndex });
  }
  yield sseFormat("message_delta", {
    type: "message_delta",
    delta: { stop_reason: finish, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  yield sseFormat("message_stop", { type: "message_stop" });
}

export async function* canonicalToGeminiStream(chunks, ctx) {
  let finish = "STOP";
  let usageMeta = null;
  const toolCalls = [];

  const mapFinish = (f) => {
    switch (f) {
      case "length":
        return "MAX_TOKENS";
      case "content_filter":
        return "SAFETY";
      default:
        return "STOP";
    }
  };

  for await (const c of chunks) {
    const delta = c.choices?.[0]?.delta || {};
    const fr = c.choices?.[0]?.finish_reason;
    if (delta.content) {
      yield sseFormat(null, {
        candidates: [{ content: { role: "model", parts: [{ text: delta.content }] }, index: 0 }],
        modelVersion: ctx.model,
      });
    }
    for (const tc of delta.tool_calls || []) {
      let e = toolCalls[tc.index];
      if (!e) e = toolCalls[tc.index] = { name: "", args: "" };
      if (tc.function?.name) e.name = tc.function.name;
      if (tc.function?.arguments) e.args += tc.function.arguments;
    }
    if (fr) finish = mapFinish(fr);
    if (c.usage) {
      usageMeta = {
        promptTokenCount: c.usage.prompt_tokens || 0,
        candidatesTokenCount: c.usage.completion_tokens || 0,
        totalTokenCount: c.usage.total_tokens || 0,
      };
    }
  }

  const parts = toolCalls
    .filter(Boolean)
    .map((e) => ({ functionCall: { name: e.name, args: safeParseJson(e.args) } }));
  const final = {
    candidates: [
      {
        content: { role: "model", parts: parts.length ? parts : [{ text: "" }] },
        finishReason: finish,
        index: 0,
      },
    ],
    modelVersion: ctx.model,
  };
  if (usageMeta) final.usageMetadata = usageMeta;
  yield sseFormat(null, final);
}

export async function* canonicalToResponsesStream(chunks, ctx) {
  const respId = newId("resp_");
  let seq = 0;
  const send = (type, obj) => sseFormat(type, { type, sequence_number: seq++, ...obj });

  let nextOutput = 0;
  let message = null; // { id, outputIndex, text }
  const toolItems = new Map();
  let finishReason = null;
  let usage = null;
  const outputItems = [];

  const baseResponse = {
    id: respId,
    object: "response",
    created_at: ctx.created,
    status: "in_progress",
    error: null,
    incomplete_details: null,
    model: ctx.model,
    output: [],
    parallel_tool_calls: true,
    temperature: 1,
    top_p: 1,
    tool_choice: "auto",
    tools: [],
  };

  let started = false;
  for await (const c of chunks) {
    if (!started) {
      started = true;
      yield send("response.created", { response: baseResponse });
      yield send("response.in_progress", { response: baseResponse });
    }
    const delta = c.choices?.[0]?.delta || {};
    const fr = c.choices?.[0]?.finish_reason;
    if (fr) finishReason = fr;
    if (c.usage) usage = c.usage;

    if (typeof delta.content === "string" && delta.content.length) {
      if (!message) {
        message = { id: newId("msg_"), outputIndex: nextOutput++, text: "" };
        yield send("response.output_item.added", {
          output_index: message.outputIndex,
          item: { id: message.id, type: "message", status: "in_progress", role: "assistant", content: [] },
        });
        yield send("response.content_part.added", {
          item_id: message.id,
          output_index: message.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
      }
      message.text += delta.content;
      yield send("response.output_text.delta", {
        item_id: message.id,
        output_index: message.outputIndex,
        content_index: 0,
        delta: delta.content,
        logprobs: [],
      });
    }

    for (const tc of delta.tool_calls || []) {
      let it = toolItems.get(tc.index);
      if (!it) {
        it = {
          id: newId("fc_"),
          outputIndex: nextOutput++,
          callId: tc.id || newId("call_"),
          name: tc.function?.name || "",
          arguments: "",
        };
        toolItems.set(tc.index, it);
        yield send("response.output_item.added", {
          output_index: it.outputIndex,
          item: {
            id: it.id,
            type: "function_call",
            status: "in_progress",
            call_id: it.callId,
            name: it.name,
            arguments: "",
          },
        });
      }
      if (tc.function?.name && tc.function.name !== it.name) it.name = tc.function.name;
      if (tc.function?.arguments) {
        it.arguments += tc.function.arguments;
        yield send("response.function_call_arguments.delta", {
          item_id: it.id,
          output_index: it.outputIndex,
          delta: tc.function.arguments,
        });
      }
    }
  }

  if (!started) {
    started = true;
    yield send("response.created", { response: baseResponse });
    yield send("response.in_progress", { response: baseResponse });
  }

  if (!message && toolItems.size === 0) {
    message = { id: newId("msg_"), outputIndex: nextOutput++, text: "" };
    yield send("response.output_item.added", {
      output_index: message.outputIndex,
      item: { id: message.id, type: "message", status: "in_progress", role: "assistant", content: [] },
    });
    yield send("response.content_part.added", {
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  }

  if (message) {
    yield send("response.output_text.done", {
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      text: message.text,
      logprobs: [],
    });
    yield send("response.content_part.done", {
      item_id: message.id,
      output_index: message.outputIndex,
      content_index: 0,
      part: { type: "output_text", text: message.text, annotations: [] },
    });
    const item = {
      id: message.id,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: message.text, annotations: [] }],
    };
    yield send("response.output_item.done", { output_index: message.outputIndex, item });
    outputItems.push({ outputIndex: message.outputIndex, item });
  }

  for (const it of [...toolItems.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
    yield send("response.function_call_arguments.done", {
      item_id: it.id,
      output_index: it.outputIndex,
      arguments: it.arguments,
    });
    const item = {
      id: it.id,
      type: "function_call",
      status: "completed",
      call_id: it.callId,
      name: it.name,
      arguments: it.arguments,
    };
    yield send("response.output_item.done", { output_index: it.outputIndex, item });
    outputItems.push({ outputIndex: it.outputIndex, item });
  }

  outputItems.sort((a, b) => a.outputIndex - b.outputIndex);
  const u = usage || {};
  const finalResponse = {
    ...baseResponse,
    status: "completed",
    output: outputItems.map((x) => x.item),
    usage: {
      input_tokens: u.prompt_tokens || 0,
      input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens || 0 },
      output_tokens: u.completion_tokens || 0,
      output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens || 0 },
      total_tokens: u.total_tokens || 0,
    },
  };
  if (finishReason === "length") {
    finalResponse.status = "incomplete";
    finalResponse.incomplete_details = { reason: "max_output_tokens" };
  }
  yield send("response.completed", { response: finalResponse });
}