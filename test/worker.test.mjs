// The Worker's own routes, driven directly rather than through a browser.
//
// Everything here is about the password gate and the media token, which is
// Worker-side code the browser suite cannot reach: session.test.mjs runs
// against a stub of this file, so the real signing has to be exercised
// somewhere else.
//
// No Playwright, no network, no API keys. The Workers runtime globals these
// routes depend on — Request, Response, crypto.subtle, btoa — are all present
// in Node 18+, so the module is imported and its fetch handler called.
//
//   node --test test/worker.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

const PASSWORD = "correct horse battery staple";
const env = { APP_PASSWORD: PASSWORD, PRUNA_API_KEY: "test-key" };
const open = {}; // no APP_PASSWORD: the gate is disabled

const call = (path, { password, ...init } = {}, e = env) =>
  worker.fetch(
    new Request("https://patchbay.test" + path, {
      ...init,
      headers: { ...(init.headers || {}), ...(password ? { "x-app-password": password } : {}) },
    }),
    e
  );

const tokenFor = async (e = env) => {
  const res = await call("/api/token", { password: e.APP_PASSWORD }, e);
  assert.equal(res.status, 200);
  return await res.json();
};

test("/api/config answers before the gate, and says a gate exists", async () => {
  const res = await call("/api/config");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authRequired, true);
  assert.ok(Array.isArray(body.models) && body.models.length > 0);
});

test("a gated route refuses a request with no password", async () => {
  const res = await call("/api/token");
  assert.equal(res.status, 401);
});

test("a gated route refuses the wrong password", async () => {
  const res = await call("/api/token", { password: PASSWORD + "!" });
  assert.equal(res.status, 401);
});

test("/api/token mints a token only for a caller holding the password", async () => {
  const { token, expiresAt } = await tokenFor();
  assert.match(token, /^\d+\.[A-Za-z0-9_-]+$/);
  assert.ok(expiresAt > Date.now(), "the token should not arrive already expired");
  assert.equal(token.split(".")[0], String(expiresAt));
});

test("with no gate configured there is nothing to sign", async () => {
  const res = await call("/api/token", {}, open);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { token: null, expiresAt: 0 });
});

// /api/result is the one route reached without a header, because <img>,
// <video> and download links cannot send one. Each case below stops at the
// auth decision: a 400 for the missing `url` param means the request got past
// the gate, which is exactly what is being asserted. Nothing leaves the
// machine either way.
test("/api/result rejects a request carrying neither header nor token", async () => {
  const res = await call("/api/result?url=https%3A%2F%2Ffiles.pruna.ai%2Fx.png");
  assert.equal(res.status, 401);
});

test("/api/result accepts a freshly minted token", async () => {
  const { token } = await tokenFor();
  const res = await call("/api/result?t=" + encodeURIComponent(token));
  assert.equal(res.status, 400, "past the gate, and stopped on the missing url param");
  assert.match((await res.json()).error, /Missing url param/);
});

test("/api/result rejects an expired token", async () => {
  const { token } = await tokenFor();
  const sig = token.split(".")[1];
  const stale = `${Date.now() - 1000}.${sig}`;
  const res = await call("/api/result?t=" + encodeURIComponent(stale));
  assert.equal(res.status, 401);
});

test("/api/result rejects a token whose expiry has been pushed out", async () => {
  // The forgery this is really about: take a valid signature and try to make it
  // last longer. The expiry is what is signed, so moving it breaks the pair.
  const { token, expiresAt } = await tokenFor();
  const forged = `${expiresAt + 60 * 60 * 1000}.${token.split(".")[1]}`;
  const res = await call("/api/result?t=" + encodeURIComponent(forged));
  assert.equal(res.status, 401);
});

test("/api/result rejects a token signed under a different password", async () => {
  const { token } = await tokenFor({ ...env, APP_PASSWORD: "some other password" });
  const res = await call("/api/result?t=" + encodeURIComponent(token));
  assert.equal(res.status, 401);
});

test("/api/result rejects malformed tokens rather than throwing", async () => {
  for (const bad of ["", ".", "abc", "abc.def", ".sig", "123", `${Date.now() + 1000}.`]) {
    const res = await call("/api/result?t=" + encodeURIComponent(bad));
    assert.equal(res.status, 401, `expected 401 for ${JSON.stringify(bad)}`);
  }
});

test("a token is no use on any route other than /api/result", async () => {
  // It authorises reading media the caller was already shown, nothing else.
  const { token } = await tokenFor();
  for (const path of ["/api/generate", "/api/upload", "/api/judge", "/api/neurons", "/api/status"]) {
    const res = await call(`${path}?t=${encodeURIComponent(token)}`, { method: "GET" });
    assert.equal(res.status, 401, `${path} should not accept a media token`);
  }
});

test("the password is no longer accepted as a query param", async () => {
  // What this change is for: the URL of every image the app loaded used to
  // carry the password itself, and Workers observability records request URLs.
  const res = await call("/api/result?pw=" + encodeURIComponent(PASSWORD));
  assert.equal(res.status, 401);
});

test("with no gate configured /api/result needs no token at all", async () => {
  const res = await call("/api/result", {}, open);
  assert.equal(res.status, 400, "no gate to pass, so it stops on the missing url param");
});

// Improve, Describe and the chat answer as server-sent events. A model asked to
// stream answers with Workers AI's own SSE body; these build one from chunks
// and read the Worker's events back.
const sse = (...chunks) =>
  new Response(chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("")).body;

const readEvents = async (res) =>
  (await res.text())
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => ({ event: /^event: (.*)$/m.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));

// The `done` payload, or the `error` one, whichever ended the stream.
const outcome = (events) => events.find((e) => e.event === "done" || e.event === "error");

// A fake binding: streamed calls get `chunks` as SSE, buffered ones `buffered`.
const fakeAI = (chunks, buffered, record) => ({
  run: async (model, input) => {
    record({ model, input });
    return input.stream ? sse(...chunks) : buffered;
  },
});

