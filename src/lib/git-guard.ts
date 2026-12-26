// Blame-anchored diff guard: finds deleted lines from fix/revert commits locally,
// asks 0GM-2.0 one focused question per hunk, and verifies quotes against local logs.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type OpenAI from "openai";
import { MODEL } from "./client.js";
import { LOG_PATH, SAVES_PATH, readLog } from "./log.js";

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_SAFE_FLAGS = ["-c", "core.quotepath=false"];
const LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock", "Cargo.lock", "poetry.lock"]);
const FIX_REVERT_RE = /\b(fix|fixes|fixed|revert|reverts|reverted|workaround|hack|guard|hotfix|regression)\b/i;

export type BlameCommit = { sha: string; summary: string; date: string };
export type RiskyHunk = { file: string; oldStart: number; oldCount: number; deletedLines: string[]; commit: BlameCommit };
export type RemovalScan = {
  targets: RiskyHunk[];
  totalDeletedHunks: number;
  matchedRiskyHunks: number;
  skippedFiles: number;
  binaryFiles: number;
  diffWasEmpty: boolean;
};
export type GuardFinding = {
  file: string;
  sha: string;
  commitSummary: string;
  commitDate: string;
  status: "WARN" | "NO_MATCH";
  verification?: "VERIFIED" | "UNVERIFIED";
  quote?: string;
  quoteDate?: string;
  why?: string;
  seconds: number;
};
export type CheckReport = { scan: RemovalScan; apiCalls: number; snapshotDate: string; findings: GuardFinding[] };

const runGit = (args: string[], cwd: string) =>
  execFileSync("git", [...GIT_SAFE_FLAGS, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });

export const isFixOrRevert = (summary: string) => FIX_REVERT_RE.test(summary);

export function parseDeletedHunks(diffText: string) {
  const hunks: Omit<RiskyHunk, "commit">[] = [];
  let skippedFiles = 0;
  let binaryFiles = 0;
  let file: string | null = null;
  let skip = false;
  let active: Omit<RiskyHunk, "commit"> | null = null;
  const flush = () => {
    if (active?.deletedLines.length) hunks.push(active);
    active = null;
  };

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      file = null;
      skip = false;
    } else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      binaryFiles++;
      skip = true;
    } else if (line.startsWith("--- a/")) {
      file = line.slice(6).trim();
      if (LOCKFILES.has(basename(file))) {
        skippedFiles++;
        skip = true;
      }
    } else if (line === "--- /dev/null") {
      skip = true;
    } else if (!skip && file) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
      if (m) {
        flush();
        const oldCount = m[2] === undefined ? 1 : Number(m[2]);
        if (oldCount > 0) active = { file, oldStart: Number(m[1]), oldCount, deletedLines: [] };
      } else if (active && line.startsWith("-") && !line.startsWith("---")) {
        active.deletedLines.push(line.slice(1));
      }
    }
  }
  flush();
  return { hunks, skippedFiles, binaryFiles };
}

// Inspects every commit blamed in the deleted range and returns the first fix/revert commit.
export function blameFixCommit(
  repoPath: string,
  file: string,
  oldStart: number,
  oldCount: number,
  baseRef = "HEAD",
): BlameCommit | null {
  const end = oldStart + Math.max(1, oldCount) - 1;
  let raw: string;
  try {
    raw = runGit(["blame", "--porcelain", `-L${oldStart},${end}`, baseRef, "--", file], repoPath);
  } catch {
    return null;
  }

  const commits = new Map<string, { summary?: string; ts?: number }>();
  let currentSha = "";
  for (const line of raw.split("\n")) {
    if (/^[0-9a-f]{40}\b/.test(line)) {
      currentSha = line.slice(0, 40);
      if (!/^0+$/.test(currentSha) && !commits.has(currentSha)) commits.set(currentSha, {});
    } else if (currentSha && commits.has(currentSha)) {
      const info = commits.get(currentSha)!;
      if (line.startsWith("summary ")) info.summary = line.slice(8).trim();
      else if (line.startsWith("author-time ")) info.ts = Number(line.slice(12).trim());
    }
  }

  for (const [sha, info] of commits) {
    if (info.summary && isFixOrRevert(info.summary)) {
      return {
        sha: sha.slice(0, 7),
        summary: info.summary,
        date: info.ts ? new Date(info.ts * 1000).toISOString().slice(0, 10) : "unknown",
      };
    }
  }
  return null;
}

