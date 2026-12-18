// 协议转换：Anthropic Messages / Google Gemini / OpenAI Responses  <->  规范格式（OpenAI Chat Completions）
import { newId } from "./util.js";

export function contentToText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text || "" : ""))
      .join("");
  }
  return "";
}

export function safeParseJson(s) {
  if (s == null) return {};
  if (typeof s === "object") return s;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function openAIFinishFromAnthropic(stop) {
  switch (stop) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "stop";
  }
}

export function anthropicStopFromOpenAI(finish) {
  switch (finish) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

export function openAIFinishFromGemini(reason) {
  switch (reason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return "stop";
  }
}

// ---------------------------------------------------------------- Anthropic

export function anthropicToCanonical(body) {
  const messages = [];
  let system = body.system;
  if (Array.isArray(system)) system = system.map((b) => b?.text || "").join("\n");
  if (system) messages.push({ role: "system", content: system });

  for (const m of body.messages || []) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    if (m.role === "assistant") {
      const texts = [];
      const toolCalls = [];
      for (const b of m.content) {
        if (b.type === "text") texts.push(b.text || "");
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id || newId("toolu_"),
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      const msg = { role: "assistant", content: texts.join("") };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      if (msg.content === "" && !toolCalls.length) continue;
      messages.push(msg);
    } else {
      const toolMsgs = [];
      const parts = [];
      for (const b of m.content) {
        if (b.type === "tool_result") {
          let c = b.content;
          if (Array.isArray(c)) c = c.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n");
          toolMsgs.push({
            role: "tool",
            tool_call_id: b.tool_use_id || "",
            content: typeof c === "string" ? c : JSON.stringify(c ?? ""),
          });
        } else if (b.type === "text") {
          if (b.text) parts.push({ type: "text", text: b.text });
        } else if (b.type === "image" && b.source) {
          const url =
            b.source.type === "base64"
              ? `data:${b.source.media_type || "image/png"};base64,${b.source.data}`
              : b.source.url;
          if (url) parts.push({ type: "image_url", image_url: { url } });
        }
      }
      messages.push(...toolMsgs);
      if (parts.length) {
        messages.push({
          role: "user",
          content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts,
        });
      }
    }
  }

  const out = { model: body.model, messages, stream: Boolean(body.stream) };
  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;

  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools
      .filter((t) => t && t.name)
      .map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.input_schema || { type: "object", properties: {} },
        },
      }));
    if (tools.length) {
      out.tools = tools;
      const tc = body.tool_choice;
      if (tc?.type === "auto") out.tool_choice = "auto";
      else if (tc?.type === "any") out.tool_choice = "required";
      else if (tc?.type === "none") out.tool_choice = "none";
      else if (tc?.type === "tool" && tc.name) {
        out.tool_choice = { type: "function", function: { name: tc.name } };
      }
    }
  }
  return out;
}

function imageUrlToAnthropicBlock(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || "");
  if (m) {
    return { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } };
  }
  return { type: "image", source: { type: "url", url } };
}

