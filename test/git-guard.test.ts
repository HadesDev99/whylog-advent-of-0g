// Offline tests for WhyLog blame-anchored git guard and Door VI tools.
// Uses temporary git repos and mocked HTTP fetch, so nothing leaves your machine.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { MODEL, SOURCE_HEADER, createClient } from "../src/lib/client.js";
import {
  checkRemovals,
  findRiskyRemovals,
  formatCheckReport,
  readRecentGitLog,
  verifyQuote,
} from "../src/lib/git-guard.js";
import { runTool, tools } from "../src/tool.js";

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "whylog-git-test-"));
  tempDirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Test Builder"]);
  git(dir, ["config", "user.email", "builder@example.com"]);
  writeFileSync(join(dir, "http.ts"), "export const timeoutMs = 5000;\nexport const retries = 0;\n");
  writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion": 3}\n');
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "chore: initial files"]);
  return dir;
}

function makeMockClient(replyContent: string, seenHeaders: Headers[]) {
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenHeaders.push(new Headers(init?.headers));
    const body = {
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 0,
      model: MODEL,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: replyContent } }],
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  return createClient(
    { name: "WhyLog", systemPrompt: "", sourceId: "advent-of-0g" },
    { apiKey: "test-key", fetch: fakeFetch, maxRetries: 0 },
  );
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("git-guard local blame filter", () => {
  it("catches deletions from fix commits and skips lockfiles", () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "http.ts"),
      "export const timeoutMs = 5000;\nexport const retries = 0;\n// retry on 429\nexport const backoffMs = 1500;\n",
    );
    git(repo, ["add", "http.ts"]);
    git(repo, ["commit", "-q", "-m", "fix: retry on 429 from upstream"]);

    // Stage deletion of the fix plus a lockfile edit.
    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\nexport const retries = 0;\n");
    writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion": 3, "changed": true}\n');
    git(repo, ["add", "http.ts", "package-lock.json"]);

    const scan = findRiskyRemovals(repo);
    assert.equal(scan.diffWasEmpty, false);
    assert.equal(scan.skippedFiles, 1);
    assert.equal(scan.targets.length, 1);
    assert.equal(scan.targets[0]?.file, "http.ts");
    assert.equal(scan.targets[0]?.commit.summary, "fix: retry on 429 from upstream");
    assert.match(scan.targets[0]?.commit.sha ?? "", /^[0-9a-f]{7}$/);
  });

  it("finds a fix commit even when a single deleted hunk starts with a chore line", () => {
    const repo = makeTempRepo();
    writeFileSync(
      join(repo, "http.ts"),
      "export const timeoutMs = 5000;\nexport const retries = 0;\nexport const backoffMs = 1500;\n",
    );
    git(repo, ["add", "http.ts"]);
    git(repo, ["commit", "-q", "-m", "fix: backoff for upstream 429"]);

    // Delete both an original chore line AND the fix line in one contiguous hunk.
    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\n");
    git(repo, ["add", "http.ts"]);

    const scan = findRiskyRemovals(repo);
    assert.equal(scan.targets.length, 1);
    assert.equal(scan.targets[0]?.commit.summary, "fix: backoff for upstream 429");
  });

  it("makes zero API calls when deleted lines only came from regular chore commits", async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "http.ts"), "export const retries = 0;\n");
    git(repo, ["add", "http.ts"]);

    const seen: Headers[] = [];
    const client = makeMockClient("{}", seen);
    const report = await checkRemovals(client, { repoPath: repo, logPath: join(repo, "missing.jsonl") });

    assert.equal(report.apiCalls, 0);
    assert.equal(seen.length, 0);
    assert.match(formatCheckReport(report), /NO MATCH \(0 API calls/);
  });

  it("omits author emails from readRecentGitLog", () => {
    const repo = makeTempRepo();
    const lines = readRecentGitLog(repo, 5);
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.includes("chore: initial files"));
    assert.ok(!lines[0]?.includes("builder@example.com"));
  });

  it("rejects flag-like git base refs", () => {
    const repo = makeTempRepo();
    assert.throws(() => findRiskyRemovals(repo, { base: "--output=/tmp/pwn" }), /Invalid git ref/);
  });

  it("catches deleted fix lines in non-ASCII filenames without quotepath escaping", () => {
    const repo = makeTempRepo();
    const utf8File = "ghi-chú.ts";
    writeFileSync(join(repo, utf8File), "export const keepGuard = true;\n");
    git(repo, ["add", utf8File]);
    git(repo, ["commit", "-q", "-m", "fix: preserve utf8 guard"]);

    writeFileSync(join(repo, utf8File), "");
    git(repo, ["add", utf8File]);

    const scan = findRiskyRemovals(repo);
    assert.equal(scan.targets.length, 1);
    assert.equal(scan.targets[0]?.file, utf8File);
    assert.equal(scan.targets[0]?.commit.summary, "fix: preserve utf8 guard");
  });
});