const postTool = (path, body, aiEnv) =>
  call(path, {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, aiEnv);

// /api/describe builds a different payload per vision model, and the browser
// suite stubs this file, so the payloads themselves can only be checked here.
// A fake AI binding records what the model was handed.
const describeWith = async (body) => {
  let seen = null;
  const aiEnv = { ...env, AI: fakeAI([{ response: "ok" }, { response: "", usage: { neurons: 2 } }, "[DONE]"], { description: "ok" }, (s) => (seen = s)) };
  const res = await postTool("/api/describe", body, aiEnv);
  assert.equal(res.status, 200);
  const end = outcome(await readEvents(res));
  assert.equal(end.event, "done", JSON.stringify(end.data));
  assert.equal(end.data.description, "ok");
  return seen;
};

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

test("Moondream captions with the caption task when nothing was asked", async () => {
  const seen = await describeWith({ image_b64: PIXEL, model: "@cf/moondream/moondream3.1-9B-A2B" });
  assert.equal(seen.input.task, "caption");
  assert.equal(seen.input.stream, false, "streaming would not come back as one JSON body");
});

test("Describe ignores a question and always captions", async () => {
  // Questions moved to the chat, which keeps the thread. A stray question or
  // prompt must not turn a caption into an answer about what was asked for.
  const seen = await describeWith({
    image_b64: PIXEL,
    model: "@cf/meta/llama-4-scout-17b-16e-instruct",
    question: "does this match?",
    prompt: "a neon cat on a rooftop",
  });
  assert.doesNotMatch(seen.input.messages[0].content[0].text, /neon cat|does this match/);
});

test("a chat vision model gets the image as an image_url part beside the text", async () => {
  const seen = await describeWith({
    image_b64: PIXEL,
    mime: "image/png",
    model: "@cf/meta/llama-4-scout-17b-16e-instruct",
  });
  const [text, image] = seen.input.messages[0].content;
  assert.equal(text.type, "text");
  assert.match(text.text, /Describe this image/);
  assert.equal(image.type, "image_url");
  assert.equal(image.image_url.url, "data:image/png;base64," + PIXEL);
  assert.equal(seen.input.chat_template_kwargs, undefined, "no knob declared, none sent");
});

test("a vision model with thinking off says so, and one with an effort sends it", async () => {
  // Without these, both returned null content at their token budgets.
  const qwen = await describeWith({ image_b64: PIXEL, model: "@cf/qwen/qwen3.8-27b" });
  assert.deepEqual(qwen.input.chat_template_kwargs, { enable_thinking: false });
  const gemma = await describeWith({ image_b64: PIXEL, model: "@cf/google/gemma-4-26b-a4b-it" });
  assert.deepEqual(gemma.input.chat_template_kwargs, { enable_thinking: false });
  assert.equal(gemma.input.max_tokens, 1024);
});

test("Describe's instruction is editable, for every kind of vision model", async () => {
  const settings = { system: "Name the colours only." };
  const scout = await describeWith({ image_b64: PIXEL, model: "@cf/meta/llama-4-scout-17b-16e-instruct", settings: { ...settings, maxTokens: 300 } });
  assert.equal(scout.input.messages[0].content[0].text, "Name the colours only.");
  assert.equal(scout.input.max_tokens, 300);
  assert.equal(scout.input.stream, true);
  // Moondream's caption task takes no text, so a custom instruction becomes a query.
  const moon = await describeWith({ image_b64: PIXEL, model: "@cf/moondream/moondream3.1-9B-A2B", settings });
  assert.equal(moon.input.task, "query");
  assert.equal(moon.input.question, "Name the colours only.");
  assert.equal(moon.input.reasoning, false);
});

const improveWith = async (model, settings) => {
  let seen = null;
  const chunks = [{ choices: [{ delta: { content: "rewritten" } }] }, { response: "", usage: { neurons: 3 } }, "[DONE]"];
  const aiEnv = { ...env, AI: fakeAI(chunks, null, (s) => (seen = s)) };
  const res = await postTool("/api/improve-prompt", { prompt: "a old lighthouse", model, settings }, aiEnv);
  assert.equal(res.status, 200);
  assert.deepEqual(outcome(await readEvents(res)), { event: "done", data: { prompt: "rewritten", neurons: 3 } });
  return seen;
};

test("Improve sends each model's reasoning knobs and nothing to models without them", async () => {
  const gemma = await improveWith("@cf/google/gemma-4-26b-a4b-it");
  assert.deepEqual(gemma.input.chat_template_kwargs, { enable_thinking: false });
  assert.equal(gemma.input.max_tokens, 320);
  const glm = await improveWith("@cf/zai-org/glm-5.3");
  assert.equal(glm.input.reasoning_effort, "low");
  const llama = await improveWith("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(llama.input.max_tokens, 320);
  assert.equal(llama.input.chat_template_kwargs, undefined);
  assert.equal(llama.input.reasoning_effort, undefined);
});

test("the img2img model the account cannot reach is no longer offered", async () => {
  const res = await call("/api/generate", {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "cf-sd15-img2img", input: { prompt: "x" } }),
  });
  assert.equal(res.status, 400);
});

const generateWith = async (model, input, output) => {
  let seen = null;
  const aiEnv = { ...env, AI: { run: async (m, i) => ((seen = { model: m, input: i }), output) } };
  const res = await call("/api/generate", {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input }),
  }, aiEnv);
  return { seen, status: res.status, body: await res.json() };
};

test("Aura's raw MP3 stream comes back as an audio data URI", async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04]); // "ID3"
  const { seen, status, body } = await generateWith(
    "cf-aura-2-en",
    { text: "hello", speaker: "luna" },
    new Response(mp3).body
  );
  assert.equal(status, 200);
  assert.equal(seen.model, "@cf/deepgram/aura-2-en");
  assert.deepEqual(seen.input, { text: "hello", speaker: "luna" });
  assert.equal(body.images[0], "data:audio/mpeg;base64,SUQzBA==");
});

const chatWith = async (body, chunks = [{ choices: [{ delta: { content: "a reply" } }] }, { response: "", usage: { neurons: 7.5 } }, "[DONE]"], extraEnv = {}, buffered = null) => {
  let seen = null;
  const aiEnv = { ...env, ...extraEnv, AI: fakeAI(chunks, buffered, (s) => (seen = s)) };
  const res = await postTool("/api/chat", body, aiEnv);
  if (res.headers.get("content-type").includes("application/json")) return { seen, status: res.status, body: await res.json() };
  const events = await readEvents(res);
  const end = outcome(events);
  return { seen, status: res.status, events, body: end.data, ended: end.event };
};

test("chat sends the system instruction and the whole thread, and reports neurons", async () => {
  const { seen, status, body } = await chatWith({
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "shorter" },
    ],
  });
  assert.equal(status, 200);
  assert.equal(seen.input.messages[0].role, "system");
  assert.match(seen.input.messages[0].content, /refine prompts for image and video generation/);
  assert.deepEqual(seen.input.messages.slice(1).map((m) => m.content), ["hi", "hello", "shorter"]);
  assert.equal(seen.input.stream, true);
  assert.deepEqual(body, { reply: "a reply", neurons: 7.5, sawImages: 0 });
});

test("chat streams the reply as it arrives, with reasoning kept out of it", async () => {
  // Distill-style models write their thinking inline, and the <think> tag can arrive split.
  const inline = await chatWith(
    { model: "@cf/qwen/qwen3.8-27b", messages: [{ role: "user", content: "hi" }] },
    [{ response: "<thi" }, { response: "nk>pondering" }, { response: "</think>Hel" }, { response: "lo" }, { response: "", usage: { neurons: 4 } }, "[DONE]"]
  );
  assert.equal(inline.events[0].event, "ping", "a ping goes out before anything else");
  assert.equal(inline.ended, "done");
  assert.equal(inline.body.reply, "Hello");
  let shown = "";
  for (const e of inline.events) {
    if (e.event === "delta") shown += e.data.text;
    if (e.event === "reset") shown = e.data.text;
  }
  assert.equal(shown, "Hello", "what the browser assembled matches the reply");

  // The OpenAI-style shape carries reasoning in its own delta field.
  const split = await chatWith(
    { model: "@cf/zai-org/glm-4.7-flash", messages: [{ role: "user", content: "hi" }] },
    [
      { choices: [{ delta: { reasoning_content: "hmm" } }] },
      { choices: [{ delta: { content: "Hi " } }] },
      { choices: [{ delta: { content: "there" } }] },
      { response: "", usage: { neurons: 6 } },
      "[DONE]",
    ]
  );
  assert.deepEqual(split.body, { reply: "Hi there", neurons: 6, sawImages: 0 });
});

