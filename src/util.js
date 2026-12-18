// 通用小工具：ID、JSON 响应、SSE 解析

export function newId(prefix = "") {
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  return `${prefix}${rand}`;
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

export function errorJson(message, status = 400, type = "invalid_request_error", extra = {}) {
  return json({ error: { message, type, ...extra } }, status);
}

export function anthropicError(message, status = 400, type = "invalid_request_error") {
  return json({ type: "error", error: { type, message } }, status);
}

export function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers":
      "authorization, x-api-key, content-type, anthropic-version, anthropic-beta, x-goog-api-key, x-magpie-session, cf-aig-gateway-id",
  };
}

export function withCors(resp) {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
  return new Response(resp.body, { status: resp.status, headers });
}

// 把 fetch 返回的 SSE 流解析成 {event, data} 序列
export async function* parseSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        let event = null;
        const dataLines = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) yield { event, data: dataLines.join("\n") };
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

export function sseFormat(event, data) {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`;
}

// 由异步生成器构造 SSE Response
export function sseResponse(generator, extraHeaders = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of generator) {
          controller.enqueue(encoder.encode(chunk));
        }
      } catch (err) {
        // 流已经开始后无法改状态码，只能把错误作为 SSE 注释/事件送出
        try {
          controller.enqueue(
            encoder.encode(sseFormat("error", { error: { message: String(err?.message || err), type: "api_error" } }))
          );
        } catch {}
      } finally {
        try {
          controller.close();
        } catch {}
      }
    },
    cancel() {},
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}