// [F142 replay-harness] Replay finished Haiku and Sonnet runs through F140's routing gate, offline: a local
// laya-serve is asked about each one; no Claude call is made. See src/eval/replay.ts.
//
//   node evals/replay-temporal.ts [--cutoff <calls>] [--home ~/.neuromesh] [--out <labels.jsonl>] [--no-export]
//                                 [--include-checks] [--repos <dir>] [--policy laya|progress] [--cheap haiku|sonnet] [--escalate-to senior|expert] [--haiku-weight 0.1667] [--sonnet-weight 0.5] [--timeout 5000]
//
// --repos: a folder of <task>/ clones at branch `base` (the task's upstream start), for runs whose repository is gone.
// Reads <home>/projects (run folders), <home>/evals/*/results.json and <home>/record/record.jsonl, and changes none of
// them. Writes the labelled dataset to <home>/routing/laya-labels.jsonl unless --no-export (local only; never commit it).
// Laya's address and paths come from NEUROMESH_LAYA_URL and friends (docs/29-laya-sidecar.md); Laya down is reported,
// and every run then routes by the probe alone, as F140 would.

import { join } from "node:path";
import { defaultHome } from "../src/engine/store.ts";
import { formatReplay, loadHistory, replay, writeLabels, DEFAULT_WEIGHTS } from "../src/eval/replay.ts";
import { enable, isOn } from "../src/features.ts";
import { LayaClient, layaConfig } from "../src/routing/laya-client.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name: string): boolean => args.includes(`--${name}`);
const positive = (raw: string | undefined, fallback: number): number => {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

async function main(): Promise<number> {
  if (!isOn("replay-harness")) {
    process.stderr.write("F142 replay-harness is disabled.\n");
    return 2;
  }
  const cutoff = Number(option("cutoff") ?? 4);
  if (!Number.isInteger(cutoff) || cutoff < 1 || cutoff > 40) {
    process.stderr.write("--cutoff takes a whole number of model calls of the cheap turn, 1 to 40 (F140 uses 4; F143 8).\n");
    return 2;
  }
  const home = option("home") ?? defaultHome();
  // The replay asks Laya on purpose, so the gate's client is switched on here (it is off by default in runs).
  enable("laya-gate");
  const laya = new LayaClient({ ...layaConfig(), timeoutMs: positive(option("timeout"), 5000) });
  const weights = { ...DEFAULT_WEIGHTS, haiku: positive(option("haiku-weight"), DEFAULT_WEIGHTS.haiku), sonnet: positive(option("sonnet-weight"), DEFAULT_WEIGHTS.sonnet) };
  const history = loadHistory(home);
  const { report, rows } = await replay(history.runs, history.skipped, { cutoff, ask: (text) => laya.decideRouting(text), weights, includeChecks: flag("include-checks"), policy: option("policy") === "progress" ? "progress" : "laya", ...(option("cheap") === "haiku" || option("cheap") === "sonnet" ? { cheap: option("cheap") as "haiku" | "sonnet" } : {}), ...(option("escalate-to") === "senior" ? { escalateTo: "senior" as const } : {}), ...(option("repos") ? { repos: option("repos")! } : {}) });
  console.log(formatReplay(report));
  if (!flag("no-export")) {
    const out = option("out") ?? join(home, "routing", "laya-labels.jsonl");
    writeLabels(out, rows);
    console.log(`\nLabels: ${rows.length} rows written to ${out} (local; not for the repository).`);
  }
  return 0;
}

process.exitCode = await main();