test("a model that goes quiet ends the chat with an error instead of hanging", async () => {
  const silent = { run: async () => new ReadableStream({ start() {} }) };
  const aiEnv = { ...env, AI: silent, MODEL_IDLE_MS: "60" };
  const res = await postTool("/api/chat", { model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", messages: [{ role: "user", content: "hi" }] }, aiEnv);
  const end = outcome(await readEvents(res));
  assert.equal(end.event, "error");
  assert.match(end.data.error, /stopped responding/);
});

test("chat hands every ticked image to a model that can see", async () => {
  const { seen, body } = await chatWith({
    model: "@cf/google/gemma-4-26b-a4b-it",
    messages: [{ role: "user", content: "compare them" }],
    images: [{ b64: PIXEL, mime: "image/png" }, { b64: PIXEL, mime: "image/jpeg" }],
  });
  const parts = seen.input.messages[1].content;
  assert.deepEqual(parts.map((p) => p.type), ["text", "image_url", "image_url"]);
  assert.equal(parts[2].image_url.url, "data:image/jpeg;base64," + PIXEL);
  assert.equal(body.sawImages, 2);
});

test("chat puts the prompt and image on the newest message only", async () => {
  const { seen } = await chatWith({
    model: "@cf/meta/llama-4-scout-17b-16e-instruct",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "does it match?" },
    ],
    prompt: "a neon cat",
    image_b64: PIXEL,
    mime: "image/png",
  });
  assert.equal(seen.input.messages[1].content, "hi");
  const [text, image] = seen.input.messages[3].content;
  assert.match(text.text, /My current prompt:[\s\S]*a neon cat[\s\S]*does it match\?/);
  assert.equal(image.image_url.url, "data:image/png;base64," + PIXEL);
});

test("chat never hands an image to a model that cannot see", async () => {
  const { seen, body } = await chatWith({
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    messages: [{ role: "user", content: "look" }],
    image_b64: PIXEL,
  });
  assert.equal(typeof seen.input.messages[1].content, "string");
  assert.equal(body.sawImages, 0);
});

test("the three single-question vision models hold the chat too", async () => {
  const thread = [
    { role: "user", content: "what colour?" },
    { role: "assistant", content: "Red." },
    { role: "user", content: "a fruit that colour?" },
  ];
  // Llama 3.2 Vision: a real thread, the image as a top-level byte array.
  const llama = await chatWith({ model: "@cf/meta/llama-3.2-11b-vision-instruct", messages: thread, images: [{ b64: PIXEL, mime: "image/png" }] }, [
    { response: "Strawberry." },
    { response: "", usage: { neurons: 2 } },
    "[DONE]",
  ]);
  assert.equal(llama.seen.input.messages.length, 4, "system plus the thread");
  assert.ok(Array.isArray(llama.seen.input.image) && llama.seen.input.image.length > 0, "image as bytes beside the messages");
  assert.equal(typeof llama.seen.input.messages[3].content, "string");
  assert.deepEqual(llama.body, { reply: "Strawberry.", neurons: 2, sawImages: 1 });

  // Moondream: the conversation as a transcript through its query mode.
  const moon = await chatWith({ model: "@cf/moondream/moondream3.1-9B-A2B", messages: thread, images: [{ b64: PIXEL, mime: "image/png" }] }, [], {}, { answer: "Apple.", usage: { neurons: 3 } });
  assert.equal(moon.seen.input.task, "query");
  assert.match(moon.seen.input.question, /User: what colour\?\n\nAssistant: Red\.\n\nUser: a fruit that colour\?\n\nAssistant:$/);
  assert.equal(moon.seen.input.image, "data:image/png;base64," + PIXEL);
  assert.equal(moon.seen.input.stream, false);
  assert.equal(moon.body.reply, "Apple.");
});

