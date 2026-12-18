import test from "node:test";
import assert from "node:assert/strict";
import {
  anthropicToCanonical,
  canonicalToAnthropic,
  anthropicRespToCanonical,
  canonicalToGemini,
  geminiToCanonical,
  geminiRespToCanonical,
  responsesToCanonical,
  canonicalToResponses,
  estimateTokens,
} from "../src/translate.js";

test("anthropic 请求 -> 规范格式（system / tools / tool_use / tool_result）", () => {
  const body = {
    model: "claude-sonnet-4-5",
    max_tokens: 1024,
    system: [{ type: "text", text: "You are helpful." }],
    tools: [
      {
        name: "get_weather",
        description: "get weather",
        input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      },
    ],
    tool_choice: { type: "auto" },
    messages: [
      { role: "user", content: "weather in Changzhou?" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Changzhou" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny 22C" }] },
    ],
  };
  const c = anthropicToCanonical(body);
  assert.equal(c.messages[0].role, "system");
  assert.equal(c.messages[0].content, "You are helpful.");
  assert.equal(c.messages[2].role, "assistant");
  assert.equal(c.messages[2].tool_calls[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(c.messages[2].tool_calls[0].function.arguments), { city: "Changzhou" });
  assert.equal(c.messages[3].role, "tool");
  assert.equal(c.messages[3].tool_call_id, "toolu_1");
  assert.equal(c.messages[3].content, "sunny 22C");
  assert.equal(c.tools[0].function.name, "get_weather");
  assert.equal(c.tool_choice, "auto");
  assert.equal(c.max_tokens, 1024);
});

test("规范格式 -> anthropic 请求（tool 结果合并进 user，max_tokens 默认值）", () => {
  const c = {
    model: "claude-sonnet-4-5",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "ls", arguments: "{\"path\":\"/\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "a.txt" },
      { role: "user", content: [{ type: "text", text: "what is in it" }] },
    ],
    tools: [{ type: "function", function: { name: "ls", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: "required",
    stream: true,
  };
  const a = canonicalToAnthropic(c);
  assert.equal(a.system, "sys");
  assert.equal(a.max_tokens, 8192);
  assert.equal(a.tool_choice.type, "any");
  assert.equal(a.tools[0].name, "ls");
  assert.equal(a.messages[1].role, "assistant");
  assert.equal(a.messages[1].content[0].type, "tool_use");
  assert.deepEqual(a.messages[1].content[0].input, { path: "/" });
  assert.equal(a.messages[2].role, "user");
  assert.equal(a.messages[2].content[0].type, "tool_result");
  assert.equal(a.messages[3].role, "user");
  assert.equal(a.stream, true);
});

test("anthropic 响应 -> 规范响应", () => {
  const resp = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "Hello" },
      { type: "tool_use", id: "toolu_2", name: "calc", input: { x: 1 } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 5 },
  };
  const c = anthropicRespToCanonical(resp, "claude-sonnet-4-5");
  assert.equal(c.object, "chat.completion");
  assert.equal(c.choices[0].message.content, "Hello");
  assert.equal(c.choices[0].message.tool_calls[0].function.name, "calc");
  assert.equal(c.choices[0].finish_reason, "tool_calls");
  assert.equal(c.usage.prompt_tokens, 10);
  assert.equal(c.usage.completion_tokens, 5);
  assert.equal(c.model, "claude-sonnet-4-5");
});

test("规范格式 <-> Gemini 请求/响应", () => {
  const g = canonicalToGemini({
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "1+1?" },
    ],
    tools: [{ type: "function", function: { name: "add", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } } }],
    temperature: 0.2,
    max_tokens: 100,
  });
  assert.equal(g.systemInstruction.parts[0].text, "be brief");
  assert.equal(g.contents[1].role, "model");
  assert.equal(g.generationConfig.maxOutputTokens, 100);
  assert.equal(g.tools[0].functionDeclarations[0].parameters.type, "OBJECT");
  assert.equal(g.tools[0].functionDeclarations[0].parameters.properties.a.type, "NUMBER");

  const c = geminiToCanonical("gemini-2.5-pro", {
    systemInstruction: { parts: [{ text: "sys" }] },
    contents: [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ text: "hi" }, { functionCall: { name: "add", args: { a: 1, b: 2 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "add", response: { result: 3 } } }] },
    ],
    generationConfig: { temperature: 0.5, maxOutputTokens: 50 },
  });
  assert.equal(c.messages[0].content, "sys");
  assert.equal(c.messages[2].tool_calls[0].function.name, "add");
  assert.equal(c.messages[3].role, "tool");
  assert.equal(c.max_tokens, 50);

  const cr = geminiRespToCanonical(
    {
      candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
    },
    "gemini-2.5-pro"
  );
  assert.equal(cr.choices[0].message.content, "answer");
  assert.equal(cr.choices[0].finish_reason, "stop");
  assert.equal(cr.usage.prompt_tokens, 7);
});

test("Responses API 请求 -> 规范格式，规范响应 -> Responses 对象", () => {
  const c = responsesToCanonical({
    model: "gpt-5",
    instructions: "sys",
    max_output_tokens: 256,
    input: [
      { role: "user", content: [{ type: "input_text", text: "weather?" }] },
      { type: "function_call", call_id: "call_9", name: "get_weather", arguments: "{\"city\":\"Changzhou\"}" },
      { type: "function_call_output", call_id: "call_9", output: "sunny" },
    ],
    tools: [{ type: "function", name: "get_weather", description: "d", parameters: { type: "object", properties: {} } }],
  });
  assert.equal(c.messages[0].content, "sys");
  assert.equal(c.messages[1].content, "weather?");
  assert.equal(c.messages[2].tool_calls[0].id, "call_9");
  assert.equal(c.messages[3].role, "tool");
  assert.equal(c.tools[0].function.name, "get_weather");
  assert.equal(c.max_tokens, 256);

  const r = canonicalToResponses(
    {
      id: "x",
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
    "gpt-5",
    {}
  );
  assert.equal(r.object, "response");
  assert.equal(r.output[0].type, "message");
  assert.equal(r.output[0].content[0].text, "hi");
  assert.equal(r.usage.input_tokens, 3);
  assert.equal(r.usage.output_tokens, 2);
});

test("estimateTokens 粗略估算", () => {
  assert.ok(estimateTokens({ messages: [{ role: "user", content: "hello world" }] }) >= 1);
});