export function canonicalToAnthropic(body, { defaultMaxTokens = 8192 } = {}) {
  const systemParts = [];
  const anth = [];

  const pushToolResult = (block) => {
    const last = anth[anth.length - 1];
    if (last && last.__tool) last.content.push(block);
    else anth.push({ role: "user", content: [block], __tool: true });
  };

  for (const m of body.messages || []) {
    if (m.role === "system" || m.role === "developer") {
      const t = contentToText(m.content);
      if (t) systemParts.push(t);
      continue;
    }
    if (m.role === "tool") {
      pushToolResult({
        type: "tool_result",
        tool_use_id: m.tool_call_id || m.name || "unknown",
        content: typeof m.content === "string" ? m.content : contentToText(m.content),
      });
      continue;
    }
    if (m.role === "user") {
      const blocks = [];
      if (typeof m.content === "string") {
        if (m.content) blocks.push({ type: "text", text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === "text" && p.text) blocks.push({ type: "text", text: p.text });
          else if (p.type === "image_url" && p.image_url?.url)
            blocks.push(imageUrlToAnthropicBlock(p.image_url.url));
        }
      }
      if (!blocks.length) continue;
      anth.push({ role: "user", content: blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks });
      continue;
    }
    if (m.role === "assistant") {
      const blocks = [];
      if (typeof m.content === "string" && m.content) blocks.push({ type: "text", text: m.content });
      else if (Array.isArray(m.content)) {
        for (const p of m.content) if (p.type === "text" && p.text) blocks.push({ type: "text", text: p.text });
      }
      for (const tc of m.tool_calls || []) {
        blocks.push({
          type: "tool_use",
          id: tc.id || newId("toolu_"),
          name: tc.function?.name || tc.name || "tool",
          input: safeParseJson(tc.function?.arguments ?? tc.arguments),
        });
      }
      if (!blocks.length) continue;
      anth.push({ role: "assistant", content: blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks });
    }
  }

  const clean = anth.map((m) => {
    const { __tool, ...rest } = m;
    return rest;
  });

  const out = {
    model: body.__upstreamModel || body.model,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? defaultMaxTokens,
    messages: clean,
    stream: Boolean(body.stream),
  };
  if (systemParts.length) out.system = systemParts.join("\n\n");
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stop != null) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];

  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t) => ({
      name: t.function?.name || t.name,
      description: t.function?.description || t.description || "",
      input_schema: t.function?.parameters || t.input_schema || { type: "object", properties: {} },
    }));
    const tc = body.tool_choice;
    if (tc === "auto") out.tool_choice = { type: "auto" };
    else if (tc === "required") out.tool_choice = { type: "any" };
    else if (tc === "none") out.tool_choice = { type: "none" };
    else if (tc?.type === "function") out.tool_choice = { type: "tool", name: tc.function?.name || tc.name };
  }
  if (body.stream) out.stream = true;
  return out;
}

export function anthropicRespToCanonical(resp, model) {
  let text = "";
  let reasoning = "";
  const toolCalls = [];
  for (const b of resp.content || []) {
    if (b.type === "text") text += b.text || "";
    else if (b.type === "thinking") reasoning += b.thinking || "";
    else if (b.type === "tool_use") {
      toolCalls.push({
        id: b.id || newId("toolu_"),
        type: "function",
        function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      });
    }
  }
  const message = {
    role: "assistant",
    content: toolCalls.length ? text || null : text,
  };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning_content = reasoning;

  const u = resp.usage || {};
  const prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const completion = u.output_tokens || 0;
  return {
    id: resp.id || newId("chatcmpl-"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: openAIFinishFromAnthropic(resp.stop_reason) }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

// ---------------------------------------------------------------- Gemini

function toGeminiSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (["$schema", "additionalProperties", "$id", "$defs", "definitions"].includes(k)) continue;
    if (k === "type" && typeof v === "string") out.type = v.toUpperCase();
    else if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else if (k === "items") out.items = toGeminiSchema(v);
    else if (k === "anyOf" || k === "oneOf" || k === "allOf") out[k] = v.map(toGeminiSchema);
    else out[k] = v;
  }
  return out;
}

function geminiContentParts(content) {
  const parts = [];
  if (typeof content === "string") {
    if (content) parts.push({ text: content });
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const p of content) {
    if (p.type === "text" && p.text) parts.push({ text: p.text });
    else if (p.type === "image_url" && p.image_url?.url) {
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(p.image_url.url);
      if (m) parts.push({ inlineData: { mimeType: m[1], data: m[2] } });
      else parts.push({ fileData: { mimeType: "image/jpeg", fileUri: p.image_url.url } });
    }
  }
  return parts;
}

export function canonicalToGemini(body) {
  const systemParts = [];
  const contents = [];
  for (const m of body.messages || []) {
    if (m.role === "system" || m.role === "developer") {
      const t = contentToText(m.content);
      if (t) systemParts.push(t);
      continue;
    }
    if (m.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: m.name || m.tool_call_id || "tool",
              response: { content: typeof m.content === "string" ? m.content : contentToText(m.content) },
            },
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      const parts = geminiContentParts(m.content);
      for (const tc of m.tool_calls || []) {
        parts.push({
          functionCall: {
            name: tc.function?.name || tc.name || "tool",
            args: safeParseJson(tc.function?.arguments ?? tc.arguments),
          },
        });
      }
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    const parts = geminiContentParts(m.content);
    if (parts.length) contents.push({ role: "user", parts });
  }

  const out = { contents };
  if (systemParts.length) out.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = [
      {
        functionDeclarations: body.tools.map((t) => ({
          name: t.function?.name || t.name,
          description: t.function?.description || t.description || "",
          parameters: toGeminiSchema(t.function?.parameters || t.input_schema || { type: "object", properties: {} }),
        })),
      },
    ];
    const tc = body.tool_choice;
    if (tc === "required") out.toolConfig = { functionCallingConfig: { mode: "ANY" } };
    else if (tc === "none") out.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    else if (tc?.type === "function") {
      out.toolConfig = {
        functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tc.function?.name || tc.name] },
      };
    }
  }
  const gc = {};
  if (body.temperature != null) gc.temperature = body.temperature;
  if (body.top_p != null) gc.topP = body.top_p;
  if (body.max_tokens != null) gc.maxOutputTokens = body.max_tokens;
  else if (body.max_completion_tokens != null) gc.maxOutputTokens = body.max_completion_tokens;
  if (body.stop != null) gc.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Object.keys(gc).length) out.generationConfig = gc;
  return out;
}