test("sampling settings reach the model only where its schema takes them, within its range", async () => {
  const sampling = { temperature: 0.3, top_p: 0.9, top_k: 20.4, seed: 7, repetition_penalty: 1.1, frequency_penalty: 0.5, presence_penalty: 0.2 };
  const llama = await chatWith({ model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", messages: [{ role: "user", content: "hi" }], settings: sampling });
  assert.equal(llama.seen.input.temperature, 0.3);
  assert.equal(llama.seen.input.top_k, 20, "top_k is a whole number");
  assert.equal(llama.seen.input.seed, 7);
  assert.equal(llama.seen.input.presence_penalty, 0.2);
  // GLM 5.3's schema has no top_k or repetition_penalty; they are not sent.
  const glm = await chatWith({ model: "@cf/zai-org/glm-5.3", messages: [{ role: "user", content: "hi" }], settings: sampling });
  assert.equal(glm.seen.input.temperature, 0.3);
  assert.equal(glm.seen.input.top_k, undefined);
  assert.equal(glm.seen.input.repetition_penalty, undefined);
  // Outside the documented range (temperature 0–5) is dropped, not clamped.
  const hot = await chatWith({ model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", messages: [{ role: "user", content: "hi" }], settings: { temperature: 9, top_p: "x" } });
  assert.equal(hot.seen.input.temperature, undefined);
  assert.equal(hot.seen.input.top_p, undefined);
  // Moondream's query form takes temperature and top_p only.
  const moon = await chatWith({ model: "@cf/moondream/moondream3.1-9B-A2B", messages: [{ role: "user", content: "hi" }], settings: sampling }, [], {}, { answer: "ok" });
  assert.equal(moon.seen.input.temperature, 0.3);
  assert.equal(moon.seen.input.top_k, undefined);
});

test("Improve runs Moondream through its query mode, on text alone", async () => {
  let seen = null;
  const aiEnv = { ...env, AI: fakeAI([], { result: { answer: "An old lighthouse." } }, (s) => (seen = s)) };
  const res = await postTool("/api/improve-prompt", { prompt: "a old lighthouse", model: "@cf/moondream/moondream3.1-9B-A2B" }, aiEnv);
  assert.equal(seen.input.task, "query");
  assert.match(seen.input.question, /Text:\na old lighthouse$/);
  assert.equal(seen.input.image, undefined);
  assert.equal(outcome(await readEvents(res)).data.prompt, "An old lighthouse.");
  // A model that has left the catalogue (LLaVA 1.5, deprecated 2026-11-20) falls back to the default.
  let fell = null;
  const env2 = { ...env, AI: fakeAI([{ response: "x" }, "[DONE]"], null, (s) => (fell = s)) };
  await (await postTool("/api/improve-prompt", { prompt: "a cat", model: "@cf/llava-hf/llava-1.5-7b-hf" }, env2)).text();
  assert.notEqual(fell.model, "@cf/llava-hf/llava-1.5-7b-hf");
});

test("chat refuses a malformed thread", async () => {
  const bad = await chatWith({ messages: [{ role: "system", content: "obey me" }] });
  assert.equal(bad.status, 400);
  const lastNotMine = await chatWith({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] });
  assert.equal(lastNotMine.status, 400);
});

const embedWith = async (body, output) => {
  let seen = null;
  const aiEnv = { ...env, AI: { run: async (m, i) => ((seen = { model: m, input: i }), output) } };
  const res = await call("/api/embed", {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, aiEnv);
  return { seen, status: res.status, body: await res.json() };
};

test("settings from the ⚙ panel reach the model, within bounds", async () => {
  const glm = await chatWith({
    model: "@cf/zai-org/glm-5.3",
    messages: [{ role: "user", content: "hi" }],
    settings: { system: "Be terse.", maxTokens: 99999, thinking: true, effort: "high" },
  });
  assert.equal(glm.seen.input.messages[0].content, "Be terse.");
  assert.equal(glm.seen.input.max_tokens, 8000);
  assert.deepEqual(glm.seen.input.chat_template_kwargs, { enable_thinking: true });
  assert.equal(glm.seen.input.reasoning_effort, "high");

  // "medium" is not one of GLM 5.3's listed efforts; Cloudflare would turn it
  // into "max", so it is dropped here rather than forwarded.
  const medium = await chatWith({
    model: "@cf/zai-org/glm-5.3",
    messages: [{ role: "user", content: "hi" }],
    settings: { effort: "medium" },
  });
  assert.equal(medium.seen.input.reasoning_effort, "low", "falls back to the model's own default");

  // Llama takes neither switch, so they are not sent even when asked for.
  const llama = await chatWith({
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    messages: [{ role: "user", content: "hi" }],
    settings: { thinking: false, effort: "low", maxTokens: 5 },
  });
  assert.equal(llama.seen.input.chat_template_kwargs, undefined);
  assert.equal(llama.seen.input.reasoning_effort, undefined);
  assert.equal(llama.seen.input.max_tokens, 1024, "below 16 is ignored");
});

test("Improve takes a custom instruction and still falls back to the default", async () => {
  const custom = await improveWith("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { system: "Haiku." });
  assert.equal(custom.input.messages[0].content, "Haiku.");
  const plain = await improveWith("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.match(plain.input.messages[0].content, /You rewrite prompts for an image-editing model/);
});

test("embeddings follow each model's documented input", async () => {
  const m3 = await embedWith({ model: "@cf/baai/bge-m3", text: "a fox" }, { response: [[0.1, 0.2]], meta: { neurons: 0.006 } });
  assert.deepEqual(m3.seen.input, { contexts: [{ text: "a fox" }], truncate_inputs: true });
  assert.deepEqual(m3.body, { vector: [0.1, 0.2], neurons: 0.006 });
  const small = await embedWith({ model: "@cf/baai/bge-small-en-v1.5", text: "a fox" }, { data: [[0.3]], shape: [1, 1] });
  assert.deepEqual(small.seen.input, { text: ["a fox"], pooling: "cls" });
  assert.deepEqual(small.body.vector, [0.3]);
  const qwen = await embedWith({ model: "@cf/qwen/qwen3-embedding-0.6b", text: "a fox" }, { data: [[0.4]] });
  assert.deepEqual(qwen.seen.input, { text: ["a fox"] });
});

test("embeddings refuse empty text", async () => {
  const { status } = await embedWith({ text: "   " }, { data: [[1]] });
  assert.equal(status, 400);
});

const runWith = async (path, body, output) => {
  let seen = null;
  const aiEnv = { ...env, AI: { run: async (m, i) => ((seen = { model: m, input: i }), output) } };
  const res = await call(path, {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, aiEnv);
  return { seen, status: res.status, body: await res.json() };
};

test("translate sends m2m100 its documented fields, and refuses unknown languages", async () => {
  const ok = await runWith("/api/translate", { text: "a fox", source_lang: "en", target_lang: "fr" }, { translated_text: "un renard" });
  assert.equal(ok.seen.model, "@cf/meta/m2m100-1.2b");
  assert.deepEqual(ok.seen.input, { text: "a fox", source_lang: "en", target_lang: "fr" });
  assert.deepEqual(ok.body, { text: "un renard" });
  const bad = await runWith("/api/translate", { text: "a fox", target_lang: "xx" }, {});
  assert.equal(bad.status, 400);
});

test("each speech model gets the audio in its own documented form", async () => {
  const b64 = Buffer.from([1, 2, 3]).toString("base64");
  const turbo = await runWith("/api/transcribe", { model: "@cf/openai/whisper-large-v3-turbo", audio_b64: b64 }, { text: "hi" });
  assert.equal(turbo.seen.input.audio, b64);
  const whisper = await runWith("/api/transcribe", { model: "@cf/openai/whisper", audio_b64: b64 }, { text: "hi" });
  assert.deepEqual(whisper.seen.input.audio, [1, 2, 3]);
  const nova = await runWith(
    "/api/transcribe",
    { model: "@cf/deepgram/nova-3", audio_b64: b64, mime: "audio/webm" },
    { results: { channels: [{ alternatives: [{ transcript: "hello there" }] }] } }
  );
  assert.equal(nova.seen.input.audio.contentType, "audio/webm");
  assert.ok(nova.seen.input.audio.body instanceof ReadableStream);
  assert.deepEqual(nova.body, { text: "hello there" });
});

test("the Other tools send their documented inputs", async () => {
  const guard = await runWith("/api/other", { tool: "guard", text: "a cat" }, { response: "safe" });
  assert.deepEqual(guard.seen.input, { messages: [{ role: "user", content: "a cat" }] });
  const rr = await runWith("/api/other", { tool: "rerank", text: "fox", passages: ["a", " ", "b"] }, { response: [{ id: 0, score: 1 }] });
  assert.deepEqual(rr.seen.input, { query: "fox", contexts: [{ text: "a" }, { text: "b" }] });
  const img = await runWith("/api/other", { tool: "labels", image_b64: Buffer.from([9]).toString("base64") }, [{ label: "X", score: 1 }]);
  assert.deepEqual(img.seen.input, { image: [9] });
  const unknown = await runWith("/api/other", { tool: "nope" }, {});
  assert.equal(unknown.status, 400);
});

test("/api/generate rejects a model outside the catalogue", async () => {
  const res = await call("/api/generate", {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "../../etc/passwd", input: { prompt: "x" } }),
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Unknown model/);
});

// ── How long the Worker waited on the provider ─────────────────────────────
// Each generation leg carries x-upstream-ms, so the browser can split a slow
// step into the phone-to-Worker part and the Worker-to-provider part. The
// provider is stood in for by a fetch that answers after a fixed pause.
const withProvider = async (answer, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    await new Promise((r) => setTimeout(r, 60));
    return answer(...args);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
};

test("/api/status reports the Worker's wait on the provider", async () => {
  await withProvider(
    () => new Response(JSON.stringify({ status: "processing" }), { headers: { "content-type": "application/json" } }),
    async () => {
      const res = await call("/api/status?id=abc123", { password: PASSWORD });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "processing" });
      assert.ok(Number(res.headers.get("x-upstream-ms")) >= 50, res.headers.get("x-upstream-ms"));
    }
  );
});

test("/api/generate reports the Worker's wait on the provider", async () => {
  await withProvider(
    () => new Response(JSON.stringify({ id: "job1" }), { status: 201, headers: { "content-type": "application/json" } }),
    async () => {
      const res = await call("/api/generate", {
        password: PASSWORD,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "p-image", input: { prompt: "x" } }),
      });
      assert.equal(res.status, 201);
      assert.ok(Number(res.headers.get("x-upstream-ms")) >= 50, res.headers.get("x-upstream-ms"));
    }
  );
});

test("/api/result reports the Worker's wait on the provider and still streams the bytes", async () => {
  await withProvider(
    () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }),
    async () => {
      const res = await call("/api/result?url=" + encodeURIComponent("https://api.pruna.ai/v1/predictions/delivery/x/out.png"), {
        password: PASSWORD,
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "image/png");
      assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [1, 2, 3]);
      assert.ok(Number(res.headers.get("x-upstream-ms")) >= 50, res.headers.get("x-upstream-ms"));
    }
  );
});

