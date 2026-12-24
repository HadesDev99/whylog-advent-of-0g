# WhyLog Engineering Notes

Architecture notes for Door III (`npm run save -- --with notes/architecture-decisions.md ...`).
Keep entries focused on public engineering rationale so 0GM-2.0 can recall them verbatim with dates.

## NOTE-001: Centralize X-0G-Source-Id inside createClient (2026-12-20)
- Choice: Keep `X-0G-Source-Id` configured once inside `src/lib/client.ts` from `agent.config.json` (`advent-of-0g`), protected by `test/client.test.ts`.
- Why: Every Advent of 0G door and January candle is stamped from that header. Centralizing it ensures `chat`, `save`, `ask`, `check`, and `tool` never drop it.

## NOTE-002: Keep maxRetries at 0 on memory writes (2026-12-20)
- Choice: Disable automatic retries in `src/save.ts`.
- Why: 0GM-2.0 bills memory writes per save call above 65,536 tokens. An automatic retry after a slow upstream timeout risks writing and paying for the same memory twice.

## NOTE-003: Anchor diff checks with local git blame before calling 0GM-2.0 (2026-12-20)
- Choice: Run `git diff --unified=0` and `git blame` locally to filter deletions originating from `fix`, `revert`, `workaround`, `hack`, `guard`, or `regression` commits, then ask 0GM-2.0 one focused question per hunk (max 3).
- Why: `git blame` is instant, free, and deterministic for finding commit hashes; 0GM-2.0 memory is best used for one specific question at a time to recall debugging context that never made it into commit messages.

## NOTE-004: Verify returned quotes against local logs (2026-12-20)
- Choice: Cross-check every quote returned by `checkRemovals` verbatim against local `data/log.jsonl` (and reject echoed commit subjects), printing `NO MATCH` instead of `CLEAN` when nothing matches.
- Why: 0GM-2.0 recall is strong but not infallible. Local verification catches hallucinations in under 10 lines of code, and honest `NO MATCH` messaging avoids false confidence.

## NOTE-005: Keep 0gm-memory isolated to public demo repos on Door V (2026-12-20)
- Choice: Run Door V (`0gm-memory`) strictly inside this public repo, followed by a direct `npm run ask` or `npm run check` call.
- Why: One `pc.0g.ai` account shares a single 30-day remote memory wallet, so running `0gm-memory` in private work repos risks uploading sensitive context; following up with `WhyLog` also guarantees the `X-0G-Source-Id` campaign header stamps Door V.