export function geminiToCanonical(model, body) {
  const messages = [];
  const sys = body.systemInstruction || body.system_instruction;
  if (sys?.parts) {
    const t = sys.parts.map((p) => p.text || "").filter(Boolean).join("\n");
    if (t) messages.push({ role: "system", content: t });
  }
  for (const c of body.contents || []) {
    const role = c.role === "model" ? "assistant" : "user";
    const parts = [];
    const toolCalls = [];
    const toolMsgs = [];
    for (const p of c.parts || []) {
      if (typeof p.text === "string") {
        if (p.thought) continue;
        parts.push({ type: "text", text: p.text });
      } else if (p.inlineData || p.inline_data) {
        const d = p.inlineData || p.inline_data;
        parts.push({
          type: "image_url",
          image_url: { url: `data:${d.mimeType || d.mime_type || "image/png"};base64,${d.data}` },
        });
      } else if (p.fileData || p.file_data) {
        const d = p.fileData || p.file_data;
        parts.push({ type: "image_url", image_url: { url: d.fileUri || d.file_uri } });
      } else if (p.functionCall || p.function_call) {
        const fc = p.functionCall || p.function_call;
        toolCalls.push({
          id: newId("call_"),
          type: "function",
          function: { name: fc.name, arguments: JSON.stringify(fc.args ?? {}) },
        });
      } else if (p.functionResponse || p.function_response) {
        const fr = p.functionResponse || p.function_response;
        const resp = fr.response;
        toolMsgs.push({
          role: "tool",
          tool_call_id: fr.id || fr.name || "tool",
          name: fr.name || "tool",
          content: typeof resp === "string" ? resp : JSON.stringify(resp ?? {}),
        });
      }
    }
    if (toolMsgs.length) messages.push(...toolMsgs);
    if (toolCalls.length) {
      messages.push({ role: "assistant", content: parts.map((x) => x.text || "").join(""), tool_calls: toolCalls });
    } else if (parts.length) {
      messages.push({
        role,
        content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts,
      });
    }
  }
  const out = { model, messages, stream: Boolean(body.stream) || /streamGenerateContent/.test(body.__action || "") };
  const gc = body.generationConfig || body.generation_config || {};
  if (gc.temperature != null) out.temperature = gc.temperature;
  if (gc.topP != null) out.top_p = gc.topP;
  if (gc.maxOutputTokens != null) out.max_tokens = gc.maxOutputTokens;
  if (gc.stopSequences) out.stop = gc.stopSequences;
  if (Array.isArray(body.tools) && body.tools[0]?.functionDeclarations) {
    out.tools = body.tools[0].functionDeclarations.map((f) => ({
      type: "function",
      function: { name: f.name, description: f.description || "", parameters: f.parameters || { type: "object", properties: {} } },
    }));
  }
  return out;
}

export function geminiRespToCanonical(resp, model) {
  const cand = resp.candidates?.[0];
  let text = "";
  let reasoning = "";
  const toolCalls = [];
  for (const p of cand?.content?.parts || []) {
    if (p.thought) {
      reasoning += p.text || "";
      continue;
    }
    if (typeof p.text === "string") text += p.text;
    if (p.functionCall) {
      toolCalls.push({
        id: newId("call_"),
        type: "function",
        function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
      });
    }
  }
  const message = { role: "assistant", content: toolCalls.length ? text || null : text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning_content = reasoning;

  const um = resp.usageMetadata || {};
  const prompt = um.promptTokenCount || 0;
  const completion = (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0);
  return {
    id: newId("chatcmpl-"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: openAIFinishFromGemini(cand?.finishReason) }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: um.totalTokenCount || prompt + completion },
  };
}

