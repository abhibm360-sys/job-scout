// Test doubles: a scripted Gemini server, fixture job boards, and a Sentry transport that keeps envelopes in memory.
import { createServer } from "node:http";
import * as Sentry from "@sentry/node";

// ---- Sentry: capture everything the SDK would send ----
export const captured = { envelopes: [] };

export function initSentryForTests() {
  Sentry.init({
    dsn: "https://public@o0.ingest.sentry.io/0",
    tracesSampleRate: 1.0,
    dataCollection: { genAI: { inputs: true, outputs: true } },
    integrations: (defaults) => defaults.filter((i) => i.name !== "Google_GenAI"),
    transport: (options) => Sentry.createTransport(options, async (request) => {
      captured.envelopes.push(request.body);
      return { statusCode: 200 };
    }),
  });
}

// Envelope bodies are "\n"-separated JSON lines: header, then (item header, item payload) pairs.
export function capturedItems() {
  const items = [];
  for (const body of captured.envelopes) {
    const text = typeof body === "string" ? body : new TextDecoder().decode(body);
    const lines = text.split("\n").filter(Boolean);
    for (let i = 1; i + 1 < lines.length; i += 2) {
      const header = JSON.parse(lines[i]);
      let payload = lines[i + 1];
      try { payload = JSON.parse(payload); } catch {}
      items.push({ type: header.type, payload });
    }
  }
  return items;
}

// All spans (root transactions and their children, plus standalone span items), flattened.
export function capturedSpans() {
  const spans = [];
  for (const { type, payload } of capturedItems()) {
    if (type === "transaction") {
      spans.push({ op: payload.contexts?.trace?.op, description: payload.transaction, data: payload.contexts?.trace?.data || {}, status: payload.contexts?.trace?.status, trace_id: payload.contexts?.trace?.trace_id });
      for (const s of payload.spans || []) spans.push({ op: s.op, description: s.description, data: s.data || {}, status: s.status, trace_id: s.trace_id });
    } else if (type === "span") {
      const list = payload.items || [payload];
      for (const s of list) spans.push({ op: s.attributes?.["sentry.op"]?.value ?? s.op, description: s.name ?? s.description, data: Object.fromEntries(Object.entries(s.attributes || {}).map(([k, v]) => [k, v?.value ?? v])), status: s.status, trace_id: s.trace_id });
    }
  }
  return spans;
}

// ---- Gemini: a scripted server. `plan(turn, contents)` returns the parts the model "says" on that turn. ----
export async function startFakeGemini(plan) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const m = req.url.match(/\/models\/([^:]+):generateContent/);
    if (!m || req.method !== "POST") { res.writeHead(404); return res.end("{}"); }
    const request = JSON.parse(body);
    calls.push({ model: m[1], request, apiKey: req.headers["x-goog-api-key"] });
    const turn = calls.length;
    const parts = plan(turn, request.contents, request);
    const promptTokens = Math.ceil(JSON.stringify(request.contents).length / 4);
    const outTokens = Math.ceil(JSON.stringify(parts).length / 4);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: outTokens, totalTokenCount: promptTokens + outTokens },
      modelVersion: m[1],
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { baseUrl, calls, close: () => new Promise((r) => server.close(r)) };
}

export const fc = (name, args) => ({ functionCall: { name, args } });

// ---- Job boards: route fetch() for board hosts to fixtures; everything else goes to the real fetch. ----
export const GH_JOBS = {
  jobs: [
    { id: 101, title: "Backend Engineer, Payments", absolute_url: "https://stripe.com/jobs/101", location: { name: "Bengaluru, India" }, departments: [{ name: "Engineering" }], first_published: "2026-12-20T00:00:00Z", updated_at: "2026-12-21T00:00:00Z", company_name: "Stripe" },
    { id: 102, title: "Staff Engineer, Infrastructure", absolute_url: "https://stripe.com/jobs/102", location: { name: "Remote, US" }, departments: [{ name: "Engineering" }], first_published: "2026-12-10T00:00:00Z", company_name: "Stripe" },
    { id: 103, title: "Account Executive", absolute_url: "https://stripe.com/jobs/103", location: { name: "Singapore" }, departments: [{ name: "Sales" }], first_published: "2026-12-01T00:00:00Z", company_name: "Stripe" },
  ],
};
export const GH_JOB_101 = { ...GH_JOBS.jobs[0], content: "&lt;p&gt;We are hiring a &lt;b&gt;backend engineer&lt;/b&gt; for the payments platform.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;5+ years with Node.js or Python&lt;/li&gt;&lt;li&gt;PostgreSQL&lt;/li&gt;&lt;li&gt;Kafka is a plus&lt;/li&gt;&lt;/ul&gt;" };

export function installFakeBoards({ down = [] } = {}) {
  const real = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1")) return real(url, init);
    hits.push(u);
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (down.some((d) => u.includes(d))) return new Response("boom", { status: 500 });
    if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/stripe/jobs/101")) return json(200, GH_JOB_101);
    if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/stripe/jobs")) return json(200, GH_JOBS);
    if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/stripe")) return json(200, { name: "Stripe" });
    if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/spotify")) return json(404, {});
    if (u.startsWith("https://api.lever.co/v0/postings/spotify")) return json(200, [{ id: "x" }]);
    if (u.startsWith("https://api.ashbyhq.com/posting-api/job-board/spotify")) return json(404, {});
    if (u.startsWith("https://api.smartrecruiters.com/v1/companies/Spotify")) return json(404, {});
    return json(404, {});
  };
  return { hits, restore: () => { globalThis.fetch = real; } };
}
