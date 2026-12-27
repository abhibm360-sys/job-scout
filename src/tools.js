// The agent's tools: what the model may call, how the arguments are checked, and what each one does.
// Every tool runs inside a `gen_ai.execute_tool` span (see agent.js), so the trace shows the arguments
// the model chose, the result it got back, and the time each board took to answer.
import { Type } from "@google/genai";
import { fetchJobs, filterJobs, fetchJob, probeCompany, UpstreamError } from "./ats.js";
import { detect, SYSTEMS } from "./detect.js";

export class ToolError extends Error {
  constructor(message, { retryable = false } = {}) { super(message); this.retryable = retryable; }
}

const MAX_SEARCH_RESULTS = 25;       // rows handed back to the model from one search
const MAX_DESCRIPTION_CHARS = 6000;  // characters of a posting handed back to the model
const MAX_SHORTLIST = 8;
export const MAX_SEARCHES_PER_BOARD = 2;  // a second search must use different filters

function str(v, name, { max = 200, required = true } = {}) {
  if (v === undefined || v === null || v === "") {
    if (required) throw new ToolError(`${name} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ToolError(`${name} must be a string`);
  if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return v.trim();
}

function board(v) {
  const s = str(v, "board");
  const d = detect(s);
  if (!d) throw new ToolError(`board "${s}" is not a known job-board address; use system:board (e.g. greenhouse:stripe) or a board URL from find_board`);
  return d;
}

// Shrinks a job row to what the model needs to decide whether to read it.
export function row(j, boardKey) {
  return { board: boardKey, company: j.company, id: j.jobId, title: j.title, department: j.department, location: j.location,
    remote: j.remote, posted: j.postedAt ? j.postedAt.slice(0, 10) : null,
    salary: j.salaryText || (j.salaryMin ? `${j.salaryMin}-${j.salaryMax ?? "?"} ${j.salaryCurrency ?? ""}`.trim() : null) };
}

export const TOOL_DEFINITIONS = [
  {
    name: "find_board",
    description: "Look up whether a company has a public job board on Greenhouse, Lever, Ashby or SmartRecruiters. One lookup per company name. Returns the boards found (system:board), which can then be passed to search_board.",
    parameters: { type: Type.OBJECT, properties: { company: { type: Type.STRING, description: "Company name, e.g. 'Stripe'" } }, required: ["company"] },
  },
  {
    name: "search_board",
    description: "List open jobs on one job board, with optional filters. Returns at most 25 rows (title, location, remote, posted date, salary when the board publishes it) plus the total count. Use the query to narrow a big board; use it once per board.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        board: { type: Type.STRING, description: "system:board, e.g. greenhouse:stripe, lever:spotify, ashby:openai, smartrecruiters:BoschGroup, or a board URL" },
        query: { type: Type.STRING, description: "Words that must appear in the title, department or team (case-insensitive). Optional." },
        location: { type: Type.STRING, description: "Text that must appear in the job's location, e.g. 'Bengaluru' or 'India'. Optional." },
        remote_only: { type: Type.BOOLEAN, description: "Keep only jobs the board marks as remote. Optional." },
        posted_within_days: { type: Type.INTEGER, description: "Keep only jobs posted in the last N days (1-365). Optional." },
      },
      required: ["board"],
    },
  },
  {
    name: "read_posting",
    description: "Read one job posting in full (description as plain text, up to 6000 characters). Costs one board call; read only postings that look like real candidates.",
    parameters: { type: Type.OBJECT, properties: { board: { type: Type.STRING }, id: { type: Type.STRING, description: "The job id from search_board" } }, required: ["board", "id"] },
  },
  {
    name: "shortlist",
    description: "Add a job to the shortlist with a fit score and the reasons. Call it once per job you recommend, at most 8 times. The score is 0-100 for how well the posting matches the candidate's profile; the reasons must cite facts from the posting.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        board: { type: Type.STRING }, id: { type: Type.STRING }, title: { type: Type.STRING },
        score: { type: Type.INTEGER, description: "0-100" },
        reasons: { type: Type.STRING, description: "Two or three sentences: why it fits and what is missing" },
        gaps: { type: Type.STRING, description: "Skills the posting asks for that the profile does not show. Optional." },
        note: { type: Type.STRING, description: "A two-sentence opening line for an application message, specific to this posting. Optional." },
      },
      required: ["board", "id", "title", "score", "reasons"],
    },
  },
];

// Executors. Each returns a JSON-serialisable result or throws ToolError / UpstreamError.
export function makeTools(state) {
  const seen = new Map();
  return {
    async find_board({ company }) {
      const name = str(company, "company", { max: 80 });
      const r = await probeCompany(name);
      return { company: name, boards: r.matches.map((m) => ({ board: `${m.system}:${m.board}`, url: m.boardUrl, name: m.name })),
        tried: r.tried.map((t) => `${t.system}:${t.result}`) };
    },

    async search_board({ board: b, query, location, remote_only, posted_within_days }) {
      const { system, board: slug } = board(b);
      const key = `${system}:${slug}`;
      const q = str(query, "query", { max: 80, required: false });
      const loc = str(location, "location", { max: 80, required: false });
      const days = posted_within_days === undefined || posted_within_days === null ? undefined : Number(posted_within_days);
      if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= 365)) throw new ToolError("posted_within_days must be an integer from 1 to 365");
      // One board may be searched twice, but only with a different filter: the first real run showed the model
      // narrowing a big board with a query after a location search, which is useful; repeating the same call is not.
      const sig = `${key}|${q ?? ""}|${loc ?? ""}|${Boolean(remote_only)}|${posted_within_days ?? ""}`;
      const prior = seen.get(key) || [];
      if (prior.includes(sig)) throw new ToolError(`board ${key} was already searched with these filters; use the rows you have`);
      if (prior.length >= MAX_SEARCHES_PER_BOARD) throw new ToolError(`board ${key} was already searched ${MAX_SEARCHES_PER_BOARD} times in this run; use the rows you have`);
      seen.set(key, [...prior, sig]);
      const res = await fetchJobs(system, slug, { limit: 100, q, filtered: Boolean(q || loc || remote_only || days), deep: Boolean(remote_only || days) });
      if (!res) throw new ToolError(`no public board found at ${key}`);
      const { jobs, excludedNoDate } = filterJobs(res.jobs, { q, location: loc, remote: Boolean(remote_only), days });
      state.rowsSeen = (state.rowsSeen || 0) + Math.min(jobs.length, MAX_SEARCH_RESULTS);
      return { board: key, total_on_board: res.total, matching: jobs.length, complete: res.complete, excluded_no_date: excludedNoDate,
        rows: jobs.slice(0, MAX_SEARCH_RESULTS).map((j) => row(j, key)) };
    },

    async read_posting({ board: b, id }) {
      const { system, board: slug } = board(b);
      const jobId = str(id, "id", { max: 120 });
      const j = await fetchJob(system, slug, jobId);
      if (!j) throw new ToolError(`posting ${jobId} was not found on ${system}:${slug}`);
      state.read.add(`${system}:${slug}/${jobId}`);
      state.urls.set(`${system}:${slug}/${jobId}`, j.url);
      const description = (j.description || "").slice(0, MAX_DESCRIPTION_CHARS);
      return { ...row(j, `${system}:${slug}`), url: j.url, employment: j.employmentType, description, truncated: j.truncated || (j.description || "").length > MAX_DESCRIPTION_CHARS };
    },

    async shortlist({ board: b, id, title, score, reasons, gaps, note }) {
      if (state.shortlist.length >= MAX_SHORTLIST) throw new ToolError(`the shortlist is full (${MAX_SHORTLIST}); stop and write the summary`);
      const { system, board: slug } = board(b);
      const jobId = str(id, "id", { max: 120 });
      const s = Number(score);
      if (!(Number.isInteger(s) && s >= 0 && s <= 100)) throw new ToolError("score must be an integer from 0 to 100");
      if (state.shortlist.some((x) => x.board === `${system}:${slug}` && x.id === jobId)) throw new ToolError("that job is already on the shortlist");
      if (!state.read.has(`${system}:${slug}/${jobId}`)) throw new ToolError("read the posting with read_posting before shortlisting it");
      const entry = { board: `${system}:${slug}`, id: jobId, title: str(title, "title", { max: 200 }), score: s,
        reasons: str(reasons, "reasons", { max: 1200 }), gaps: str(gaps, "gaps", { max: 600, required: false }) ?? null,
        note: str(note, "note", { max: 600, required: false }) ?? null, url: state.urls.get(`${system}:${slug}/${jobId}`) ?? null };
      state.shortlist.push(entry);
      return { added: true, shortlisted: state.shortlist.length, remaining: MAX_SHORTLIST - state.shortlist.length };
    },
  };
}

export { UpstreamError, SYSTEMS };