// ---------------------------------------------------------------- OpenAI Responses API

function responsesContentToCanonical(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const p of content) {
    if (typeof p === "string") parts.push({ type: "text", text: p });
    else if (p.type === "input_text" || p.type === "output_text" || p.type === "text")
      parts.push({ type: "text", text: p.text || "" });
    else if (p.type === "input_image") {
      const url = p.image_url || p.url;
      if (url) parts.push({ type: "image_url", image_url: { url } });
    }
  }
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text;
  return parts;
}

export function responsesToCanonical(body) {
  const messages = [];
  if (body.instructions) messages.push({ role: "system", content: body.instructions });

  const input = body.input;
  if (typeof input === "string") messages.push({ role: "user", content: input });
  else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
        continue;
      }
      if (item.type === "function_call") {
        const last = messages[messages.length - 1];
        const call = {
          id: item.call_id || item.id || newId("call_"),
          type: "function",
          function: {
            name: item.name,
            arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
          },
        };
        if (last && last.role === "assistant") {
          (last.tool_calls ||= []).push(call);
        } else {
          messages.push({ role: "assistant", content: "", tool_calls: [call] });
        }
        continue;
      }
      if (item.type === "function_call_output") {
        messages.push({
          role: "tool",
          tool_call_id: item.call_id || item.id || "call",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
        });
        continue;
      }
      if (item.type === "reasoning") continue;
      if (item.role) {
        messages.push({
          role: item.role === "developer" ? "system" : item.role,
          content: responsesContentToCanonical(item.content),
        });
      }
    }
  }

  const out = { model: body.model, messages, stream: Boolean(body.stream) };
  if (body.max_output_tokens != null) out.max_tokens = body.max_output_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && (t.type === "function" || t.name))
      .map((t) => {
        const fn = t.function || t;
        return {
          type: "function",
          function: { name: fn.name, description: fn.description || "", parameters: fn.parameters || { type: "object", properties: {} } },
        };
      });
  }
  const tc = body.tool_choice;
  if (tc) {
    if (typeof tc === "string") out.tool_choice = tc;
    else if (tc.type === "function") out.tool_choice = { type: "function", function: { name: tc.name || tc.function?.name } };
  }
  return out;
}

export function canonicalToResponses(resp, model, reqBody = {}) {
  const choice = resp.choices?.[0];
  const msg = choice?.message || {};
  const output = [];
  const textParts = [];
  if (msg.content) textParts.push({ type: "output_text", text: msg.content, annotations: [] });
  if (textParts.length || !(msg.tool_calls?.length)) {
    output.push({
      id: newId("msg_"),
      type: "message",
      status: "completed",
      role: "assistant",
      content: textParts.length ? textParts : [{ type: "output_text", text: "", annotations: [] }],
    });
  }
  for (const tc of msg.tool_calls || []) {
    output.push({
      id: newId("fc_"),
      type: "function_call",
      status: "completed",
      call_id: tc.id || newId("call_"),
      name: tc.function?.name || "",
      arguments: tc.function?.arguments ?? "",
    });
  }
  const u = resp.usage || {};
  return {
    id: newId("resp_"),
    object: "response",
    created_at: resp.created || Math.floor(Date.now() / 1000),
    status: "completed",
    error: null,
    incomplete_details: null,
    model: model,
    output,
    parallel_tool_calls: true,
    temperature: reqBody.temperature ?? 1,
    top_p: reqBody.top_p ?? 1,
    tool_choice: reqBody.tool_choice ?? "auto",
    tools: reqBody.tools ?? [],
    usage: {
      input_tokens: u.prompt_tokens || 0,
      input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens || 0 },
      output_tokens: u.completion_tokens || 0,
      output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens || 0 },
      total_tokens: u.total_tokens || 0,
    },
  };
}

// ---------------------------------------------------------------- token 估算

export function estimateTokens(body) {
  let chars = 0;
  const add = (x) => {
    if (typeof x === "string") chars += x.length;
    else if (Array.isArray(x)) x.forEach(add);
    else if (x && typeof x === "object") for (const v of Object.values(x)) add(v);
  };
  add(body.system);
  add(body.messages);
  add(body.input);
  add(body.instructions);
  add(body.tools);
  add(body.contents);
  return Math.max(1, Math.ceil(chars / 4));
}