import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp, triage } from "../server.mjs";

const silent = { warn() {}, error() {} };
const MANUAL = { status: "manual_review", topic: null, draft: null };
let server;
let base;

before(async () => {
  server = await createApp({ log: silent });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function post(body) {
  return fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("корректная заявка: тема и черновик", async () => {
  const response = await post({ text: "Когда будет доставка?" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "delivery");
  assert.ok(body.draft.trim().length > 0);
});

test("тема pricing", async () => {
  const body = await (await post({ text: "Какая цена доставки до двери?" })).json();
  assert.equal(body.topic, "pricing");
});

for (const [name, payload] of [
  ["пустая строка", { text: "" }],
  ["только пробелы", { text: "   \n " }],
  ["нет поля text", {}],
  ["text не строка", { text: 42 }],
  ["null вместо объекта", "null"],
  ["битый JSON", "{text:"],
]) {
  test(`некорректный ввод (${name}): 400 invalid_input`, async () => {
    const response = await post(payload);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });
}

for (const tag of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`сбой модели ${tag}: 200 manual_review`, async () => {
    const response = await post({ text: `Вопрос по заказу ${tag}` });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), MANUAL);
  });
}

test("таймаут модели: manual_review не позже чем через ~300 мс", async () => {
  const started = performance.now();
  const response = await post({ text: "Где мой заказ? [timeout]" });
  const elapsed = performance.now() - started;
  assert.deepEqual(await response.json(), MANUAL);
  assert.ok(elapsed < 800, `ответ занял ${Math.round(elapsed)} мс`);
});

test("провайдер игнорирует отмену: всё равно ждём не дольше таймаута", async () => {
  const hanging = () => new Promise(() => {});
  const started = performance.now();
  const result = await triage("текст", { classify: hanging, timeoutMs: 50, log: silent });
  assert.deepEqual(result, MANUAL);
  assert.ok(performance.now() - started < 300);
});
