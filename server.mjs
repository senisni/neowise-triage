import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as mockClassify } from "./mock-ai.mjs";

export const TOPICS = new Set(["delivery", "pricing", "other"]);
export const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;

const MANUAL_REVIEW = Object.freeze({ status: "manual_review", topic: null, draft: null });
const INVALID_INPUT = Object.freeze({ status: "invalid_input" });

class InvalidInput extends Error {}

// Ответ модели — внешние данные: HTTP 200 и JSON ещё не значат, что результат годный.
export function parseModelOutput(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "bad_json" };
  }
  if (!data || typeof data !== "object") return { ok: false, reason: "bad_shape" };
  if (!TOPICS.has(data.topic)) return { ok: false, reason: "bad_topic" };
  if (typeof data.draft !== "string" || data.draft.trim() === "") return { ok: false, reason: "empty_draft" };
  return { ok: true, topic: data.topic, draft: data.draft.trim() };
}

// Ждём модель не дольше timeoutMs. Сигнал отменяет запрос у провайдера,
// а гонка с таймером страхует, если провайдер сигнал не учитывает.
async function callModel(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function triage(text, { classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS, log = console } = {}) {
  let raw;
  try {
    raw = await callModel(classify, text, timeoutMs);
  } catch (error) {
    // Текст заявки в лог не пишем: там могут быть данные клиента.
    log.warn(`triage: manual_review, reason=${error?.message === "timeout" ? "timeout" : "model_error"}`);
    return MANUAL_REVIEW;
  }
  const parsed = parseModelOutput(raw);
  if (!parsed.ok) {
    log.warn(`triage: manual_review, reason=${parsed.reason}`);
    return MANUAL_REVIEW;
  }
  return { status: "ready", topic: parsed.topic, draft: parsed.draft };
}

async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new InvalidInput("body too large");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("bad json");
  }
  const text = body?.text;
  if (typeof text !== "string" || text.trim() === "") throw new InvalidInput("empty text");
  return text;
}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export async function createApp({ classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS, log = console } = {}) {
  const html = await readFile(new URL("./index.html", import.meta.url));
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      const text = await readText(request);
      json(response, 200, await triage(text, { classify, timeoutMs, log }));
    } catch (error) {
      if (error instanceof InvalidInput) return json(response, 400, INVALID_INPUT);
      log.error("triage: server_error", error);
      json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  (await createApp()).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
}
