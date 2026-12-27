import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as Sentry from "@sentry/node";
import { initSentryForTests, capturedSpans, captured, startFakeGemini, installFakeBoards, fc } from "./helpers.js";

initSentryForTests();
const { runAgent, makeClient, LIMITS } = await import("../src/agent.js");

const profile = { title: "Backend developer", skills: ["Node.js", "Python"], target_roles: ["Backend Engineer"], locations: ["Bengaluru", "Remote"], companies: ["greenhouse:stripe", "Spotify"] };

// A scripted conversation: the "model" discovers a board, searches, repeats a search by mistake (tool error),
// reads one posting, shortlists it and writes a summary.
function plan(turn, contents) {
  switch (turn) {
    case 1: return [fc("find_board", { company: "Spotify" }), fc("search_board", { board: "greenhouse:stripe", query: "engineer" })];
    case 2: return [fc("search_board", { board: "greenhouse:stripe", query: "engineer" })]; // the same search again: refused by the tool
    case 3: return [fc("read_posting", { board: "greenhouse:stripe", id: "101" })];
    case 4: return [fc("shortlist", { board: "greenhouse:stripe", id: "101", title: "Backend Engineer, Payments", score: 82, reasons: "Node/Python and Postgres match; Bengaluru office.", gaps: "Kafka" })];
    default: {
      const last = JSON.stringify(contents.at(-1));
      return [{ text: `Checked 1 board, read 1 posting, shortlisted 1. (${last.length} chars of tool output seen.)` }];
    }
  }
}

let gemini, boards;
before(async () => { gemini = await startFakeGemini(plan); boards = installFakeBoards(); });
after(async () => { boards.restore(); await gemini.close(); });

test("the agent runs the scripted conversation end to end", async () => {
  const client = makeClient({ apiKey: "test-key", baseUrl: gemini.baseUrl });
  const r = await runAgent({ client, profile, strategy: "frugal", model: "gemini-test", runId: "run-1" });
  await Sentry.flush(2000);

  assert.equal(r.stopReason, "done");
  assert.equal(r.turns, 5);
  assert.equal(r.toolCalls, 5);
  assert.equal(r.toolErrors, 1, "the repeated search is counted as a tool error");
  assert.equal(r.shortlist.length, 1);
  assert.equal(r.shortlist[0].url, "https://stripe.com/jobs/101");
  assert.match(r.summary, /shortlisted 1/);
  assert.ok(r.tokens.total > 0, "token usage is read from usageMetadata");
  assert.ok(r.traceId && /^[0-9a-f]{32}$/.test(r.traceId));
  assert.equal(gemini.calls[0].apiKey, "test-key");
  assert.equal(gemini.calls[0].request.systemInstruction?.parts?.[0]?.text?.includes("Job Scout"), true, "system prompt is sent");
  assert.ok(gemini.calls[0].request.tools?.[0]?.functionDeclarations?.length === 4, "four tools are declared");

  // The function responses are fed back to the model in order.
  const turn2 = gemini.calls[1].request.contents;
  const fr = turn2.at(-1).parts.map((p) => p.functionResponse.name);
  assert.deepEqual(fr, ["find_board", "search_board"]);
  const search = turn2.at(-1).parts[1].functionResponse.response;
  assert.equal(search.matching, 2, "query 'engineer' keeps the two engineering jobs");
  assert.equal(search.rows[0].board, "greenhouse:stripe");

  // Only the two board systems that matter were called for Spotify, plus the Stripe board calls.
  assert.ok(boards.hits.some((h) => h.includes("api.lever.co/v0/postings/spotify")));
});

