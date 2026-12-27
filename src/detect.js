// Work out which job-board system (and which board) a URL or "system:board" string points to.
// Ported from careers-mcp (careers_mcp/detect.py). No network calls here.

export const SYSTEMS = ["greenhouse", "lever", "ashby", "smartrecruiters", "workday"];

const PATTERNS = [
  ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/embed\/job_board(?:\/js)?\?(?:[^"'\s]*&)?for=([A-Za-z0-9_-]+)/gi],
  ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?!embed|v1)([A-Za-z0-9_-]+)/gi],
  ["greenhouse", /boards-api\.greenhouse\.io\/v1\/boards\/([A-Za-z0-9_-]+)/gi],
  ["lever", /jobs(?:\.eu)?\.lever\.co\/([A-Za-z0-9_.-]+)/gi],
  ["lever", /api(?:\.eu)?\.lever\.co\/v0\/postings\/([A-Za-z0-9_.-]+)/gi],
  ["ashby", /jobs\.ashbyhq\.com\/([A-Za-z0-9_.%-]+)/gi],
  ["ashby", /api\.ashbyhq\.com\/posting-api\/job-board\/([A-Za-z0-9_.%-]+)/gi],
  ["smartrecruiters", /(?:careers|jobs)\.smartrecruiters\.com\/([A-Za-z0-9_-]+)/gi],
  ["smartrecruiters", /api\.smartrecruiters\.com\/v1\/companies\/([A-Za-z0-9_-]+)/gi],
];
const WD_JOBS = /\b([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:wday\/cxs\/[a-z0-9_-]+\/)?(?:[a-z]{2}(?:-[A-Za-z]{2})?\/)?([A-Za-z0-9_-]+)/gi;
const WD_SITE = /\b(wd\d+)\.myworkdaysite\.com\/(?:[a-z]{2}(?:-[A-Za-z]{2})?\/)?(?:recruiting|wday\/cxs)\/([a-z0-9_-]+)\/([A-Za-z0-9_-]+)/gi;
const WD_SKIP = new Set(["wday", "job", "login", "jobs", "apply", "recruiting", "cxs", "en-us"]);
const SKIP = new Set(["www", "api", "app", "apply", "careers", "jobs", "embed", "static", "assets", "cdn", "j"]);

export function findBoard(text) {
  for (const m of text.matchAll(WD_JOBS)) {
    const tenant = m[1].toLowerCase(), wd = m[2].toLowerCase(), site = m[3];
    if (WD_SKIP.has(site.toLowerCase()) || SKIP.has(tenant) || /^[a-z]{2}(-[a-z]{2})?$/i.test(site)) continue;
    return { system: "workday", board: `${tenant}.${wd}.myworkdayjobs.com/${tenant}/${site}` };
  }
  for (const m of text.matchAll(WD_SITE)) {
    const wd = m[1].toLowerCase(), tenant = m[2].toLowerCase(), site = m[3];
    if (WD_SKIP.has(site.toLowerCase()) || /^[a-z]{2}(-[a-z]{2})?$/i.test(site)) continue;
    return { system: "workday", board: `${wd}.myworkdaysite.com/${tenant}/${site}` };
  }
  for (const [system, re] of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const board = m[1].replace(/^[/.]+|[/.]+$/g, "");
      if (board && !SKIP.has(board.toLowerCase())) return { system, board };
    }
  }
  return null;
}

// Accepts a board URL, or "system:board" (e.g. "greenhouse:stripe"). Returns {system, board} or null.
export function detect(input) {
  const e = String(input || "").trim();
  if (!e || e.length > 500) return null;
  const m = e.match(/^(greenhouse|lever|ashby|smartrecruiters)\s*:\s*([A-Za-z0-9_.-]{1,100})$/i);
  if (m) return { system: m[1].toLowerCase(), board: m[2] };
  const url = /^https?:\/\//i.test(e) ? e : e.includes(".") && !/\s/.test(e) ? "https://" + e : null;
  if (!url) return null;
  const hit = findBoard(url);
  if (hit) return hit;
  if (url.includes("greenhouse.io")) {
    try {
      const q = new URL(url).searchParams.get("for");
      if (q && /^[A-Za-z0-9_-]+$/.test(q)) return { system: "greenhouse", board: q };
    } catch {}
  }
  return null;
}