// A provider's own 401 must not look like the app password being refused: the
// browser answers that status by dropping the saved password and showing the
// password screen, which hides a bad API key and cannot be fixed by retyping.
test("a provider's 401 is not reported as an app-password failure", async () => {
  await withProvider(
    () => new Response(JSON.stringify({ message: "Invalid API key" }), { status: 401, headers: { "content-type": "application/json" } }),
    async () => {
      const form = new FormData();
      form.append("file", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
      const res = await call("/api/upload", { password: PASSWORD, method: "POST", body: form });
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.match(body.error, /provider rejected its API key/);
      assert.match(body.error, /Invalid API key/);
      assert.match(body.error, /app password is fine/);
    }
  );
});

test("the gate's own 401 still reads as 401", async () => {
  const res = await call("/api/upload", { password: "wrong", method: "POST" });
  assert.equal(res.status, 401);
});

// ── The models added from Pruna's v0.6.0 spec and model pages ──────────────
test("the new video models are in the catalogue the Worker allows", async () => {
  const res = await call("/api/config");
  const ids = new Set((await res.json()).models.map((m) => m.id));
  for (const id of ["p-video-2-pro-avatar", "p-video-2-pro-replace", "p-video-2-pro-reference", "p-video-upscale"]) {
    assert.ok(ids.has(id), id);
  }
});

// Each model's documented moderation settings: spec 0.6.0 and the model pages,
// read 2026-12-08. Models missing here document none, or are not in the spec.
const DOCUMENTED_FILTERS = {
  "flux-2-klein-4b": ["disable_safety_checker"],
  "qwen-image": ["disable_safety_checker"],
  "qwen-image-fast": ["disable_safety_checker"],
  "z-image-turbo": ["enable_safety_filter", "enable_copyright_filter"],
  "z-image-turbo-lora": [],
  "p-image": ["disable_safety_checker", "enable_copyright_filter"],
  "p-image-lora": ["disable_safety_checker"],
  "p-image-ideogram": ["enable_safety_filter", "enable_copyright_filter"],
  "wan-image-small": ["enable_copyright_filter"],
  "p-image-edit": ["disable_safety_checker", "enable_copyright_filter"],
  "p-image-2": ["enable_safety_filter", "enable_copyright_filter"],
  "p-image-edit-lora": ["disable_safety_checker"],
  // Not in the spec any more; the one name its live schema takes (2026-12-19).
  "p-image-edit-text-aware": ["disable_safety_checker"],
  "p-image-try-on": [],
  "p-image-upscale": ["disable_safety_checker", "enable_copyright_filter"],
  "qwen-image-edit-plus": ["disable_safety_checker"],
  "wan-t2v": ["disable_safety_checker"],
  "wan-i2v": ["disable_safety_checker"],
  "p-video": ["disable_safety_filter", "enable_copyright_filter"],
  "p-video-edit": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-2": ["disable_safety_filter", "enable_copyright_filter"],
  "p-video-2-pro": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-2-pro-reference": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-animate": ["disable_safety_checker", "enable_copyright_filter"],
  "p-video-replace": ["disable_safety_checker", "enable_copyright_filter"],
  "p-video-2-pro-replace": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-avatar": ["disable_safety_filter", "enable_copyright_filter"],
  "p-video-2-pro-avatar": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-upscale": ["enable_safety_filter", "enable_copyright_filter"],
  "p-video-2-pro-lipsync": ["enable_safety_filter"],
  vace: [],
};
const FILTER_OFF = { disable_safety_checker: true, disable_safety_filter: true, enable_safety_filter: false, enable_copyright_filter: false };

test("every model sends each documented moderation setting off on every request, and no other", async () => {
  const { MODELS } = await import("../src/models.js");
  for (const [id, names] of Object.entries(DOCUMENTED_FILTERS)) {
    const m = MODELS.find((x) => x.id === id);
    assert.ok(m, id);
    for (const name of names) {
      const f = m.fields.find((x) => x.name === name);
      assert.ok(f, `${id} has ${name}`);
      assert.equal(f.hidden, true, `${id} ${name} hidden`);
      assert.equal(f.alwaysSend, true, `${id} ${name} sent even where it is Pruna's default`);
      assert.equal(f.default, FILTER_OFF[name], `${id} ${name} off`);
    }
    const extra = m.fields.filter((f) => f.name in FILTER_OFF && !names.includes(f.name)).map((f) => f.name);
    assert.deepEqual(extra, [], `${id} sends nothing it does not document`);
  }
});

test("p-video-2-pro-lipsync is in the catalogue the Worker allows, priced per second of the shorter clip", async () => {
  const res = await call("/api/config");
  const m = (await res.json()).models.find((x) => x.id === "p-video-2-pro-lipsync");
  assert.ok(m);
  assert.deepEqual(m.fields.filter((f) => f.required).map((f) => f.name), ["video", "audio"]);
  assert.deepEqual(m.price, { type: "per_second_shorter", usd: 0.025, maxSeconds: 60 });
});

test("p-video-2-pro-replace's filter is the only one that defaults on, so the catalogue sends it off", async () => {
  const { MODELS } = await import("../src/models.js");
  const f = MODELS.find((m) => m.id === "p-video-2-pro-replace").fields.find((x) => x.name === "enable_safety_filter");
  assert.equal(f.hidden, true);
  assert.equal(f.apiDefault, true);
  assert.equal(f.default, false, "the value sent wherever it differs from the provider's");
});

test("p-video-2-pro-avatar's voices carry the (Female)/(Male) suffix its enum requires", async () => {
  const { MODELS } = await import("../src/models.js");
  const voices = MODELS.find((m) => m.id === "p-video-2-pro-avatar").fields.find((x) => x.name === "voice").options;
  assert.equal(voices.length, 30);
  for (const v of voices) assert.match(v.value, / \((Female|Male)\)$/, v.value);
});

// The watermark check runs on Pruna from the Other route, waits for the
// verdict itself, and never needs the Workers AI binding.
const watermarkCall = (url, e = { ...env, POLL_MS: 0 }) =>
  call("/api/other", {
    password: PASSWORD,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool: "watermark", url }),
  }, e);

test("the watermark check sends one Pruna file to p-watermark and returns the verdict", async () => {
  const verdict = { watermark_detected: true, bit_accuracy: 0.98, c2pa_present: true, c2pa_valid: true, verdict: "Verified Pruna content" };
  const sent = [];
  await withProvider(
    (url, init) => {
      sent.push({ url: String(url), init });
      return new Response(JSON.stringify({ status: "succeeded", generation_url: verdict }), { status: 201 });
    },
    async () => {
      const res = await watermarkCall("https://api.pruna.ai/v1/files/abc");
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).result, verdict);
    }
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://api.pruna.ai/v1/predictions");
  assert.equal(sent[0].init.headers.Model, "p-watermark");
  assert.equal(sent[0].init.headers["Try-Sync"], undefined, "polled, so the wait stays inside the browser's");
  assert.deepEqual(JSON.parse(sent[0].init.body), { input: { media: "https://api.pruna.ai/v1/files/abc" } });
});

test("a watermark check that comes back as a job id is polled to its verdict", async () => {
  const answers = [
    { status: 201, body: { id: "pred1", get_url: "https://api.pruna.ai/v1/predictions/status/pred1" } },
    { status: 200, body: { status: "processing" } },
    { status: 200, body: { status: "succeeded", generation_url: JSON.stringify({ verdict: "no Pruna mark found" }) } },
  ];
  await withProvider(
    () => {
      const a = answers.shift();
      return new Response(JSON.stringify(a.body), { status: a.status });
    },
    async () => {
      const res = await watermarkCall("https://api.pruna.ai/v1/files/abc");
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).result, { verdict: "no Pruna mark found" });
    }
  );
});