test("the trace has the agent span, one chat span per model call, and one tool span per tool call", () => {
  const spans = capturedSpans();
  const agent = spans.filter((s) => s.op === "gen_ai.invoke_agent");
  assert.equal(agent.length, 1);
  assert.equal(agent[0].description, "invoke_agent job-scout");
  assert.equal(agent[0].data["gen_ai.usage.total_tokens"] > 0, true);
  assert.equal(agent[0].data["job_scout.stop_reason"], "done");
  assert.equal(agent[0].data["job_scout.tool_errors"], 1);

  const chats = spans.filter((s) => s.op && s.op.startsWith("gen_ai.") && /^(chat|generate_content) /.test(s.description || ""));
  assert.equal(chats.length, 5, `one model span per turn, got ${JSON.stringify(chats.map((c) => [c.op, c.description]))}`);
  const c0 = chats[0].data;
  assert.equal(c0["gen_ai.request.model"], "gemini-test");
  assert.ok(c0["gen_ai.usage.input_tokens"] > 0 && c0["gen_ai.usage.output_tokens"] > 0, `token attributes on the chat span: ${JSON.stringify(c0)}`);

  const tools = spans.filter((s) => s.op === "gen_ai.execute_tool");
  assert.deepEqual(tools.map((t) => t.description), ["execute_tool find_board", "execute_tool search_board", "execute_tool search_board", "execute_tool read_posting", "execute_tool shortlist"]);
  const failed = tools[2];
  assert.equal(failed.data["error.type"], "ToolError");
  assert.notEqual(failed.status, "ok");
  assert.match(failed.data["gen_ai.tool.call.result"], /already searched with these filters/);
  assert.equal(JSON.parse(tools[1].data["gen_ai.tool.call.arguments"]).query, "engineer");
  // every span belongs to the same trace as the agent span
  assert.ok(spans.every((s) => s.trace_id === agent[0].trace_id), "all spans share one trace");
});

test("tool validation refuses bad arguments without calling any board", async () => {
  const { makeTools } = await import("../src/tools.js");
  const state = { shortlist: [], read: new Set(), urls: new Map() };
  const t = makeTools(state);
  const before = boards.hits.length;
  await assert.rejects(t.search_board({ board: "not a board" }), /not a known job-board address/);
  assert.equal(boards.hits.length, before, "no network call was made for a bad board");
  await assert.rejects(t.search_board({ board: "greenhouse:stripe", posted_within_days: 0 }), /posted_within_days/);
  // a board may be searched twice with different filters, not a third time
  const a = await t.search_board({ board: "greenhouse:stripe", location: "Bengaluru" });
  assert.equal(a.matching, 1);
  const b = await t.search_board({ board: "greenhouse:stripe", query: "staff" });
  assert.equal(b.matching, 1);
  await assert.rejects(t.search_board({ board: "greenhouse:stripe", query: "sales" }), /2 times/);
  await assert.rejects(t.shortlist({ board: "greenhouse:stripe", id: "9", title: "x", score: 50, reasons: "r" }), /read the posting/);
  await assert.rejects(t.shortlist({ board: "greenhouse:stripe", id: "9", title: "x", score: 101, reasons: "r" }), /score/);
});

test("the loop stops at the tool budget and says so", async () => {
  captured.envelopes.length = 0;
  const g = await startFakeGemini(() => [fc("find_board", { company: "Nobody" })]); // never finishes
  try {
    const client = makeClient({ apiKey: "k", baseUrl: g.baseUrl });
    const r = await runAgent({ client, profile, strategy: "greedy", model: "gemini-test", runId: "run-2", limits: { ...LIMITS, maxToolCalls: 3 } });
    assert.equal(r.stopReason, "max_tool_calls");
    assert.equal(r.toolCalls, 3);
    assert.match(r.summary, /Stopped early/);
  } finally { await g.close(); }
});

test("a premature 'no match' is pushed back once, then accepted", async () => {
  captured.envelopes.length = 0;
  // turn 1 searches, turn 2 gives up without reading, turn 3 (after the nudge) reads and shortlists, turn 4 summarises
  const g = await startFakeGemini((turn) => {
    if (turn === 1) return [fc("search_board", { board: "greenhouse:stripe" })];
    if (turn === 2) return [{ text: "Nothing fits." }];
    if (turn === 3) return [fc("read_posting", { board: "greenhouse:stripe", id: "101" }), fc("shortlist", { board: "greenhouse:stripe", id: "101", title: "Backend Engineer, Payments", score: 70, reasons: "fits" })];
    return [{ text: "One role shortlisted." }];
  });
  try {
    const client = makeClient({ apiKey: "k", baseUrl: g.baseUrl });
    const r = await runAgent({ client, profile, strategy: "frugal", model: "gemini-test", runId: "run-3" });
    assert.equal(r.nudges, 1);
    assert.equal(r.postingsRead, 1);
    assert.equal(r.shortlist.length, 1);
    assert.equal(r.turns, 4);
    assert.match(g.calls[2].request.contents.at(-1).parts[0].text, /stopped without reading/);
  } finally { await g.close(); }
});
