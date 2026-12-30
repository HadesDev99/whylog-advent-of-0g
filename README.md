# WhyLog (Advent of 0G)

**WhyLog: when your AI agent deletes an old bug fix, 0GM-2.0 quotes back, verbatim and dated, why that line exists.**

Built on [0GM-2.0](https://pc.0g.ai/models/0gm-2.0) for [Advent of 0G](https://advent.0g.ai) (Request 01: *A coding agent that remembers why*).

## How It Works

`git blame` already knows *which* commit added a line, fast and locally. What Git rarely captures is the debugging conversation outside the commit message: *why* that workaround existed in the first place.

`WhyLog` splits the job cleanly:

1. **Deterministic local filter (`git diff --unified=0` + `git blame`):** Finds deleted lines whose originating commit matches `fix`, `revert`, `workaround`, `hack`, `guard`, `hotfix`, or `regression`. Harmless diffs finish instantly with **0 API calls**.
2. **One focused `0GM-2.0` lookup per hunk (max 3):** Sends one specific question per risky hunk (free memory read, carrying `X-0G-Source-Id: advent-of-0g`) asking for prior chat/session context beyond the commit subject.
3. **Local quote verification (`VERIFIED` vs `UNVERIFIED`):** Cross-checks every returned quote verbatim against local `data/log.jsonl` (and rejects echoed commit subjects). When nothing matches, it prints `NO MATCH (memory snapshot: <date>)` rather than falsely claiming `CLEAN`.

## Setup

Requires Node 22 or newer and an API key from [pc.0g.ai](https://pc.0g.ai/dashboard/api-keys).

```sh
npm install
cp .env.example .env   # paste ZG_API_KEY=...
npm test
npm run typecheck
```

## Commands

| Command | Purpose |
| :--- | :--- |
| `npm run chat` | Streamed chat with `WhyLog` (Doors I and II). Appends every turn to `data/log.jsonl`. Supports `/stats` and `/exit`. |
| `npm run save -- --with <files...>` | Sends one multi-turn save call over 65,536 tokens to write a memory snapshot to `0GM-2.0` (Door III). |
| `npm run ask -- "question"` | Fresh call with no chat history to test verbatim recall (Door IV and January candles). |
| `npm run check [-- --base HEAD]` | Blame-anchored diff guard on staged changes (or against `--base <ref>`). |
| `npm run tool` | Door VI agent with `check_removal`, `read_git_log`, and `add_to_gift_list` function tools. |
| `npm run clear` | Confirmation-gated account memory wipe (`<<MSA_CLEAR_MEMORY>>`). |
| `npm test` | Offline unit tests using temporary Git repos and mocked HTTP (0 API calls). |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`). |

### Optional Pre-Push Snippet

Because each `0GM-2.0` lookup takes several seconds, `npm run check` is best run on demand, via the Door VI `check_removal` tool, or as an advisory `pre-push` hook:

```sh
# .git/hooks/pre-push
npm run check -- --base origin/main || true
```

## Live Demo Output (26 Dec 2026, 91,464-Token Memory Snapshot)

After saving Door I/II logs plus notes to `0GM-2.0` (`npm run save`, 15.7s, 91,464 `memory_write_tokens`), staging a deletion of `GIT_SAFE_FLAGS` (`core.quotepath=false`) from commit `852ade5` and running `npm run check` produced:

```text
WARN [VERIFIED] src/lib/git-guard.ts (blame 852ade5, 2026-12-25: "fix: disable git quotepath so non-ASCII paths are not dropped") (7.3s)
  Why: Git's default quotepath behavior octal-escapes non-ASCII filenames, breaking the --- a/ prefix check and causing deleted bug fixes to disappear silently.
  Quote (2026-12-25): "on Vietnamese and UTF-8 repos on macOS, git diff octal-escapes non-ASCII filenames inside double quotes like "a/ghi-ch\303\272.ts", which silently breaks our --- a/ prefix check so deleted bug fixes vanish without warning."
Done: 1 0GM-2.0 lookup(s).
```

## Recall Benchmark (27 Dec 2026, Fresh `npm run ask` Calls)

Measured with 5 fresh no-history `npm run ask` calls against the 91,464-token `0GM-2.0` memory snapshot (average latency **4.2s**, **5/5** verbatim hits):

| # | Specific question | Verbatim recall | Latency |
| :--- | :--- | :--- | :--- |
| 1 | Christmas wish (Door I letter) | Hit (`"a calm, bug-free week"`) | 2.0s |
| 2 | Three facts about the builder (Door I) | Hit (full sentence word for word) | 4.0s |
| 3 | Why `-c core.quotepath=false` was added in `852ade5` (Door II) | Hit (exact macOS UTF-8 octal-escape quote) | 6.1s |
| 4 | Why `findRiskyRemovals` rejects flag-like refs (Door II) | Hit (exact Door VI argument injection quote) | 3.7s |
| 5 | Why `src/save.ts` keeps `maxRetries` at 0 (Door II) | Hit (exact double-write/billing quote) | 5.4s |

**Real-world observation:** All 5 quotes matched verbatim, while timestamp conversion in Q3 drifted when the model converted Unix timestamp `1798272662` (`2026-12-26 UTC`) in prose. Anchoring commit dates locally via `git blame` and verifying quotes against `data/log.jsonl` removes that drift.

## Door V and VI Integration Verified

* **Door V (`0gm-memory` MCP, 28 Dec):** Connected `0gm-memory` (`0.1.1`) locally to Claude Code and Codex CLI inside this public repo only; both retrieved the exact verbatim rationale for commit `852ade5` from the shared `0GM-2.0` memory wallet.
* **Door VI (`npm run tool`, 29 Dec):** Prompting WhyLog to inspect a staged deletion of commit `852ade5` triggered both `check_removal` (`WARN [VERIFIED]` in 7.8s with verbatim quote) and `read_git_log` (recent commit list without author emails) via OpenAI-compatible function calling.

## Honest Limits and Privacy

* **Memory is a dated snapshot:** `0GM-2.0` writes memory only when a single multi-turn call passes 65,536 tokens. `WhyLog` checks against the latest saved snapshot plus any `0gm-memory` sessions saved on the same account; new chats or commits after the last save are not visible until saved again.
* **Public repos only unless you accept remote storage:** Do not run `0gm-memory` (Door V) or save private repository context unless you accept that content living in 0G remote memory for 30 days.
* **Secrets stay local:** `.env` and `data/` are gitignored, and `read_git_log` omits author email addresses.

## License

[MIT](LICENSE)
