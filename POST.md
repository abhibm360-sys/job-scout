---
title: Job Scout: a job-hunting agent that keeps its receipts in Sentry
published: true
tags: devchallenge, sentrychallenge, ai, node
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).*

## What I Built

**Job Scout** is a small agent that hunts for jobs the way a careful friend would: you give it a candidate profile and a list of companies, it works out which public job board each company uses (Greenhouse, Lever, Ashby, SmartRecruiters or Workday), searches each board, reads the postings that look right, and hands back a scored shortlist with reasons, gaps and a one-line opener for the application.

It runs on Gemini (`gemini-3.5-flash-lite`, free tier) with four function-calling tools, on a daily GitHub Actions schedule, and publishes the result to a static page. Nothing is scraped: the boards are read from the public postings endpoints the job-board systems publish for career pages.

Every run is one Sentry trace: one `invoke_agent` span, one `generate_content` span per model call (model, token usage, input and output messages) and one `execute_tool` span per tool call (arguments, result, duration, and the error type when it failed). Two strategies run on the same profile every day, *frugal* and *greedy*, so the traces answer a question I actually care about: how much does "read everything" cost over "read only what looks right", and does it find more?

The honest answer so far: it doesn't, and the traces showed me why.

## Demo

- **Working link:** https://abhibm360-sys.github.io/job-scout/ — the latest run's shortlists, with every tool call the agent made in order (open "How it got there"), updated daily by the workflow. No login.
- The page links each run's Sentry trace id; the screenshots below are those traces.

## Code

https://github.com/abhibm360-sys/job-scout — MIT. `npm test` runs the whole agent offline against a scripted Gemini server and fixture boards, with a Sentry transport that keeps envelopes in memory, so the tests assert on the spans too (one model span per turn, one tool span per call, error status on a failed tool, token totals on the agent span).

## How I Traced My Agent with Sentry

The model calls are instrumented with Sentry's Google Gen AI wrapper; the agent and tool spans are started by hand, following the [Agent Tracing conventions](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/):

```js
// src/agent.js — one span for the whole run, with the system prompt and tool definitions on it
Sentry.setConversationId(runId);
await Sentry.startSpan({
  op: "gen_ai.invoke_agent",
  name: "invoke_agent job-scout",
  attributes: {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "job-scout",
    "gen_ai.request.model": model,
    "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: system }]),
    "gen_ai.tool.definitions": JSON.stringify(toolDefs),
    "job_scout.strategy": strategy,
  },
}, async (agentSpan) => {
  // … the loop …
  agentSpan.setAttributes({
    "gen_ai.usage.input_tokens": tokens.input,
    "gen_ai.usage.output_tokens": tokens.output,
    "gen_ai.usage.total_tokens": tokens.total,
    "job_scout.tool_calls": toolCalls, "job_scout.tool_errors": toolErrors,
    "job_scout.postings_read": read.size, "job_scout.nudges": nudges,
    "job_scout.stop_reason": stopReason,   // done | max_turns | max_tool_calls | token_budget
  });
});
```

```js
// every model call: Sentry's wrapper records model, tokens, inputs and outputs
const client = Sentry.instrumentGoogleGenAIClient(new GoogleGenAI({ apiKey }), { recordInputs: true, recordOutputs: true });
const res = await client.models.generateContent({ model, contents, config: { systemInstruction, tools } });
```

```js
// every tool call: arguments in, result out; failures keep the error type and set the span status
await Sentry.startSpan({
  op: "gen_ai.execute_tool",
  name: `execute_tool ${name}`,
  attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name,
                "gen_ai.tool.call.arguments": JSON.stringify(args) },
}, async (span) => {
  try {
    const result = await tools[name](args);
    span.setAttribute("gen_ai.tool.call.result", JSON.stringify(result).slice(0, 8000));
    return result;
  } catch (e) {
    span.setStatus({ code: 2, message: e.name });
    span.setAttribute("error.type", e.name);          // ToolError (bad arguments / rules) or UpstreamError (the board)
    span.setAttribute("gen_ai.tool.call.result", JSON.stringify({ error: e.message }));
    return { error: `${e.name}: ${e.message}` };     // the model gets to recover
  }
});
```

Two small decisions that mattered:

- **Each strategy run is its own trace** (`Sentry.startNewTrace`) with the run id as conversation id, so the two strategies sit side by side in the Agents view and nothing is averaged together.
- **The agent's guard rails write themselves onto the agent span** — why the loop stopped, how many postings were read, whether it had to be nudged — so a bad run can be explained from the trace list without opening it.

The `http.client` spans under each tool come free from the Node SDK: when `find_board` probes four job-board systems in parallel, the waterfall shows the four requests and which one answered 200.

## What the Traces Showed

I shipped three versions in about an hour, and each change came straight out of reading a trace.

**Run 1 — the rule I wrote was fighting the model.** The frugal run made 21 tool calls, 3 of them failures, all the same failure: my tool refused a second `search_board` on a board that had already been searched. Looking at the arguments on the failed spans, the model wasn't repeating itself: it had searched Stripe by location and then wanted to narrow by `query: "Software Engineer"`. That is exactly what I'd do. The rule became "two searches per board, the second must use different filters". Failed tool calls went to zero on the next frugal run.

**Run 2 — "no match" with nothing read.** After the fix both strategies shortlisted nothing. The Agent Activity timeline made the problem obvious in a glance: the tool list for the run was `find_board, search_board` — no `read_posting` at all. The model had looked at search rows (title, location, remote flag) and written a confident summary that none of the roles fit "without residency limits", which it couldn't know without reading. The greedy run's summary also blamed Bosch for a rate-limit error that, per the tool span, came from NVIDIA's Workday board. So the agent now gets one push-back when it tries to conclude with zero postings read; the nudge shows in the trace as an extra turn and `job_scout.nudges: 1` on the agent span.

**Run 3 — frugal beat greedy.** With the nudge, frugal read 5 postings and shortlisted 3 (Notion, OpenAI ×2) for 48,962 tokens and 11 s; greedy read 3 and shortlisted 1 for 46,961 tokens and 15 s, with one upstream error (the NVIDIA board rate-limiting again — a `UpstreamError` with the board's message in the span output). Token usage is almost all input: 47.5K in, 1.5K out, because the conversation carries every tool result forward. The per-call token numbers on the `generate_content` spans show it climbing from 1.4K to 15K per turn, which is the real argument for keeping tool results small (search rows are capped at 25, postings at 6,000 characters).

**What I'd do next from the same traces:** the `find_board` probes show Spotify has no public board on any of the four systems I check (four misses, 350 ms wasted every run) — a cache of "no board" answers would remove it; and the Agents view's cost column makes the daily run's price obvious: about two cents for both strategies together.

## Traces and Screenshots

The Agent Activity view of the frugal run (trace `97935af0…`): 6 LLM calls, 48K tokens, $0.0109, the four tools used, and every tool call with its arguments and duration.

![Sentry Agent Activity timeline for the frugal run](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/01-agent-activity-timeline.jpg)

A `shortlist` tool span with its input (board, id, score, reasons, gaps) — the shortlist on the page is literally these spans.

![A shortlist tool span with its arguments](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/02-tool-span-shortlist.jpg)

The failed tool call in the greedy run: `search_board` on the NVIDIA Workday board, `UpstreamError`, with the board's rate-limit message in the span output. The model carried on with the other boards.

![A failed search_board tool span with UpstreamError](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/03-tool-error-upstream.jpg)

The Agents overview for the day: 6 agent runs, 87 tool calls, about $0.055 in total.

![Sentry Agents overview: cost, agent runs, tool calls](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/04-agents-overview.jpg)

All six runs as conversations — you can read the three versions off this table: the first frugal run with 3 errors, the second pair with no `read_posting` in the tools column, and the third frugal run with all four tools and 0 errors.

![Conversations table listing the six runs](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/05-conversations-six-runs.jpg)

The waterfall: `http.client` spans nested under each tool span, including the four parallel probes `find_board` makes for one company.

![Trace waterfall with http.client spans under the tool spans](https://raw.githubusercontent.com/abhibm360-sys/job-scout/main/docs/img/06-waterfall-http-under-tools.jpg)

Built solo. The job-board reading code is shared with my [careers-mcp](https://github.com/abhibm360-sys/careers-mcp) server; everything else was written for this challenge over one day.