describe("quote verification and checkRemovals", () => {
  it("verifies verbatim quotes from local corpus and rejects echoed commit subjects", () => {
    const corpus = ["Upstream returns 429 bursts every Monday at 09:00 UTC, so backoffMs must stay 1500."];
    assert.equal(
      verifyQuote("Upstream returns 429 bursts every Monday at 09:00 UTC", "fix: retry on 429 from upstream", corpus),
      "VERIFIED",
    );
    assert.equal(
      verifyQuote("fix: retry on 429 from upstream", "fix: retry on 429 from upstream", corpus),
      "UNVERIFIED",
    );
    assert.equal(verifyQuote("Invented quote not in logs at all", "fix: retry on 429 from upstream", corpus), "UNVERIFIED");
  });

  it("marks matched memory quote as VERIFIED and keeps X-0G-Source-Id header", async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\nexport const backoffMs = 1500;\n");
    git(repo, ["add", "http.ts"]);
    git(repo, ["commit", "-q", "-m", "fix: guard against 429 burst"]);

    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\n");
    git(repo, ["add", "http.ts"]);

    const logPath = join(repo, "log.jsonl");
    writeFileSync(
      logPath,
      JSON.stringify({
        role: "user",
        content: "We kept backoffMs at 1500 because the billing gateway throttles bursts with 429.",
        timestamp: "2026-12-25T02:00:00Z",
      }) + "\n",
    );

    const seen: Headers[] = [];
    const client = makeMockClient(
      JSON.stringify({
        found: true,
        quote: "We kept backoffMs at 1500 because the billing gateway throttles bursts with 429.",
        date: "2026-12-25",
        why: "Removing backoffMs re-exposes the billing gateway 429 outage.",
      }),
      seen,
    );

    const report = await checkRemovals(client, {
      repoPath: repo,
      logPath,
      corpusPaths: [],
      savesPath: join(repo, "missing-saves.jsonl"),
    });

    assert.equal(report.apiCalls, 1);
    assert.equal(seen[0]?.get(SOURCE_HEADER), "advent-of-0g");
    assert.equal(report.findings[0]?.status, "WARN");
    assert.equal(report.findings[0]?.verification, "VERIFIED");
    assert.match(formatCheckReport(report), /WARN \[VERIFIED\] http\.ts/);
  });

  it("parses fenced JSON cleanly even when the model appends trailing prose", async () => {
    const repo = makeTempRepo();
    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\nexport const backoffMs = 1500;\n");
    git(repo, ["add", "http.ts"]);
    git(repo, ["commit", "-q", "-m", "fix: backoff guard"]);

    writeFileSync(join(repo, "http.ts"), "export const timeoutMs = 5000;\n");
    git(repo, ["add", "http.ts"]);

    const seen: Headers[] = [];
    const client = makeMockClient(
      '```json\n{"found": false, "quote": "", "date": "", "why": ""}\n```\n\nNo past conversation matched.',
      seen,
    );
    const report = await checkRemovals(client, {
      repoPath: repo,
      logPath: join(repo, "missing.jsonl"),
      corpusPaths: [],
      savesPath: join(repo, "missing-saves.jsonl"),
    });

    assert.equal(report.apiCalls, 1);
    assert.equal(report.findings[0]?.status, "NO_MATCH");
  });
});

describe("Door VI tools", () => {
  it("exposes check_removal, read_git_log, and add_to_gift_list", () => {
    const names = tools
      .filter((t): t is Extract<typeof t, { type: "function" }> => t.type === "function")
      .map((t) => t.function.name);
    assert.deepEqual(names, ["check_removal", "read_git_log", "add_to_gift_list"]);
  });

  it("runs read_git_log, check_removal, and rejects invalid JSON safely", async () => {
    const repo = makeTempRepo();
    const logRes = JSON.parse(await runTool("read_git_log", JSON.stringify({ limit: 5 }), { repoPath: repo })) as {
      ok: boolean;
      count: number;
    };
    assert.equal(logRes.ok, true);
    assert.equal(logRes.count, 1);

    const seen: Headers[] = [];
    const client = makeMockClient("{}", seen);
    const checkRes = JSON.parse(
      await runTool("check_removal", "{}", { client, repoPath: repo, logPath: join(repo, "missing.jsonl") }),
    ) as { ok: boolean; apiCalls: number };
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.apiCalls, 0);

    const bad = JSON.parse(await runTool("read_git_log", "{broken")) as { ok: boolean; error: string };
    assert.equal(bad.ok, false);
    assert.match(bad.error, /invalid JSON/i);
  });
});
