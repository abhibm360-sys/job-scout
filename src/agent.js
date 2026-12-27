// The agent: one Gemini conversation that plans board searches, reads postings and builds a shortlist.
//
// Tracing (Sentry):
//   gen_ai.invoke_agent  "invoke_agent job-scout"      one span for the whole run
//     gen_ai.chat        "chat <model>"                one per model call (recorded by Sentry's Google Gen AI wrapper:
//                                                      model, token usage, inputs and outputs)
//     gen_ai.execute_tool "execute_tool <tool>"        one per tool call, with the arguments and the result;
//                                                      failed tools carry the error status and error.type
// The run id doubles as the Sentry conversation id, so each run shows up as one conversation.
import * as Sentry from "@sentry/node";
import { GoogleGenAI } from "@google/genai";
import { TOOL_DEFINITIONS, makeTools, ToolError, UpstreamError } from "./tools.js";

export const AGENT_NAME = "job-scout";
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";

// Guard rails. Each one is visible in the trace: the agent span records why the loop stopped.
export const LIMITS = { maxTurns: 14, maxToolCalls: 24, maxTotalTokens: 120_000 };

export function systemPrompt(profile, strategy) {
  const frugal = strategy === "frugal";
  return [
    "You are Job Scout, an assistant that finds open roles for one candidate on public company job boards.",
    "Candidate profile (JSON):", JSON.stringify(profile, null, 1),
    "",
    "How to work:",
    "1. For each company in profile.companies that is given as a name, call find_board once. Boards given as system:board can be searched directly.",
    "2. Search each board once with search_board. Use query/location/remote_only to narrow big boards; the profile says what the candidate wants.",
    frugal
      ? "3. Read a posting (read_posting) only when its title and location already look like a fit. Never read more than 6 postings in total."
      : "3. Read every posting whose title could possibly fit, so that nothing is missed: at least the five best-looking rows across all boards, more if the budget allows.",
    "4. Shortlist the best matches with shortlist(board, id, title, score, reasons, gaps, note). A job must be read before it is shortlisted. Scores are honest: 85+ only when the posting's requirements match the profile closely.",
    "5. When the boards are covered or the budget is nearly used, stop calling tools and answer with a short plain-text summary: how many boards and postings were checked, what was shortlisted, and what the candidate should do next.",
    "",
    "Rules: never invent postings or facts; cite only what the tools returned. At most two searches per board, and the second must use different filters. Do not repeat a failed call with the same arguments. Keep tool arguments small.",
  ].join("\n");
}

function newState() {
  return { shortlist: [], read: new Set(), urls: new Map(), toolCalls: 0, toolErrors: 0, turns: 0, nudges: 0, rowsSeen: 0, tokens: { input: 0, output: 0, total: 0 }, stopReason: null, log: [] };
}

// Returns the push-back message for a premature stop, or null when the stop is acceptable.
export function nudgeFor(state, limits) {
  if (state.nudges >= 1 || state.shortlist.length > 0) return null;
  if (state.toolCalls >= limits.maxToolCalls - 2 || state.tokens.total >= limits.maxTotalTokens * 0.8) return null;
  if (state.rowsSeen === 0) return null;
  if (state.read.size === 0) {
    return "You stopped without reading a single posting, so nothing above is based on a posting's text. Pick the five search rows that fit the profile best (title, location or remote, seniority), call read_posting on each, then shortlist the ones that fit and only then write the summary. Say a posting does not fit only after reading it.";
  }
  return "You read postings but shortlisted none. If any of them fits the profile at 60 or better, call shortlist for it with honest scores; if truly none fits, read up to three more candidates from the search rows before concluding.";
}

function usage(res) {
  const u = res.usageMetadata || {};
  return { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), total: u.totalTokenCount || 0 };
}

export function makeClient({ apiKey, baseUrl }) {
  const ai = new GoogleGenAI({ apiKey, ...(baseUrl ? { httpOptions: { baseUrl } } : {}) });
  return Sentry.instrumentGoogleGenAIClient(ai, { recordInputs: true, recordOutputs: true });
}

// Runs one tool call inside its span. Tool failures are returned to the model as {error} so it can recover,
// and are also marked on the span, which is what fills Sentry's Tool Errors view.
async function executeTool(tools, call, state) {
  const name = call.name;
  const args = call.args || {};
  const def = TOOL_DEFINITIONS.find((t) => t.name === name);
  return Sentry.startSpan(
    {
      op: "gen_ai.execute_tool",
      name: `execute_tool ${name}`,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.tool.name": name,
        "gen_ai.tool.type": "function",
        "gen_ai.tool.description": def?.description?.slice(0, 200) ?? "",
        "gen_ai.tool.call.arguments": JSON.stringify(args),
        ...(call.id ? { "gen_ai.tool.call.id": call.id } : {}),
      },
    },
    async (span) => {
      const t0 = Date.now();
      let result;
      try {
        if (!def || typeof tools[name] !== "function") throw new ToolError(`unknown tool ${name}`);
        result = await tools[name](args);
        span.setAttribute("gen_ai.tool.call.result", JSON.stringify(result).slice(0, 8000));
      } catch (e) {
        state.toolErrors++;
        const kind = e instanceof ToolError ? "ToolError" : e instanceof UpstreamError ? "UpstreamError" : e?.name || "Error";
        span.setStatus({ code: 2, message: kind });
        span.setAttribute("error.type", kind);
        span.setAttribute("gen_ai.tool.call.result", JSON.stringify({ error: e.message }));
        if (!(e instanceof ToolError) && !(e instanceof UpstreamError)) Sentry.captureException(e);
        result = { error: `${kind}: ${e.message}` };
      }
      state.toolCalls++;
      state.log.push({ tool: name, args, ok: !result?.error, ms: Date.now() - t0, summary: summarise(name, result) });
      return result;
    },
  );
}

