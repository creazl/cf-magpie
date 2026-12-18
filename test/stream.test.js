import test from "node:test";
import assert from "node:assert/strict";
import {
  anthropicStreamToCanonical,
  canonicalToAnthropicStream,
  canonicalToOpenAIStream,
  canonicalToResponsesStream,
  canonicalToGeminiStream,
} from "../src/stream.js";

function streamOf(text) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function collect(gen) {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
}

const ctx = { id: "chatcmpl-test", created: 1700000000, model: "test-model" };

test("Anthropic SSE -> 规范 chunk", async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":12}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"calc","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"x\\":1}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");
  const chunks = await collect(anthropicStreamToCanonical(streamOf(sse), ctx));
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
  assert.equal(text, "Hello");
  const toolChunk = chunks.find((c) => c.choices?.[0]?.delta?.tool_calls);
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, "calc");
  const last = chunks[chunks.length - 1];
  assert.equal(last.choices[0].finish_reason, "tool_calls");
  assert.equal(last.usage.prompt_tokens, 12);
  assert.equal(last.usage.completion_tokens, 4);
});

test("规范 chunk -> Anthropic SSE", async () => {
  async function* gen() {
    yield { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } };
  }
  const out = (await collect(canonicalToAnthropicStream(gen(), ctx))).join("");
  assert.match(out, /event: message_start/);
  assert.match(out, /"type":"content_block_delta"/);
  assert.match(out, /"text":"Hi"/);
  assert.match(out, /"stop_reason":"end_turn"/);
  assert.match(out, /event: message_stop/);
});

test("规范 chunk -> OpenAI SSE（以 [DONE] 结尾）", async () => {
  async function* gen() {
    yield { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  }
  const out = (await collect(canonicalToOpenAIStream(gen(), ctx))).join("");
  assert.match(out, /data: \{"id"/);
  assert.match(out, /"content":"ok"/);
  assert.match(out, /data: \[DONE\]/);
});

test("规范 chunk -> Responses SSE", async () => {
  async function* gen() {
    yield { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } };
  }
  const out = (await collect(canonicalToResponsesStream(gen(), ctx))).join("");
  assert.match(out, /event: response.created/);
  assert.match(out, /event: response.output_text\.delta/);
  assert.match(out, /"delta":"Hello"/);
  assert.match(out, /event: response.completed/);
  assert.match(out, /"status":"completed"/);
});

test("规范 chunk -> Gemini SSE", async () => {
  async function* gen() {
    yield { choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } };
  }
  const out = (await collect(canonicalToGeminiStream(gen(), ctx))).join("");
  assert.match(out, /"text":"Hi"/);
  assert.match(out, /"finishReason":"STOP"/);
});