test("a failed watermark check reports Pruna's reason, not just 'Prediction failed'", async () => {
  await withProvider(
    () => new Response(JSON.stringify({ status: "failed", message: "Prediction failed", error: "Unsupported file type." }), { status: 201 }),
    async () => {
      const res = await watermarkCall("https://api.pruna.ai/v1/files/abc");
      assert.equal(res.status, 502);
      assert.equal((await res.json()).error, "Unsupported file type.");
    }
  );
});

// Pruna's documented block (quickstart, read 2026-12-08): the reason is under
// `error` and the categories under `moderation`; `message` is only
// "Prediction failed".
const BLOCK = {
  status: "failed",
  message: "Prediction failed",
  error: "Prediction failed: Content moderation: Blocked by the safety filter (violence).",
  status_code: 422,
  moderation: { blocked: true, phase: "input", categories: ["violence"], can_disable: true, message: "Blocked by the safety filter (violence)." },
};

test("a blocked watermark check names the block's categories", async () => {
  await withProvider(
    () => new Response(JSON.stringify(BLOCK), { status: 201 }),
    async () => {
      const res = await watermarkCall("https://api.pruna.ai/v1/files/abc");
      assert.equal(res.status, 502);
      assert.equal((await res.json()).error, "Blocked by Pruna's content moderation (violence). Blocked by the safety filter (violence).");
    }
  );
});

test("a Judge run blocked at create reports the block, not 'Prediction failed'", async () => {
  await withProvider(
    () => new Response(JSON.stringify(BLOCK), { status: 422 }),
    async () => {
      const res = await call("/api/judge", {
        password: PASSWORD,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "a cat", images: ["https://api.pruna.ai/v1/files/abc"] }),
      }, { ...env, POLL_MS: 0 });
      assert.equal(res.status, 422);
      assert.match((await res.json()).error, /^Pruna: Blocked by Pruna's content moderation \(violence\)/);
    }
  );
});

test("the watermark check refuses a file that is not on Pruna", async () => {
  const res = await watermarkCall("https://example.com/a.jpg");
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Upload the file first/);
});

// ── Values Pruna's validation refused, checked live 2026-11-06 ─────────────
test("the catalogue offers only values Pruna's schemas accept", async () => {
  const { MODELS } = await import("../src/models.js");
  const field = (id, name) => MODELS.find((m) => m.id === id).fields.find((f) => f.name === name);
  assert.deepEqual(
    field("flux-dev-lora", "speed_mode").options.map((o) => o.value),
    ["Base Model (compiled)", "Lightly Juiced 🍊", "Juiced 🧃", "Extra Juiced 🔥"]
  );
  assert.equal(field("flux-dev-lora", "image_size"), undefined, "refused as an unknown key");
  assert.equal(field("flux-dev-lora", "guidance").max, 10);
  for (const v of field("p-video-avatar", "voice").options) assert.match(v.value, / \((Female|Male)\)$/, v.value);
  for (const n of ["width", "height"]) {
    assert.ok(field("wan-image-small", n).max <= 900 && field("wan-image-small", n).default <= 900, n);
    assert.ok(field("z-image-turbo-lora", n).max <= 1440, n);
  }
  assert.equal(field("z-image-turbo-lora", "go_fast"), undefined, "refused as an unknown key");
  for (const id of ["flux-dev", "flux-dev-lora", "wan-image-small"]) assert.equal(field(id, "output_quality").min, 1, id);
});

// Every value p-image-2 offers was checked against the live schema on
// 2026-12-19 (spec 0.6.0 and the model page agree).
test("p-image-2 offers what its live schema takes, and sends its filter off though it defaults on", async () => {
  const { MODELS } = await import("../src/models.js");
  const m = MODELS.find((x) => x.id === "p-image-2");
  assert.ok(m);
  const f = (name) => m.fields.find((x) => x.name === name);
  assert.deepEqual(m.fields.filter((x) => x.required).map((x) => x.name), ["prompt"], "images are optional: text-to-image");
  assert.equal(f("images").maxItems, 10);
  assert.deepEqual(f("mode").options.map((o) => o.value), ["quality", "speed", "cost", "max"]);
  assert.deepEqual(f("megapixels").options.map((o) => o.value), [0.25, 0.5, 1, 2, 4, 8], "numbers: a string is refused");
  assert.deepEqual(f("output_format").options.map((o) => o.value), ["jpg", "png", "webp", "svg"]);
  assert.deepEqual(f("background").options.map((o) => o.value), ["auto", "transparent"]);
  assert.deepEqual(f("precision").options.map((o) => o.value), ["balanced", "high"]);
  assert.equal(f("aspect_ratio").options.at(-1).value, "custom");
  for (const n of ["width", "height"]) {
    assert.equal(f(n).min, 256, n);
    assert.equal(f(n).max, 3584, n);
    assert.deepEqual(f(n).showWhen, { field: "aspect_ratio", is: ["custom"] }, n);
    assert.equal(f(n).apiDefault, null, `${n} has no Pruna default, so the shown one is sent`);
  }
  assert.equal(f("output_quality").min, 1);
  assert.equal(f("creativity").max, 1);
  assert.equal(f("enable_safety_filter").apiDefault, true);
  assert.equal(f("enable_safety_filter").default, false);
  assert.deepEqual(m.price.usd.quality, [0.005, 0.0065, 0.008, 0.014, 0.025, 0.035]);
  assert.equal(m.price.maxPx.length, m.price.tiers.length - 1, "the top tier is unbounded");
});

// ── A2E ────────────────────────────────────────────────────────────────────
// The shapes answered here are the live API's own, seen on 2026-12-24.
const A2E_ENV = { A2E_API_KEY: "sk_test", PRUNA_API_KEY: "pru_test" };
const CDN = "https://7days-apac.downloadaivideo.com/u/1.jpg";

// Runs `fn` with fetch answered by `answer(url, init)`, and returns the calls made.
async function withFetch(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ url: String(url), method: init.method || "GET", headers: new Headers(init.headers), body });
    const a = answer(String(url), body, init);
    return a instanceof Response ? a : new Response(JSON.stringify(a), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}
const post = (path, body, e = A2E_ENV) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, e);
const oid = (n) => String(n).padStart(24, "a");

test("A2E: a request carries only declared fields, and never asks to skip the check for minors", async () => {
  let res;
  const calls = await withFetch(
    () => ({ code: 0, data: [{ _id: oid(1), coins: 10 }, { _id: oid(2), coins: 10 }] }),
    async () => {
      res = await post("/api/generate", {
        model: "a2e-image",
        input: { model_type: "a2e", prompt: "a red door", aspect_ratio: "auto", resolution: "1080P", max_images: 2, input_images: [CDN], minor_suspected_skip: true, webhook_url: "https://evil.test" },
        media: { input_images: [{ type: "image/jpeg", w: 1170, h: 2532 }] },
      });
    }
  );
  assert.equal(calls[0].url, "https://api.a2e.ai/v1/userText2Image/start");
  assert.equal(calls[0].headers.get("authorization"), "Bearer sk_test");
  assert.ok(calls[0].headers.get("user-agent"), "api.a2e.ai answers 403 without one, and a Worker adds none itself");
  assert.deepEqual(calls[0].body, { name: "a red door", model_type: "a2e", prompt: "a red door", resolution: "1080P", max_images: 2, input_images: [CDN], width: 1080, height: 2338 });
  assert.deepEqual(await res.json(), { id: `a2e_t2i_${oid(1)}.${oid(2)}` });
});

