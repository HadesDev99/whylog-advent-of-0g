// Blame-anchored Git diff guard on 0GM-2.0.
// Usage: npm run check [-- --base HEAD] [-- --repo /path/to/public-repo]
import { createClient, loadConfig } from "./lib/client.js";
import { checkRemovals, formatCheckReport } from "./lib/git-guard.js";

function parseArgs(argv: string[]): { repoPath: string; base?: string } {
  let repoPath = ".";
  let base: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo" && argv[i + 1]) {
      repoPath = argv[++i];
    } else if (argv[i] === "--base" && argv[i + 1]) {
      base = argv[++i];
    }
  }
  return { repoPath, base };
}

const { repoPath, base } = parseArgs(process.argv.slice(2));
const config = loadConfig();
const client = createClient(config, { timeoutMs: 5 * 60 * 1000 });
const report = await checkRemovals(client, { repoPath, base });
console.log(formatCheckReport(report));
