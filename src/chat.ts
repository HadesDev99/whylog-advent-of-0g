// Doors I and II: streamed multi-turn chat for WhyLog. Every turn goes to data/log.jsonl.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type OpenAI from "openai";
import { MODEL, createClient, loadConfig, systemMessage } from "./lib/client.js";
import { LOG_PATH, logTurn, readLog } from "./lib/log.js";
import { countTokens } from "./lib/tokens.js";

const DOOR3_SAFE_TARGET = 85_000;

const config = loadConfig();
const client = createClient(config);

const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: systemMessage(config) }];

function printStats(): void {
  const history = readLog();
  const tokens = history.reduce((sum, entry) => sum + countTokens(entry.content), 0);
  const missing = Math.max(0, DOOR3_SAFE_TARGET - tokens);
  console.log(
    `[stats] Log turns: ${history.length} (~${tokens.toLocaleString("en-US")} tokens). ` +
      `Safe Door III target (~${DOOR3_SAFE_TARGET.toLocaleString("en-US")}): ` +
      `${missing === 0 ? "ready" : `need ~${missing.toLocaleString("en-US")} more tokens via --with files`}\n`,
  );
}

console.log(`You are talking to ${config.name} on ${MODEL}.`);
console.log(`Every turn is saved to ${LOG_PATH}. Commands: /stats, /exit.\n`);

const rl = createInterface({ input: stdin, output: stdout });
rl.on("SIGINT", () => {
  rl.close();
  process.exit(0);
});

while (true) {
  let text: string;
  try {
    text = (await rl.question("You: ")).trim();
  } catch {
    break;
  }
  if (!text) continue;
  if (text === "/exit" || text === "/quit") break;
  if (text === "/stats") {
    printStats();
    continue;
  }

  messages.push({ role: "user", content: text });
  logTurn("user", text);

  stdout.write(`${config.name}: `);
  let reply = "";
  const t0 = Date.now();
  try {
    const stream = await client.chat.completions.create({ model: MODEL, messages, stream: true });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content ?? "";
      reply += delta;
      stdout.write(delta);
    }
  } catch (err) {
    console.error(`\n[error] ${(err as Error).message}`);
    messages.pop();
    continue;
  }
  const seconds = ((Date.now() - t0) / 1000).toFixed(1);
  stdout.write(`\n(${seconds}s)\n\n`);

  messages.push({ role: "assistant", content: reply });
  logTurn("assistant", reply);
}

rl.close();