export function readRecentGitLog(repoPath = ".", limit = 10): string[] {
  const count = Math.max(1, Math.min(30, limit));
  const out = runGit(["log", `-n${count}`, "--format=%h %cs %s"], repoPath).trim();
  return out ? out.split("\n") : [];
}

export function findRiskyRemovals(repoPath = ".", opts: { base?: string; maxHunks?: number } = {}): RemovalScan {
  const baseRef = opts.base?.trim();
  if (baseRef && (/^-/.test(baseRef) || /\s/.test(baseRef))) {
    throw new Error(`Invalid git ref: ${baseRef}`);
  }
  const diffArgs = baseRef
    ? ["diff", "--unified=0", "--no-color", "--no-ext-diff", baseRef, "--"]
    : ["diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff"];
  const diffText = runGit(diffArgs, repoPath);
  if (!diffText.trim()) {
    return { targets: [], totalDeletedHunks: 0, matchedRiskyHunks: 0, skippedFiles: 0, binaryFiles: 0, diffWasEmpty: true };
  }

  const { hunks, skippedFiles, binaryFiles } = parseDeletedHunks(diffText);
  const seen = new Set<string>();
  const matched: RiskyHunk[] = [];
  for (const h of hunks) {
    const commit = blameFixCommit(repoPath, h.file, h.oldStart, h.oldCount, baseRef || "HEAD");
    if (!commit) continue;
    const key = `${h.file}:${commit.sha}`;
    if (!seen.has(key)) {
      seen.add(key);
      matched.push({ ...h, commit });
    }
  }

  return {
    targets: matched.slice(0, opts.maxHunks ?? 3),
    totalDeletedHunks: hunks.length,
    matchedRiskyHunks: matched.length,
    skippedFiles,
    binaryFiles,
    diffWasEmpty: false,
  };
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function verifyQuote(quote: string, commitSubject: string, corpusTexts: string[]): "VERIFIED" | "UNVERIFIED" {
  const q = norm(quote);
  const subject = norm(commitSubject);
  if (q.length < 12 || (subject && (q === subject || subject.includes(q)))) return "UNVERIFIED";
  return corpusTexts.some((doc) => norm(doc).includes(q)) ? "VERIFIED" : "UNVERIFIED";
}

function latestSnapshotDate(savesPath = SAVES_PATH): string {
  if (!existsSync(savesPath)) return "not saved yet";
  const last = readFileSync(savesPath, "utf8").trim().split("\n").filter(Boolean).at(-1);
  try {
    const ts = last ? (JSON.parse(last) as { timestamp?: string }).timestamp : undefined;
    return ts ? ts.slice(0, 10) : "unknown";
  } catch {
    return "unknown";
  }
}

export async function checkRemovals(
  client: OpenAI,
  opts: { repoPath?: string; base?: string; maxHunks?: number; logPath?: string; corpusPaths?: string[]; savesPath?: string } = {},
): Promise<CheckReport> {
  const scan = findRiskyRemovals(opts.repoPath ?? ".", { base: opts.base, maxHunks: opts.maxHunks });
  const snapshotDate = latestSnapshotDate(opts.savesPath);
  if (!scan.targets.length) return { scan, apiCalls: 0, snapshotDate, findings: [] };

  const corpus = [
    ...readLog(opts.logPath ?? LOG_PATH).map((t) => t.content),
    ...(opts.corpusPaths ?? ["notes/architecture-decisions.md"]).filter(existsSync).map((p) => readFileSync(p, "utf8")),
  ];

  const findings: GuardFinding[] = [];
  for (const target of scan.targets) {
    const prompt = [
      `Lines are being deleted in ${target.file} from commit ${target.commit.sha} (${target.commit.date}: "${target.commit.summary}").`,
      `Deleted lines:\n${target.deletedLines.slice(0, 12).join("\n")}`,
      `Is there any past conversation or note in your memory explaining WHY this fix or guard exists beyond the commit message?`,
      `Reply with JSON only: {"found": true|false, "quote": "exact verbatim quote or empty", "date": "YYYY-MM-DD or empty", "why": "one sentence or empty"}. Never invent a quote or copy the commit message.`,
    ].join("\n\n");

    const t0 = Date.now();
    const res = await client.chat.completions.create({
      model: MODEL,
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    });
    const seconds = (Date.now() - t0) / 1000;
    const raw = res.choices[0]?.message?.content ?? "";
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)?.[1];
    let parsed: { found?: boolean; quote?: string; date?: string; why?: string } | null = null;
    try {
      parsed = JSON.parse((fenced ?? raw).trim());
    } catch {
      parsed = null;
    }

    if (parsed?.found && parsed.quote?.trim()) {
      findings.push({
        file: target.file,
        sha: target.commit.sha,
        commitSummary: target.commit.summary,
        commitDate: target.commit.date,
        status: "WARN",
        verification: verifyQuote(parsed.quote, target.commit.summary, corpus),
        quote: parsed.quote.trim(),
        quoteDate: parsed.date?.trim() || "unknown",
        why: parsed.why?.trim() || "",
        seconds,
      });
    } else if (!parsed && raw.trim()) {
      findings.push({
        file: target.file,
        sha: target.commit.sha,
        commitSummary: target.commit.summary,
        commitDate: target.commit.date,
        status: "WARN",
        verification: "UNVERIFIED",
        quote: raw.trim().slice(0, 240),
        quoteDate: "unknown",
        why: "Non-JSON response; verify manually.",
        seconds,
      });
    } else {
      findings.push({
        file: target.file,
        sha: target.commit.sha,
        commitSummary: target.commit.summary,
        commitDate: target.commit.date,
        status: "NO_MATCH",
        seconds,
      });
    }
  }
  return { scan, apiCalls: scan.targets.length, snapshotDate, findings };
}