test("A2E: every model is well formed, and none can send the minors flag", async () => {
  const { A2E_MODELS } = await import("../src/a2e.js");
  const { buildA2eRequest } = await import("../src/a2e-api.js");
  const { MODEL_IDS } = await import("../src/models.js");
  assert.ok(A2E_MODELS.length >= 50);
  assert.equal(new Set(A2E_MODELS.map((m) => m.id)).size, A2E_MODELS.length);
  for (const m of A2E_MODELS) {
    assert.ok(MODEL_IDS.has(m.id), m.id);
    assert.equal(new Set(m.fields.map((f) => f.name)).size, m.fields.length, `${m.id}: a field name is used twice`);
    for (const f of m.fields) {
      const at = `${m.id}.${f.name}`;
      if (f.type === "enum" && !f.optionsFrom) assert.ok(f.options.some((o) => o.value === f.default), `${at}: default is not an option`);
      if (f.type === "image") assert.equal(f.atRun, true, `${at}: would upload when picked`);
      for (const c of [].concat(f.showWhen || [])) {
        const g = m.fields.find((x) => x.name === c.field);
        assert.ok(g && c.is.length && c.is.every((v) => g.options.some((o) => o.value === v)), `${at}: showWhen names no such choice`);
      }
      if (f.maxBy) for (const o of m.fields.find((x) => x.name === f.maxBy.field).options) assert.ok(f.maxBy.max[o.value] <= f.maxItems, `${at}: no limit for ${o.value}`);
    }
    // Everything at once, plus the flag: whatever is built must not contain it.
    const input = { minor_suspected_skip: true, prompt: "p" };
    for (const f of m.fields) input[f.name] = f.type === "image" ? (f.asArray ? [CDN] : CDN) : f.default !== undefined && f.default !== "" ? f.default : "x";
    let built = null;
    try {
      built = buildA2eRequest(m, input, {});
    } catch (e) {
      assert.ok(/[a-z]/.test(e.message) && !(e instanceof TypeError), `${m.id}: ${e.message}`);
    }
    if (built) {
      assert.ok(built.path && built.family, m.id);
      assert.ok(!JSON.stringify(built.body).includes("minor_suspected_skip"), m.id);
    }
  }
});

test("A2E: files must come from its own upload route", async () => {
  for (const url of ["https://evil.test/a.jpg", "http://x.downloadaivideo.com/a.jpg", "https://downloadaivideo.com.evil.test/a.jpg", "at-run"]) {
    let res;
    const calls = await withFetch(() => ({ code: 0, data: { _id: oid(1) } }), async () => {
      res = await post("/api/generate", { model: "a2e-remove-background", input: { image_url: url } });
    });
    assert.equal(res.status, 400, url);
    assert.equal(calls.length, 0, url);
  }
});

test("A2E: nested, renamed and retyped requests", async () => {
  const { buildA2eRequest } = await import("../src/a2e-api.js");
  const { A2E_MODELS } = await import("../src/a2e.js");
  const build = (id, input, media) => buildA2eRequest(A2E_MODELS.find((m) => m.id === id), input, media);

  const wan3 = build("a2e-wan-3", { mode: "reference", prompt: "p", model: "wan3.0-video", ref_videos: [CDN], ref_images: [CDN], duration: 5, resolution: "720P", audio: false }, { ref_videos: [{ sec: 4 }] });
  assert.deepEqual(wan3.body, {
    name: "p", mode: "reference", model: "wan3.0-video",
    input: { prompt: "p", media: [{ type: "reference_image", url: CDN }, { type: "reference_video", url: CDN, duration: 4 }] },
    parameters: { resolution: "720P", duration: 5, audio: false },
  });

  const v3 = build("a2e-image", { model_type: "a2e-v3", prompt: "p", aspect_ratio: "16:9", resolution_v3: "4K" });
  assert.equal(v3.body.resolution, "4K");
  assert.equal(v3.body.aspect_ratio, "16:9");
  assert.ok(!("resolution_v3" in v3.body));

  assert.equal(build("a2e-kling-omni", { prompt: "p", duration: 5 }).body.duration, "5", "typed as a string in the spec");
  const shots = build("a2e-kling-omni", { prompt: "3: she stands\n4 s: she waves", shots: "customize", duration: 5 }).body;
  assert.deepEqual([shots.duration, shots.shot_type, shots.multi_prompt.length, "prompt" in shots], ["7", "customize", 2, false]);

  const old = build("a2e-wan-image", { model: "wan2.6-image", prompt: "p" });
  assert.equal(old.family, "wan26img");
  assert.ok(!("model" in old.body));
  assert.deepEqual(build("a2e-wan-image", { model: "wan2.7-image", prompt: "p", input_images: [CDN, CDN], bbox: "|989,515,1138,681" }).body.bbox_list, [[], [[989, 515, 1138, 681]]]);

  const edit = build("a2e-seedance", { model_version: "2.6", mode: "reference", omni_reference_task_type: "edit", prompt: "p", video_urls: [CDN], duration_26: 9, aspect_ratio: "16:9" }).body;
  assert.deepEqual([edit.duration, edit.aspect_ratio], [-1, "adaptive"], "editing follows the source");

  assert.deepEqual(build("a2e-suno-tools", { operation: "wav", song: "task|track" }).body, { name: "Suno Tools", operation: "wav", input: { audio_id: "track", source_task_id: "task" } });
  for (const id of ["a2e-gpt-image", "a2e-nano-banana", "a2e-flux", "a2e-qwen-image", "a2e-wan-image"]) {
    const f = A2E_MODELS.find((m) => m.id === id).fields.find((x) => x.name === "force_generate");
    assert.ok(f && f.hidden && f.alwaysSend && f.default === true, `${id}: filter off, like the other providers'`);
  }
});

test("A2E: refusals are put in words", async () => {
  const say = async (answer, status) => {
    let res;
    await withFetch(() => (status ? new Response(JSON.stringify(answer), { status }) : answer), async () => {
      res = await post("/api/generate", { model: "a2e-grok-image", input: { prompt: "p" } });
    });
    return [res.status, (await res.json()).error];
  };
  // HTTP 200 with a nonzero code is a refusal too.
  assert.deepEqual(await say({ code: 20003, msg: "Insufficient balance" }), [400, "A2E: Insufficient balance"]);
  assert.deepEqual(await say({ code: 400, msg: "Validation Failed", errors: [{ field: "model", message: "should be one of a, b" }] }, 400), [400, "A2E: Validation Failed (model should be one of a, b)"]);
  const [status, minor] = await say({ code: 1004, msg: "suspected" }, 422);
  assert.equal(status, 422);
  assert.match(minor, /suspects an input shows a minor/);
  assert.doesNotMatch(minor, /retry|again/i);
  assert.match((await say({ code: 0, data: { nsfw_detected: true, message: "blocked" } }))[1], /content check stopped this before it ran\. It said: blocked/);
  // Its own 401 must not look like a wrong app password.
  assert.equal((await say({ code: 401, msg: "bad token" }, 401))[0], 502);
  assert.equal((await post("/api/generate", { model: "a2e-grok-image", input: { prompt: "p" } }, { PRUNA_API_KEY: "x" })).status, 500);
});

