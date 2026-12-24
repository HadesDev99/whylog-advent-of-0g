// Door VI: function tools for WhyLog (check_removal, read_git_log, and starter add_to_gift_list).
// Usage: npm run tool
//    or: npm run tool -- "Check whether my staged diff deletes any past bug fix."
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type OpenAI from "openai";
import { MODEL, createClient, loadConfig, systemMessage } from "./lib/client.js";
import { checkRemovals, formatCheckReport, readRecentGitLog } from "./lib/git-guard.js";
import { GIFTS_PATH, logTurn } from "./lib/log.js";

type Gift = { person: string; gift: string; added: string };

export type ToolContext = {
  client?: OpenAI;
  repoPath?: string;
  giftsPath?: string;
  logPath?: string;
  corpusPaths?: string[];
  savesPath?: string;
};

export const tools: OpenAI.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "check_removal",
      description:
        "Inspect staged or base-ref git deletions with git blame, then ask 0GM-2.0 memory why any deleted fix or revert line exists.",
      parameters: {
        type: "object",
        properties: {
          base: {
            type: "string",
            description: "Optional git ref to diff against (omit to check staged changes)",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_git_log",
      description: "Read recent commit hashes, dates, and subjects from the repository (no author emails).",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "Number of recent commits to return (1 to 30, default 10)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_to_gift_list",
      description: "Add a gift idea for a person to the user's gift list.",
      parameters: {
        type: "object",
        properties: {
          person: { type: "string", description: "Who the gift is for" },
          gift: { type: "string", description: "The gift idea" },
        },
        required: ["person", "gift"],
      },
    },
  },
];

function readGifts(path = GIFTS_PATH): Gift[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Gift[]) : [];
}

export async function runTool(name: string, rawArgs: string, ctx: ToolContext = {}): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
  } catch {
    return JSON.stringify({ ok: false, error: "invalid JSON arguments" });
  }

  const repoPath = ctx.repoPath ?? ".";

  if (name === "check_removal") {
    if (!ctx.client) return JSON.stringify({ ok: false, error: "0GM client not initialized" });
    try {
      const base = typeof args.base === "string" && args.base.trim() ? args.base.trim() : undefined;
      const report = await checkRemovals(ctx.client, {
        repoPath,
        base,
        logPath: ctx.logPath,
        corpusPaths: ctx.corpusPaths,
        savesPath: ctx.savesPath,
      });
      return JSON.stringify({
        ok: true,
        apiCalls: report.apiCalls,
        findings: report.findings,
        summary: formatCheckReport(report),
      });
    } catch (err) {
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (name === "read_git_log") {
    try {
      const limit = typeof args.limit === "number" ? args.limit : 10;
      const commits = readRecentGitLog(repoPath, limit);
      return JSON.stringify({ ok: true, count: commits.length, commits });
    } catch (err) {
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (name === "add_to_gift_list") {
    const person = typeof args.person === "string" ? args.person.trim() : "";
    const gift = typeof args.gift === "string" ? args.gift.trim() : "";
    if (!person || !gift) return JSON.stringify({ ok: false, error: "person and gift are required" });
    const giftsPath = ctx.giftsPath ?? GIFTS_PATH;
    const gifts = readGifts(giftsPath);
    gifts.push({ person, gift, added: new Date().toISOString() });
    mkdirSync(dirname(giftsPath), { recursive: true });
    writeFileSync(giftsPath, JSON.stringify(gifts, null, 2) + "\n");
    return JSON.stringify({ ok: true, count: gifts.length, list: gifts.map((g) => `${g.person}: ${g.gift}`) });
  }

  return JSON.stringify({ ok: false, error: `unknown tool ${name}` });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = createClient(config);
  const messages: OpenAI.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content:
        `${systemMessage(config)} Use check_removal before deleting or refactoring past fixes, ` +
        `read_git_log to inspect recent commits, and add_to_gift_list for gift ideas.`,
    },
  ];

  async function turn(text: string): Promise<void> {
    messages.push({ role: "user", content: text });
    logTurn("user", text);
    for (let step = 0; step < 5; step++) {
      const res = await client.chat.completions.create({ model: MODEL, messages, tools });
      const msg = res.choices[0]?.message;
      if (!msg) return;
      messages.push(msg);
      const calls = msg.tool_calls ?? [];
      if (!calls.length) {
        const reply = msg.content ?? "";
        console.log(`${config.name}: ${reply}\n`);
        logTurn("assistant", reply);
        return;
      }
      for (const call of calls) {
        if (call.type !== "function") continue;
        const result = await runTool(call.function.name, call.function.arguments, { client });
        console.log(`  [tool] ${call.function.name}(${call.function.arguments}) -> ${result}`);
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }
  }

  const once = process.argv.slice(2).join(" ").trim();
  if (once) {
    await turn(once);
    return;
  }

  console.log(`Ask ${config.name} to check staged removals, inspect git log, or add a gift. Type /exit to stop.`);
  console.log(`Try: Check whether my staged diff deletes any past bug fix.\n`);
  const rl = createInterface({ input: stdin, output: stdout });
  while (true) {
    let text: string;
    try {
      text = (await rl.question("You: ")).trim();
    } catch {
      break;
    }
    if (!text) continue;
    if (text === "/exit" || text === "/quit") break;
    try {
      await turn(text);
    } catch (err) {
      console.error(`[error] ${(err as Error).message}`);
    }
  }
  rl.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