export function formatCheckReport({ scan, apiCalls, snapshotDate, findings }: CheckReport): string {
  if (scan.diffWasEmpty) return "No diff found. Stage changes with `git add` or pass `--base HEAD`.";
  const lines: string[] = [];
  if (scan.skippedFiles || scan.binaryFiles) {
    lines.push(`Skipped: ${scan.skippedFiles} lockfile(s), ${scan.binaryFiles} binary file(s).`);
  }
  if (!scan.targets.length) {
    lines.push(`NO MATCH (0 API calls, memory snapshot: ${snapshotDate}). Checked ${scan.totalDeletedHunks} deleted hunk(s); none came from a fix or revert commit.`);
    return lines.join("\n");
  }
  if (scan.matchedRiskyHunks > scan.targets.length) {
    lines.push(`Note: ${scan.matchedRiskyHunks} fix/revert hunk(s) matched; checked first ${scan.targets.length}.`);
  }
  for (const f of findings) {
    if (f.status === "WARN") {
      lines.push(`WARN [${f.verification}] ${f.file} (blame ${f.sha}, ${f.commitDate}: "${f.commitSummary}") (${f.seconds.toFixed(1)}s)`);
      if (f.why) lines.push(`  Why: ${f.why}`);
      if (f.quote) lines.push(`  Quote (${f.quoteDate}): "${f.quote}"`);
    } else {
      lines.push(`NO MATCH (memory snapshot: ${snapshotDate}) ${f.file} (blame ${f.sha}, ${f.commitDate}: "${f.commitSummary}") (${f.seconds.toFixed(1)}s)`);
    }
  }
  lines.push(`Done: ${apiCalls} 0GM-2.0 lookup(s).`);
  return lines.join("\n");
}
