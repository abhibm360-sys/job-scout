# Job Scout

A small job-hunting agent. Give it a candidate profile and a list of companies; it finds each company's public
job board, searches it, reads the postings that look right and returns a scored shortlist with reasons and gaps.
Every model call, tool call and token is recorded in [Sentry](https://sentry.io) with its Agent Tracing spans,
so you can see exactly how the agent spent its budget and where it went wrong.

Live results: https://abhibm360-sys.github.io/job-scout/ (updated by the daily GitHub Actions run).

## How it works

- **Model:** Gemini through `@google/genai`, with function calling. The default is `gemini-3.5-flash-lite` (free tier).
- **Tools** (`src/tools.js`): `find_board` (does this company have a public board on Greenhouse, Lever, Ashby or
  SmartRecruiters?), `search_board` (open jobs with title/location/remote/date filters), `read_posting`
  (one posting as plain text) and `shortlist` (a scored recommendation; only for postings the agent has read).
  Boards are read from the public postings endpoints the job-board systems publish for career pages: no login,
  no HTML scraping, no aggregators. Supported systems: Greenhouse, Lever, Ashby, SmartRecruiters, Workday.
- **Two strategies** run on the same profile every day: *frugal* (read a posting only when the search row already
  looks right) and *greedy* (read everything that could fit). Sentry shows what each costs.
- **Guard rails:** at most 14 model turns, 24 tool calls and 120k tokens per run; one search per board. The reason
  the loop stopped is written on the agent span.

## What the trace looks like

```
gen_ai.invoke_agent   invoke_agent job-scout          tokens, turns, tool calls, tool errors, stop reason
  gen_ai.generate_content   generate_content gemini-…  per model call: model, token usage, input and output messages
  gen_ai.execute_tool       execute_tool search_board  per tool call: arguments, result, duration; errors carry error.type
  gen_ai.execute_tool       execute_tool read_posting
  …
```

Model spans come from Sentry's Google Gen AI wrapper (`Sentry.instrumentGoogleGenAIClient`); the agent and tool
spans are started by hand with `Sentry.startSpan` following the Agent Tracing conventions. Each run sets a
conversation id, so a run shows up as one conversation in Sentry's AI Agents views.

## Run it

```
npm install
export GEMINI_API_KEY=…        # Google AI Studio key
export SENTRY_DSN=…            # optional; without it nothing is sent anywhere
npm run scout -- --strategy frugal      # or greedy, or both (default)
```

`profile.json` is the candidate: skills, target roles, locations, and `companies` as `system:board`
(`greenhouse:stripe`), a board URL, or a plain company name for `find_board` to look up.
Results go to `docs/data/<date>.json` and `docs/index.html`.

## Tests

`npm test` runs the whole agent offline: a scripted Gemini server, fixture job boards, and a Sentry transport that
keeps envelopes in memory, so the tests check the spans too (one model span per turn, one tool span per call,
error status on failed tools, token totals on the agent span).

## Notes

- Built for the DEV Community Sentry Agent Tracing Challenge (December 2026).
- The job-board reading code is shared with [careers-mcp](https://github.com/abhibm360-sys/careers-mcp).
- MIT licence.