function summarise(name, r) {
  if (r?.error) return r.error.slice(0, 160);
  if (name === "search_board") return `${r.matching} of ${r.total_on_board} rows match`;
  if (name === "find_board") return r.boards.length ? r.boards.map((b) => b.board).join(", ") : "no board found";
  if (name === "read_posting") return `${r.title} (${(r.description || "").length} chars)`;
  if (name === "shortlist") return `shortlisted (${r.shortlisted})`;
  return "";
}

export async function runAgent({ client, profile, strategy = "frugal", model = DEFAULT_MODEL, runId, limits = LIMITS, log = () => {} }) {
  const state = newState();
  const tools = makeTools(state);
  const system = systemPrompt(profile, strategy);
  const contents = [{ role: "user", parts: [{ text: `Find roles for this candidate today (${new Date().toISOString().slice(0, 10)}). Start.` }] }];
  Sentry.setConversationId(runId);
  let traceId = null;

  const summary = await Sentry.startSpan(
    {
      op: "gen_ai.invoke_agent",
      name: `invoke_agent ${AGENT_NAME}`,
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.request.model": model,
        "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: system }]),
        "gen_ai.tool.definitions": JSON.stringify(TOOL_DEFINITIONS.map((t) => ({ type: "function", name: t.name, description: t.description }))),
        "gen_ai.input.messages": JSON.stringify([{ role: "user", content: contents[0].parts[0].text }]),
        "job_scout.strategy": strategy,
        "job_scout.run_id": runId,
        "job_scout.boards": (profile.companies || []).length,
      },
    },
    async (agentSpan) => {
      traceId = agentSpan.spanContext().traceId;
      let finalText = "";
      while (true) {
        if (state.turns >= limits.maxTurns) { state.stopReason = "max_turns"; break; }
        if (state.toolCalls >= limits.maxToolCalls) { state.stopReason = "max_tool_calls"; break; }
        if (state.tokens.total >= limits.maxTotalTokens) { state.stopReason = "token_budget"; break; }
        state.turns++;
        const res = await client.models.generateContent({
          model, contents,
          config: { systemInstruction: system, tools: [{ functionDeclarations: TOOL_DEFINITIONS }], temperature: 0.2 },
        });
        const u = usage(res);
        state.tokens.input += u.input; state.tokens.output += u.output; state.tokens.total += u.total;
        const content = res.candidates?.[0]?.content;
        if (!content) { state.stopReason = "empty_response"; break; }
        contents.push(content);
        const calls = (content.parts || []).filter((p) => p.functionCall).map((p) => p.functionCall);
        if (!calls.length) {
          const text = (content.parts || []).map((p) => p.text || "").join("").trim();
          // The second real run ended with "no match" after reading nothing: the model judged postings from search
          // rows alone. One push-back is allowed; it shows up in the trace as an extra turn.
          const nudge = nudgeFor(state, limits);
          if (nudge) {
            state.nudges++;
            contents.push({ role: "user", parts: [{ text: nudge }] });
            log(`turn ${state.turns}: no tool calls; nudged (${state.read.size} read, ${state.shortlist.length} shortlisted)`);
            continue;
          }
          finalText = text;
          state.stopReason = "done";
          break;
        }
        const responses = [];
        for (const call of calls) {
          if (state.toolCalls >= limits.maxToolCalls) { responses.push({ functionResponse: { name: call.name, id: call.id, response: { error: "tool budget used up; write the summary now" } } }); continue; }
          const result = await executeTool(tools, call, state);
          responses.push({ functionResponse: { name: call.name, id: call.id, response: result } });
        }
        contents.push({ role: "user", parts: responses });
        log(`turn ${state.turns}: ${calls.map((c) => c.name).join(", ")} | tokens ${state.tokens.total}`);
      }
      if (!finalText && state.stopReason !== "done") {
        finalText = `Stopped early (${state.stopReason}). ${state.shortlist.length} job(s) shortlisted after ${state.toolCalls} tool calls.`;
      }
      agentSpan.setAttributes({
        "gen_ai.output.messages": JSON.stringify([{ role: "assistant", content: finalText }]),
        "gen_ai.usage.input_tokens": state.tokens.input,
        "gen_ai.usage.output_tokens": state.tokens.output,
        "gen_ai.usage.total_tokens": state.tokens.total,
        "job_scout.turns": state.turns,
        "job_scout.tool_calls": state.toolCalls,
        "job_scout.tool_errors": state.toolErrors,
        "job_scout.nudges": state.nudges,
        "job_scout.postings_read": state.read.size,
        "job_scout.shortlisted": state.shortlist.length,
        "job_scout.stop_reason": state.stopReason,
      });
      return finalText;
    },
  );

  return { runId, strategy, model, summary, shortlist: state.shortlist.sort((a, b) => b.score - a.score), tokens: state.tokens,
    turns: state.turns, toolCalls: state.toolCalls, toolErrors: state.toolErrors, nudges: state.nudges, postingsRead: state.read.size,
    stopReason: state.stopReason, log: state.log, traceId };
}