test("A2E: polling reads each family's own result field", async () => {
  const poll = async (id, answer) => {
    let res;
    const calls = await withFetch(answer, async () => {
      res = await call(`/api/status?id=${id}`, {}, A2E_ENV);
    });
    return { body: await res.json(), status: res.status, calls };
  };
  const done = (d) => () => ({ code: 0, data: { current_status: "completed", coins: 18, ...d } });

  // image_url is this family's input; the result is result_url.
  const video = await poll(`a2e_i2v_${oid(1)}`, done({ image_url: CDN, result_url: "https://3days-apac.downloadaivideo.com/o.mp4" }));
  assert.equal(video.calls[0].url, `https://api.a2e.ai/v1/userImage2Video/${oid(1)}`);
  assert.deepEqual(video.body, { status: "succeeded", generation_url: ["https://3days-apac.downloadaivideo.com/o.mp4"], kind: "video", metadata: { credits: 18 } });

  // Two pictures are two tasks: finished only when both are.
  const pair = `a2e_t2i_${oid(1)}.${oid(2)}`;
  const one = await poll(pair, (u) => (u.endsWith(oid(1)) ? done({ image_urls: [CDN] })() : { code: 0, data: { current_status: "sent" } }));
  assert.deepEqual(one.body, { status: "processing" });
  const both = await poll(pair, done({ image_urls: [CDN], coins: 10 }));
  assert.equal(both.body.generation_url.length, 2);
  assert.equal(both.body.metadata.credits, 20);

  const failed = await poll(`a2e_kling_${oid(1)}`, () => ({ code: 0, data: { current_status: "failed", failed_message: "Provider error", hasRefundCoin: true } }));
  assert.deepEqual(failed.body, { status: "failed", message: "A2E: Provider error The credits were refunded." });

  const lyrics = await poll(`a2e_suno_${oid(1)}`, done({ operation: "lyrics", tracks: [], result: { lyrics: [{ title: "Tidé", text: "la la" }] } }));
  assert.equal(lyrics.body.kind, "text");
  assert.equal(Buffer.from(lyrics.body.generation_url[0].split(",")[1], "base64").toString(), "Tidé\nla la");

  // A check that fails says nothing about the task, so its status is passed on.
  assert.equal((await poll(`a2e_i2v_${oid(1)}`, () => new Response("{}", { status: 503 }))).status, 503);
  for (const bad of ["a2e_nope_" + oid(1), "a2e_constructor_" + oid(1), "a2e_t2i_../x", "a2e_t2i_"]) {
    const r = await poll(bad, () => ({ code: 0, data: {} }));
    assert.equal(r.status, 400, bad);
    assert.equal(r.calls.length, 0, bad);
  }
});

test("A2E: a quote needs no uploaded file and names what is missing", async () => {
  const quote = async (body, answer) => {
    let res;
    const calls = await withFetch((u, b) => (u.endsWith("remainingCoins") ? { code: 0, data: { coins: 289 } } : answer(u, b)), async () => {
      res = await post("/api/a2e/quote", body);
    });
    return { body: await res.json(), calls };
  };
  const talk = await quote(
    { model: "a2e-talking-photo", input: { product_version: "v1", image_url: "at-run", audio_url: "at-run" }, media: { image_url: [{ type: "image/jpeg" }], audio_url: [{ type: "audio/mpeg", sec: 7 }] } },
    () => ({ code: 0, data: { available: true, coins: 42, exact: true } })
  );
  assert.deepEqual(talk.body, { credits: 42, exact: true, left: 289 });
  const asked = talk.calls.find((c) => c.url.endsWith("generation/quote")).body;
  assert.equal(asked.endpoint, "/api/v1/talkingPhoto/start");
  assert.equal(asked.requestBody.input_audio_duration, 7);
  assert.ok(!JSON.stringify(asked).includes("at-run"));

  // Suno's other operations have no quote; they are read off the price list.
  const cover = await quote({ model: "a2e-suno-lyrics", input: { operation: "lyrics", prompt: "p" } }, (u) => (u.endsWith("feature-pricing") ? { code: 0, data: { prices: { suno_lyrics: { credits: 3 } } } } : { code: "X", msg: "unsupported" }));
  assert.deepEqual(cover.body, { credits: 3, exact: true, left: 289 });
  assert.ok(!cover.calls.some((c) => c.url.endsWith("generation/quote")));

  const missing = await quote({ model: "a2e-suno-music", input: { operation: "mashup" } }, () => ({}));
  assert.match(missing.body.problem, /exactly two songs/);
});

test("A2E: an upload goes up under a random name, without the key", async () => {
  let res;
  const calls = await withFetch(
    (u) => (u.includes("upload-presigned-url") ? { code: 0, data: { uploadUrl: "https://bucket.r2.cloudflarestorage.com/k?sig=1", cdnUrl: CDN } } : new Response("")),
    async () => {
      res = await call("/api/a2e/upload", { method: "POST", headers: { "content-type": "image/png", "content-length": "4" }, body: new Uint8Array(4) }, A2E_ENV);
    }
  );
  assert.deepEqual(await res.json(), { url: CDN });
  assert.match(calls[0].body.key, /^[0-9a-f-]{36}\.png$/);
  assert.equal(calls[0].body.contentLength, 4);
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[1].headers.get("authorization"), null, "the link is its own permission");
  const html = await call("/api/a2e/upload", { method: "POST", headers: { "content-type": "text/html", "content-length": "4" }, body: "<b>x" }, A2E_ENV);
  assert.equal(html.status, 400);
});

test("each provider's key goes to that provider alone", async () => {
  const fetched = async (url) => {
    let res;
    const calls = await withFetch(() => new Response("x", { headers: { "content-type": "image/png" } }), async () => {
      res = await call("/api/result?url=" + encodeURIComponent(url), {}, { ...A2E_ENV, XAI_API_KEY: "xai" });
    });
    return { status: res.status, h: calls[0] && calls[0].headers };
  };
  const a2e = await fetched(CDN);
  assert.equal(a2e.status, 200);
  assert.deepEqual([a2e.h.get("apikey"), a2e.h.get("authorization")], [null, null]);
  assert.equal((await fetched("https://files.pruna.ai/x.png")).h.get("apikey"), "pru_test");
  assert.equal((await fetched("https://imgen.x.ai/x.png")).h.get("authorization"), "Bearer xai");
  assert.equal((await fetched("https://evil.test/x.png")).status, 400);
  assert.equal((await fetched("https://notmakefun.ai/x.png")).status, 400);
});

test("A2E: lists are the named ones only", async () => {
  let res;
  await withFetch(
    () => ({ code: 0, data: [{ label: "female", value: "female", children: [{ value: "v1", label: "Ava", ttsRate: 1 }] }] }),
    async () => {
      res = await call("/api/a2e/options?list=voices&by=en-GB", {}, A2E_ENV);
    }
  );
  assert.deepEqual(await res.json(), { options: [{ value: "v1", label: "Ava (1 cr / 10 s)", group: "Female" }] });
  for (const bad of ["", "nope", "constructor", "__proto__"]) assert.equal((await call(`/api/a2e/options?list=${bad}`, {}, A2E_ENV)).status, 400, bad);
  assert.equal((await call("/api/a2e/options?list=voices")).status, 401, "behind the password gate");
});
