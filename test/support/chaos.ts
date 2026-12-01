// The fault harness: one seeded random run of the engine against agents that
// misbehave, and the rules every run must keep whatever they do.
//
// It makes no model calls. A seed fixes the repository, the preset, the request
// and what every agent turn does (good work, wrong work, nothing, an error, a
// quota limit, a revoked login, a hang, a crash, unusable answers, damage to
// the work folder), so a failing seed replays exactly:
//   node evals/chaos.ts --seed 1234
//
// Used by test/chaos.test.ts (a fixed set of seeds on every change) and by
// evals/chaos.ts (many seeds at once).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentBackend, AgentRequest, AgentResult } from "../../src/backends/types.ts";
import { applyRun } from "../../src/engine/apply.ts";
import { resumeRun, startRun } from "../../src/engine/run.ts";
import type { EngineContext } from "../../src/engine/run.ts";
import { loadState } from "../../src/engine/store.ts";
import type { NeuromeshEvent } from "../../src/engine/store.ts";
import type { RoleChain, RoleConfig, RunState } from "../../src/engine/types.ts";
import { FEATURES } from "../../src/features.ts";
import type { Preset } from "../../src/presets/presets.ts";
import { estimateCost } from "../../src/usage/prices.ts";
import { formatEvent } from "../../src/cli/format.ts";
import { git } from "../../src/workspace/git.ts";
import { conformal, startMockLaya } from "./mock-laya.ts";
import type { MockLaya } from "./mock-laya.ts";

/** [F140 temporal-cascade] What the cheap model leaves and thinks; neither may reach an escalated solver. */
const TEMPORAL_POISON = "cheap-probe-edit";
const CHEAP_DIAGNOSIS = "CHEAP-DIAGNOSIS: the root cause is elsewhere";

export interface ChaosOptions {
  /** A folder the run may fill and that the caller removes. */
  scratch: string;
  /** Most agent turns before the run is called a runaway. */
  maxCalls?: number;
  /** Most milliseconds before the run is called hung. */
  deadlineMs?: number;
  /** Print every event and agent turn as it happens. */
  trace?: boolean;
  /**
   * Kill this very process (SIGKILL, as a crash or a closed laptop would) a
   * moment after this agent turn starts. Run the seed in a child process.
   */
  killAt?: number;
  /** Carry on a run that a killed process left in `scratch`, the way `neuromesh resume` would. */
  resume?: boolean;
}

export interface ChaosResult {
  seed: number;
  /** One line: what this seed set up. */
  scenario: string;
  status: string;
  reason?: string;
  calls: number;
  resumes: number;
  ms: number;
  /** Rules the run broke; empty when it kept them all. */
  violations: string[];
  /** Paths of F100 to F104 and F115 this run took (a race, a race that was won, blind tests and what became of them, a moved turn), so a clean sweep can be told from an idle one. */
  seen?: string[];
}

/** mulberry32: small, fast, and the same on every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Dice {
  chance(p: number): boolean;
  int(lo: number, hi: number): number;
  pick<T>(items: readonly T[]): T;
  weighted<T extends string>(table: Record<T, number>): T;
}

function dice(seed: number): Dice {
  const next = prng(seed);
  return {
    chance: (p) => next() < p,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (items) => items[Math.floor(next() * items.length)]!,
    weighted: (table) => {
      const entries = Object.entries(table) as [string, number][];
      let at = next() * entries.reduce((n, [, w]) => n + w, 0);
      for (const [key, w] of entries) {
        at -= w;
        if (at <= 0) return key as never;
      }
      return entries[entries.length - 1]![0] as never;
    },
  };
}

// Through the engine's own git helper, which survives a lock held for a moment and Xcode being away.
const sh = (cwd: string, ...args: string[]): string => git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args);

const props = (r: AgentRequest): Record<string, unknown> => (r.outputSchema?.properties as Record<string, unknown> | undefined) ?? {};
type Call = "scout" | "spec" | "plan" | "review" | "advice" | "diagnose" | "blind" | "reproduce" | "lead" | "report" | "evidence" | "patch" | "build";
function callKind(r: AgentRequest): Call {
  const p = props(r);
  if ("facts" in p) return "scout";
  if ("design" in p) return "spec";
  if ("tasks" in p) return "plan";
  if ("verdict" in p) return "review";
  if ("diagnosis" in p) return "advice";
  // [F84 bottleneck-diagnostic]
  if ("bottleneck" in p) return "diagnose";
  // [F101 blind-tests]
  if ("tests" in p) return "blind";
  // [F115 reproduce-first]
  if ("path" in p && "command" in p) return "reproduce";
  // [F120 lead]
  if ("decision" in p) return "lead";
  // [F122 lead-scout] [F123 lead-evidence]
  if ("report" in p) return "report";
  if ("evidence" in p) return "evidence";
  // [F127 patch-lead]
  if ("edits" in p) return "patch";
  return "build";
}

/** Answers no parser should choke on. */
const GARBAGE: unknown[] = [null, "not json at all", {}, [], 42, { tasks: [null] }, { tasks: "three" }, { tasks: [{ id: 7 }] }, { verdict: 5, findings: "none" }, { verdict: "fail" }, { verdict: "fail", findings: [null, 3] }, { status: 3, summary: null }, { diagnosis: [], steps: "do it" }, { facts: "one" }, { name: 1, tasks: [{}], acceptance: "run it" }, { summary: "x".repeat(200_000) }];

// The features that keep a run alive are never switched off here: the rules below rest on them.
const PROTECTIVE = ["heal-worktree", "adapter-guard", "sync-before-checks", "leftover-stop"];
const OPTIONAL = FEATURES.filter((f) => f.optional && !PROTECTIVE.includes(f.key)).map((f) => f.key);
// Features that start other programs the harness does not model (a terminal recorder, package installs).
const ALWAYS_OFF = ["screen-check"];
// [F139 laya-gate] The harness keeps Laya's timeout at 500 ms, so its "late" sidecar (900 ms) still times out;
// real runs default to 5 s (measured warm latency 0.36 to 0.44 s).
process.env.NEUROMESH_LAYA_TIMEOUT_MS ??= "500";

export async function runChaos(seed: number, options: ChaosOptions): Promise<ChaosResult> {
  let d = dice(seed);
  const started = Date.now();
  const maxCalls = options.maxCalls ?? 160;
  const deadlineMs = options.deadlineMs ?? 120_000;
  const violations: string[] = [];
  const broke = (rule: string): void => {
    if (!violations.includes(rule)) violations.push(rule);
  };

  // [F100-F104] Their own dice, so the rest of a seed's scenario stays what it was.
  const phaseDice = dice(seed + 2_222_221);
  // [F101 blind-tests] A quarter of the runs ask for the kind of work that gets blind tests, in a repository
  // that has a definition the request names (F100's lead).
  const withBlind = phaseDice.chance(0.25);
  // [F104 quota-shift] A third of the runs may move cheap turns to another tool's model.
  // [F115 reproduce-first] A fifth of the runs report a bug (the brief then calls the request one), and the harness switches the
  // feature on (it is off by default). Its own dice again, so a seed's scenario otherwise stays what it was.
  const reproDice = dice(seed + 3_333_331);
  const withRepro = reproDice.chance(0.2);
  // [F120 lead] A quarter of the runs have the expert lead: team mode, its plan and up to two reviews (own dice).
  const leadDice = dice(seed + 7_777_771);
  const withLead = leadDice.chance(0.25);
  const leadReviews = leadDice.int(1, 2);
  // [F119 green-checks] A fifth of the runs with checks start green: the project's tests already pass and test nothing the
  // request asks for (a real repository's suite, as in SWE-bench-Live). Its own dice, so a seed's scenario otherwise stays.
  const greenStart = dice(seed + 6_666_661).chance(0.2) && !withRepro && !withBlind;
  // [F136 lean-runner] A third of the runs put the one unplanned task to the model lean (own dice).
  const withLean = dice(seed + 5_555_551).chance(0.33);
  // [F138 structural-probe] A third of the runs probe the repository at the start (own dice).
  const withProbe = dice(seed + 8_888_881).chance(0.33);
  // [F140 temporal-cascade] A quarter of the runs (solo, no lead) go through the temporal cascade, with a mock Laya
  // that decides, abstains, answers late, fails, talks nonsense or is not there at all (own dice).
  const temporalDice = dice(seed + 1_212_121);
  const withTemporal = temporalDice.chance(0.25) && !withLead;
  const layaKind = temporalDice.weighted({ cheap: 2, sonnet: 2, opus: 2, abstain: 1, review: 1, late: 1, http500: 1, garbage: 1, offline: 1.5 });
  const temporalCaps = { probeMaxTurns: temporalDice.int(1, 4), trivialMaxTurns: temporalDice.int(2, 6), continueMaxTurns: temporalDice.int(1, 6) };
  // [F143 progress-gate] Two in five temporal runs route by the cheap model's progress (to the senior or the expert),
  // half of them with Laya still asked as advice; the cheap model's stream log shows an edit or only reads.
  const withProgress = withTemporal && temporalDice.chance(0.4);
  const progressAdvice = withProgress && temporalDice.chance(0.5);
  const escalateTo = temporalDice.chance(0.5) ? ("senior" as const) : ("expert" as const);
  // [F144 temporal-full-prompt] Its own dice, so the draws above stay as they were: two in five temporal runs put the
  // solo prompt (map included) to the probe and the clean-room solver, half of those without the lean runner.
  const fullDice = dice(seed + 3_141_592);
  const withFullPrompt = withTemporal && fullDice.chance(0.4);
  const fullNoLean = withFullPrompt && fullDice.chance(0.5);
  // [F145 probe-timeout] Seen in a real run (2026-11-30, Tuxemon-3068): the cheap probe hung after 3 model calls until the
  // 40-minute turn limit. A fifth of temporal runs get a probe that never answers, under a probe limit far below the
  // run's turn limit (own dice).
  const probeHangs = withTemporal && dice(seed + 4_242_421).chance(0.2);
  let probeHung = false;
  // [F146 cheap-status] [F147 temporal-green-start] Seen in a real run (2026-12-01, 20261201-093756-42eb): the probe wrote
  // one markdown file, answered status "split" within its cap, the suite was green at the start and stayed green, and the
  // change was merged as passed. A tenth of temporal runs get that probe; another tenth one that says "done" after
  // changing only a markdown file (own dice).
  const probeOddity = withTemporal && !probeHangs ? dice(seed + 4_646_461).weighted({ none: 8, split: 1, docsOnly: greenStart ? 4 : 1 }) : "none";
  let oddProbe = false;
  // [F12 context-packet] [F100 start-here] A fifth of the repositories track a link to a folder and a broken link, which
  // git ls-files lists as paths, as it does a submodule (ansible__molecule-4534: both features crashed with EISDIR). Own dice.
  const awkwardPaths = dice(seed + 2_222_221).chance(0.2);
  const quotaShift = phaseDice.chance(0.33) ? { backend: "fake", window: "five_hour", above: phaseDice.pick([0.05, 0.22, 0.9]), to: [{ backend: "other", model: "shift-1", tier: "worker" as const }] } : undefined;
  // ---- The repository: its check passes when every listed file says "ok".
  const repo = join(options.scratch, `repo-${seed}`);
  const home = join(options.scratch, `home-${seed}`);
  if (!options.resume) mkdirSync(repo, { recursive: true });
  const fileCount = d.int(1, 4);
  const files = Array.from({ length: fileCount }, (_, i) => d.pick([`f${i + 1}.txt`, `src/part${i + 1}.txt`, `dir with space/f${i + 1}.txt`]));
  const withChecks = d.chance(0.85);
  const slowCheck = d.chance(0.05);
  if (options.resume) {
    // The repository is already there, from the process that was killed.
  } else if (withChecks) {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "chaos", private: true, scripts: { test: "node check.js" } }));
    writeFileSync(
      join(repo, "check.js"),
      `const fs=require('fs');${slowCheck ? "const t=Date.now();while(Date.now()-t<400){}" : ""}for(const f of ${JSON.stringify(greenStart ? ["suite.txt"] : files)}){if(!fs.existsSync(f)||fs.readFileSync(f,'utf8').trim()!=='ok'){console.error('expected '+f+' to say ok');process.exit(1)}}for(const f of fs.readdirSync('.')){if(/^blind-fail/.test(f)){console.error('AssertionError: the blind test '+f+' fails');process.exit(1)}}`,
    );
    if (greenStart) writeFileSync(join(repo, "suite.txt"), "ok\n");
  } else {
    writeFileSync(join(repo, "README.md"), "a project without checks\n");
  }
  if (!options.resume && withBlind) writeFileSync(join(repo, "queue.js"), "function boundedQueue(limit) {\n  return [];\n}\nmodule.exports = { boundedQueue };\n");
  if (!options.resume && awkwardPaths) {
    mkdirSync(join(repo, "vendored"), { recursive: true });
    writeFileSync(join(repo, "vendored", "notes.txt"), "kept\n");
    symlinkSync("vendored", join(repo, "linked-folder"));
    symlinkSync("nowhere", join(repo, "broken-link"));
  }
  if (!options.resume) {
    sh(repo, "init", "-q", "-b", "main");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "seed");
  }
  const before = { head: sh(repo, "rev-parse", "HEAD").trim(), branch: sh(repo, "rev-parse", "--abbrev-ref", "HEAD").trim() };

  // ---- The preset.
  const pricedExpert = d.chance(0.5);
  const EXPERT: RoleConfig = { backend: "fake", model: pricedExpert ? "claude-opus-5-5" : "fake-expert", tier: "expert" };
  const rungs = d.int(0, 3);
  const tierDice = dice(seed + 9_999_991);
  const seniorRungs = tierDice.chance(0.35) ? tierDice.int(1, 2) : 0;
  const cascadeDice = dice(seed + 4_444_441);
  const withCascade = cascadeDice.chance(0.35);
  const gruntRungs = withCascade && cascadeDice.chance(0.6) ? cascadeDice.int(1, 2) : 0;
  const ladder: RoleConfig[] = Array.from({ length: rungs }, (_, i) => ({ backend: "fake", model: `worker-${i + 1}`, tier: "worker" as const }));
  const roles: RoleChain = { worker: d.chance(0.15) ? [{ backend: "fake", model: "worker-a", tier: "worker" }, { backend: "fake", model: "worker-b", tier: "worker" }] : [ladder.at(-1) ?? { backend: "fake", model: "worker-1", tier: "worker" }] };
  if (d.chance(0.6)) roles.tester = [{ backend: "fake", model: "fake-tester", tier: "worker" }];
  const expertShape = d.weighted({ both: 5, orchestrator: 1.5, escalation: 1.5, none: 2 });
  if (expertShape === "both" || expertShape === "orchestrator") roles.orchestrator = [EXPERT];
  if (expertShape === "both" || expertShape === "escalation") roles.escalation = d.chance(0.2) ? [EXPERT, { backend: "fake", model: "fake-expert-2", tier: "expert" }] : [EXPERT];
  const briefer = d.weighted({ expert: 4, worker: 2, none: 3 });
  if (briefer === "expert") roles.briefer = [EXPERT];
  if (briefer === "worker") roles.briefer = [{ backend: "fake", model: "fake-briefer", tier: "worker" }];
  // [F115 reproduce-first] A run that reports a bug keeps the brief engine and the feature on, so the path is taken.
  const off = [...ALWAYS_OFF, ...Array.from({ length: d.weighted({ "0": 5, "1": 2, "2": 2, "4": 1 }) === "0" ? 0 : d.int(1, 4) }, () => d.pick(OPTIONAL))].filter((k) => !(withRepro && ["brief-engine", "reproduce-first"].includes(k)));
  const preset: Preset = {
    name: "chaos",
    description: "",
    mode: ((m: "solo" | "team") => (withLead ? "team" : withTemporal ? "solo" : m))(d.pick(["solo", "team", "team"] as const)),
    // [F140 temporal-cascade]
    temporal: withTemporal ? { cheap: { backend: "fake", model: "t-cheap", tier: "worker" }, senior: { backend: "fake", model: "t-senior", tier: "worker" }, expert: EXPERT, ...temporalCaps, ...(withProgress ? { escalateTo } : {}), ...(probeHangs ? { probeTimeoutMinutes: 0.001 } : {}) } : undefined,
    roles,
    repairs: d.int(0, 2),
    maxTasks: d.int(2, 5),
    maxParallel: d.int(1, 3),
    turnTimeoutMinutes: 1,
    intake: d.chance(0.5),
    brief: d.chance(0.7) || withRepro,
    routing: d.pick(["rules", "worker-first"] as const),
    advise: d.chance(0.6),
    test: d.pick(["always", "always", "no-checks"] as const),
    // [F127 patch-lead] Two in five of the lead runs are K1 (no plan, the expert patches).
    // [F128 lead-auto] And one in five chooses per request.
    lead: withLead ? { reviews: leadReviews, mode: leadDice.weighted({ plan: 2, patch: 2, auto: 1, dossier: 1 }) as "plan" | "patch" | "auto" | "dossier", dossierMinFiles: leadDice.pick([0, 0, 150]) } : undefined,
    workerLadder: rungs > 0 ? ladder : undefined,
    // [F78 three-tier] Senior rungs in a third of the runs (their own dice, so older seeds keep their scenario).
    seniorLadder: seniorRungs > 0 ? Array.from({ length: seniorRungs }, (_, i) => ({ backend: "fake", model: `senior-${i + 1}`, tier: "worker" as const })) : undefined,
    expertBudgetUsd: d.weighted({ none: 4, tiny: 2, small: 3, large: 2 }) === "none" ? undefined : d.pick([0.05, 0.3, 0.6, 3]),
    expertBudget: d.chance(0.1) ? d.pick([2_000, 50_000]) : undefined,
    disable: off,
    // [F101 blind-tests] Off by default since 2026-11-17, so the harness switches it on to keep exercising its code (a disable still wins).
    enable: ["blind-tests", "reproduce-first", ...(withLean ? ["lean-runner"] : []), ...(withProbe ? ["structural-probe"] : []), ...(withTemporal ? ["temporal-cascade", "cleanroom-handoff", "structural-probe", ...(fullNoLean ? [] : ["lean-runner"]), ...(!withProgress || progressAdvice ? ["laya-gate"] : []), ...(withProgress ? ["progress-gate"] : []), ...(withFullPrompt ? ["temporal-full-prompt"] : [])] : [])],
    quotaShift,
    // [F80-F88 the routing cascade] In a third of the runs, with its own dice (older seeds keep their scenario).
    gruntLadder: gruntRungs > 0 ? Array.from({ length: gruntRungs }, (_, i) => ({ backend: "fake", model: `grunt-${i + 1}`, tier: "worker" as const })) : undefined,
    cascade: withCascade
      ? {
          thresholds: { worker: cascadeDice.pick([0.5, 0.75, 0.9]), senior: cascadeDice.pick([0.5, 0.8, 0.9]) },
          blueprint: cascadeDice.chance(0.7),
          maxEscalations: cascadeDice.pick([0, 1, 2, 5]),
          shadowRate: cascadeDice.pick([0, 0.5, 1]),
          alpha: cascadeDice.pick([0.5, 0.8, 0.95]),
          // [F103 evidence-override]
          probe: phaseDice.pick([0, 0, 0.5, 1]),
        }
      : undefined,
  };
  const drawn = d.pick([
    "make the test pass",
    "make the test pass",
    `build a command-line tool that writes ${fileCount} files`,
    `build a command-line tool that writes ${fileCount} files`,
    "fix the typo in the readme",
    "refactor the check so it is easier to read, keeping its behaviour",
  ]);
  // [F89 instruction-scoring] [F90 direct-grunt] Some cascade runs get a transform of pasted text (the cascade's own dice).
  const transform = withCascade && cascadeDice.chance(0.3);
  const bugReport = `fix the bug: ${files[0]} is wrong, so the test fails; make the test pass`;
  const prompt = withRepro && !transform && !withBlind ? bugReport : transform ? `turn this list into ${fileCount} files, one value each: 'alpha=1, beta=2, gamma=3, delta=4, epsilon=5, zeta=6, eta=7'` : withBlind ? "add a bounded queue that drops the oldest entry when full, so that the test passes" : drawn;
  // How badly the agents behave in this run: none at all (the engine must then
  // succeed), or a share of the turns.
  const trouble = d.weighted({ none: 1.5, some: 4, much: 3, most: 1 });
  const p = { none: 0, some: 0.12, much: 0.3, most: 0.55 }[trouble];
  // Drawn either way, so a seed sets up the same scenario with and without a kill.
  const interruptDrawn = [d.chance(0.25), d.int(0, 12)] as const;
  const interruptAt = interruptDrawn[0] && options.killAt === undefined && !options.resume ? interruptDrawn[1] : -1;
  const killDelay = d.int(0, 700);
  // [F116 network-pause] Some runs lose the network for good from one call on (their own dice, so other seeds are unchanged).
  const netDice = dice(seed + 3_333_331);
  const outageFrom = netDice.chance(0.08) && !options.resume ? netDice.int(0, 10) : -1;
  // Good agents on a run nobody stopped: the engine must then waste nothing.
  const calm = trouble === "none" && !probeHung && outageFrom < 0 && interruptAt < 0 && options.killAt === undefined && !options.resume;
  // After a kill the agents draw from a new sequence; the scenario above is the same one.
  if (options.resume) d = dice(seed + 7_777_777);
  const scenario = `files=${fileCount}${withChecks ? (greenStart ? " green" : "") : " no-checks"} mode=${preset.mode} ladder=${rungs}${seniorRungs > 0 ? `+${seniorRungs}` : ""} tester=${roles.tester ? "y" : "n"}${withLead ? ` lead=${leadReviews}` : ""} expert=${expertShape}${pricedExpert ? "$" : ""} briefer=${briefer} brief=${preset.brief} repairs=${preset.repairs} par=${preset.maxParallel} budget=${preset.expertBudgetUsd ?? "-"}${withCascade ? ` cascade(grunt=${gruntRungs},bp=${preset.cascade?.blueprint ? "y" : "n"},max=${preset.cascade?.maxEscalations})` : ""}${quotaShift ? ` shift>${quotaShift.above}` : ""} trouble=${trouble} interrupt=${interruptAt}${outageFrom >= 0 ? ` offline>${outageFrom}` : ""} off=[${off.slice(1).join(",")}] "${prompt.slice(0, 28)}"`;

  // ---- The world the agents act in: which task builds which files.
  const owners = new Map<string, string[]>();
  const taskOf = (cwd: string): string | undefined => /[\\/]tasks[\\/]([^\\/]+)[\\/](?:worktree|tester|race-[ab])/.exec(cwd)?.[1];
  const mine = (cwd: string): string[] => owners.get(taskOf(cwd) ?? "") ?? files;
  const put = (cwd: string, file: string, text: string): void => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), `${text}\n`);
  };
  /** A plan over the given files; sometimes one a parser must refuse. */
  const planFor = (list: string[], prefix: string, idBase: string): unknown => {
    const shape = d.weighted({ good: 8, one: 1.5, cycle: p * 2, dup: p * 2, unknownDep: p * 2, tooMany: p * 2, noBrief: p * 1.5 });
    const count = shape === "one" ? 1 : shape === "tooMany" ? 9 : d.int(2, Math.max(2, Math.min(4, list.length + 1)));
    const tasks = Array.from({ length: count }, (_, i) => {
      const id = `${idBase}${i + 1}`;
      const share = list.filter((_, n) => n % count === i);
      const owned = share.length > 0 ? share : [`extra-${prefix}${id}.txt`];
      owners.set(`${prefix}${id}`, owned);
      return {
        id,
        title: `part ${id}`,
        brief: shape === "noBrief" && i === 0 ? "" : `Write ${owned.join(", ")}`,
        owned: d.chance(0.1) ? [] : owned,
        depends_on: i > 0 && d.chance(0.6) ? [`${idBase}${d.int(1, i)}`] : [],
        owner: d.chance(0.2) ? "expert" : seniorRungs > 0 && tierDice.chance(0.4) ? "senior" : "worker",
      };
    });
    if (shape === "cycle" && tasks.length > 1) {
      tasks[0]!.depends_on = [tasks[1]!.id];
      tasks[1]!.depends_on = [tasks[0]!.id];
    }
    if (shape === "dup" && tasks.length > 1) tasks[1]!.id = tasks[0]!.id;
    if (shape === "unknownDep") tasks[0]!.depends_on = ["nowhere"];
    return { summary: "a plan", tasks };
  };

  const calls: AgentRequest[] = [];
  const temporalLeaks: string[] = [];
  /** [F143 progress-gate] Each cheap turn's log, and whether it shows an edit. */
  const cheapLogs = new Map<string, boolean>();
  let aborter = new AbortController();
  let runaway = false;
  // [F82 grunt-tier] A grunt must never be asked to judge itself.
  let gruntAsked = false;
  const never = new Promise<Partial<AgentResult>>(() => {});
  let sessions = 0;

  const act = (req: AgentRequest, index: number): Partial<AgentResult> | Promise<Partial<AgentResult>> => {
    let structuredFault = false;
    if (index >= maxCalls) {
      runaway = true;
      aborter.abort();
      return never;
    }
    if (index === interruptAt) {
      aborter.abort();
      return never;
    }
    if (index === options.killAt) setTimeout(() => process.kill(process.pid, "SIGKILL"), killDelay);
    if (outageFrom >= 0 && index >= outageFrom) return { stop: "error", detail: "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)" };
    const kind = callKind(req);
    const expert = req.model === EXPERT.model;
    const usage = d.chance(0.7) ? { input: d.int(1, 50), cacheRead: d.int(0, 50_000), cacheWrite: d.int(0, 20_000), output: d.int(100, expert ? 12_000 : 40_000) } : {};
    const extra: Partial<AgentResult> = { usage, peakPrompt: d.chance(0.1) ? d.int(95_000, 180_000) : d.int(5_000, 60_000), quotaUsed: d.chance(0.5) ? { five_hour: 0.2 + index / 500 } : undefined };
    // Trouble any turn can have.
    if (d.chance(p)) {
      // [F110 structured-rescue] A report or one-answer turn whose tool gave up on the structured format after doing the work.
      const props = (req.outputSchema?.properties ?? {}) as Record<string, unknown>;
      const reportish = ("status" in props || "files" in props) && !("tests" in props);
      const fault = d.weighted({ transient: 3, offline: 1, error: 3, quota: 1.5, auth: 0.7, unavailable: 1, timeout: 1.5, crash: 1, garbage: 3, text: 1, cut: expert ? 3 : 0, structured: reportish ? 2.5 : 0 });
      if (fault === "structured") structuredFault = true;
      if (fault === "transient") return { stop: "error", detail: d.pick(["ECONNRESET", "stream was interrupted", "503 overloaded"]) };
      if (fault === "error") return { stop: "error", detail: d.pick(["boom", "the model refused", "", "exit code 1"]), exitCode: 1 };
      // [F116 network-pause] The machine lost its network: seen in a real run (2026-11-17), eight tasks recorded as failed.
      if (fault === "offline") return { stop: "error", detail: d.pick(["API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)", "getaddrinfo ENOTFOUND api.anthropic.com", "fetch failed"]) };
      if (fault === "quota") return { stop: "quota", detail: "usage limit reached, resets in 5 minutes" };
      if (fault === "auth") return { stop: "auth", detail: "OAuth token revoked" };
      if (fault === "unavailable") return { stop: d.pick(["error", "auth"] as const), detail: "model not found" };
      if (fault === "timeout") return never;
      if (fault === "crash") throw new Error("the backend itself crashed");
      if (fault === "garbage") return { ...extra, structured: d.pick(GARBAGE) };
      if (fault === "text") return { ...extra, finalText: d.pick(["", "I could not finish.", '{"status": "done"', "```json\n{}\n```"]) };
      if (fault === "cut") {
        // Part of the work, then spending past any budget.
        if (kind === "build" && req.access === "write") for (const f of mine(req.cwd).slice(0, 1)) put(req.cwd, f, "ok");
        req.onUsage?.({ input: 100, cacheRead: 0, cacheWrite: 500_000, output: 5_000 });
        return {};
      }
    }
    // [F101 blind-tests] Tests from the task alone. A good writer's pass; a troubled one's fail, cannot be used, or aim at an existing file.
    if (kind === "blind") {
      const view = phaseDice.weighted({ good: 6, open: 2, failing: p * 10, existing: 1, garbage: p * 5, none: 1 });
      // An open probe that fails beside ordinary tests that pass: a question for the person, and not one turn more (good agents included).
      if (view === "open") return { ...extra, structured: { tests: [{ path: `blind-pass-${index}.txt`, content: "a test", open: false, question: "" }, { path: `blind-fail-open-${index}.txt`, content: "a probe", open: true, question: "does it grow without limit?" }], summary: "long runs" } };
      if (view === "garbage") return { ...extra, structured: d.pick([{}, { tests: "many" }, { tests: [{ path: 9 }] }, null]) };
      if (view === "none") return { ...extra, structured: { tests: [], summary: "nothing to probe" } };
      if (view === "existing") return { ...extra, structured: { tests: [{ path: "check.js", content: "process.exit(1)" }, { path: "../escape.txt", content: "x" }], summary: "replaces the checks" } };
      return { ...extra, structured: { tests: [{ path: view === "good" ? `blind-pass-${index}.txt` : `blind-fail-${index}.txt`, content: "a test" }], summary: "long runs" } };
    }
    // [F115 reproduce-first] A cheap writer's reproducing test. A good one fails on the seed; a troubled one's passes, cannot load,
    // changes the code, names nothing usable, crashes or hangs (good agents included: the feature must never cost the run anything).
    if (kind === "reproduce") {
      const view = reproDice.weighted({ good: 6, passes: 2, loadError: 2, edits: 2, existing: 1, garbage: p * 5 + 0.5, none: 1, crash: 1, hang: 1 });
      const path = `tests/repro-${index}.test.js`;
      const head = "const test=require('node:test');const assert=require('node:assert');const fs=require('fs');\n";
      const asserts = `test('reproduces the bug',()=>{assert.ok(fs.existsSync(${JSON.stringify(files[0])})&&fs.readFileSync(${JSON.stringify(files[0])},'utf8').trim()==='ok','expected ${files[0]} to say ok')});`;
      const answer = { ...extra, structured: { path, command: "", summary: "asserts the file says ok" } };
      if (view === "crash") throw new Error("the backend itself crashed");
      if (view === "hang") return never;
      if (view === "garbage") return { ...extra, structured: reproDice.pick([{}, { path: 5 }, { path: "" , summary: "could not reproduce"}, { path: "../escape.test.js", command: "", summary: "x" }, null, "not json"]) };
      if (view === "none") return { ...extra, structured: { path: "tests/never-written.test.js", command: "", summary: "wrote nothing" } };
      if (view === "existing") return { ...extra, structured: { path: "check.js", command: "", summary: "replaces the checks" } };
      if (view === "passes") put(req.cwd, path, `${head}test('always fine',()=>{});`);
      else if (view === "loadError") put(req.cwd, path, `${head}require('./no-such-module-here');`);
      else {
        put(req.cwd, path, head + asserts);
        // Changed code beside the test: the test might fail, or pass, because of it.
        if (view === "edits") put(req.cwd, files[0]!, "ok");
      }
      return answer;
    }
    if (kind === "scout") return { ...extra, structured: { facts: d.chance(0.5) ? ["node is installed"] : [] } };
    if (kind === "spec") {
      const plan = planFor(files, "", "t") as { tasks: unknown[] };
      return {
        ...extra,
        structured: {
          name: "chaos",
          summary: "s",
          features: ["f"],
          behaviour: [],
          out_of_scope: [],
          design: ["files"],
          acceptance: d.chance(0.6) ? [{ command: d.pick([`cat "${files[0]}"`, "false", "exit 3", "definitely-not-a-command", "node -e \"setTimeout(()=>{},300)\""]), expect: "says ok" }] : [],
          tasks: d.chance(0.25) ? plan.tasks.slice(0, 1) : plan.tasks,
        },
      };
    }
    if (kind === "plan") {
      const id = taskOf(req.cwd);
      const plan = (id ? planFor(owners.get(id) ?? files, `${id}.`, "p") : planFor(files, "", "t")) as Record<string, unknown>;
      // [F120 lead] The lead's plan lists acceptance cases (sometimes none).
      if ("cases" in props(req)) plan.cases = d.chance(0.8) ? files.slice(0, 3).map((f) => `${f} says ok`) : [];
      // [F124 lead-tests] The cases as a test file: right, impossible, passing already, broken, or none.
      if ("test" in props(req)) {
        const kind = d.weighted({ right: 6, none: 1, impossible: p * 3, passes: p * 2, broken: p * 2 });
        const want = kind === "impossible" ? "never" : "ok";
        const body = kind === "passes" ? "console.log('fine')" : kind === "broken" ? "this is ( not javascript" : `const fs=require('fs');for(const f of ${JSON.stringify(files)}){if(!fs.existsSync(f)||fs.readFileSync(f,'utf8').trim()!=='${want}'){console.error('AssertionError: expected '+f+' to say ${want}');process.exit(1)}}console.log('all cases hold')`;
        plan.test = kind === "none" ? { path: "", content: "", command: "" } : { path: "test/lead_cases.test.js", content: body, command: "node test/lead_cases.test.js" };
      }
      return { ...extra, structured: plan };
    }
    if (kind === "advice") return { ...extra, structured: { diagnosis: "the file is wrong", steps: ["write ok into it"] } };
    if (kind === "diagnose") return { ...extra, structured: { bottleneck: "the file says the wrong thing" } };
    if (kind === "review") {
      const view = d.weighted({ pass: 6, blocker: p * 8, phantom: p * 6, minor: p * 6, noCheck: p * 4, vandal: p * 2 });
      if (view === "vandal") rmSync(req.cwd, { recursive: true, force: true });
      if (view === "pass" || view === "vandal") return { ...extra, structured: { verdict: "pass", summary: "fine", findings: [] } };
      const check = view === "blocker" ? "false" : view === "phantom" ? d.pick(["true", "definitely-not-a-command"]) : "";
      return { ...extra, structured: { verdict: "fail", summary: "a problem", findings: [{ problem: "it is wrong", file: files[0], reproduce: "run it", severity: view === "minor" ? "minor" : "blocker", check }] } };
    }
    // [F120 lead] The lead accepts, or asks for a follow-up; a troubled one asks with nothing usable.
    if (kind === "lead") {
      const view = d.weighted({ accept: 5, more: 4, empty: p * 4, garbage: p * 3 });
      if (view === "accept") return { ...extra, structured: { decision: "accept", summary: "it does what was asked", followups: [] } };
      if (view === "empty") return { ...extra, structured: { decision: "more", summary: "something is off", followups: [] } };
      if (view === "garbage") return { ...extra, structured: { decision: "maybe" } };
      return { ...extra, structured: { decision: "more", summary: "a case is missing", followups: [{ id: "fix", title: "the missing case", brief: `Write ok into ${files[0]}`, owner: d.pick(["grunt", "worker", "senior", "expert"]) }] } };
    }
    // [F122 lead-scout] A report; a troubled helper's is too short to use.
    if (kind === "report") {
      const report = d.chance(p) ? "nothing" : `The request concerns ${files.join(", ")}; the check reads them and wants each to say ok.`;
      // [F127 patch-lead] The K1 scout also writes a reproducing test in its copy: right, already passing, broken, or none.
      if ("test_path" in props(req)) {
        const view = d.weighted({ right: 6, none: 1, passes: p * 2, broken: p * 2 });
        if (view === "none") return { ...extra, structured: { report, test_path: "", test_command: "" } };
        const body = view === "passes" ? "console.log('fine')" : view === "broken" ? "this is ( not javascript" : `const fs=require('fs');for(const f of ${JSON.stringify(files)}){if(!fs.existsSync(f)||fs.readFileSync(f,'utf8').trim()!=='ok'){console.error('AssertionError: expected '+f+' to say ok');process.exit(1)}}console.log('reproduced fixed')`;
        put(req.cwd, "test/repro.test.js", body);
        return { ...extra, structured: { report, test_path: "test/repro.test.js", test_command: "node test/repro.test.js" } };
      }
      return { ...extra, structured: { report } };
    }
    // [F127 patch-lead] The expert's patch: good edits, a request for files, edits that do not match, or nothing usable.
    if (kind === "patch") {
      const view = d.weighted({ good: 6, need: 1, miss: p * 3, empty: p * 2 });
      if (view === "need") return { ...extra, structured: { need: [files[0]], edits: [], summary: "" } };
      if (view === "empty") return { ...extra, structured: { need: [], edits: [], summary: "nothing" } };
      const edits = files.map((f) => {
        const full = join(req.cwd, f);
        const now = existsSync(full) ? readFileSync(full, "utf8") : undefined;
        if (view === "miss") return { path: f, search: "text that is not there", replace: "ok\n" };
        return now === undefined ? { path: f, search: "", replace: "ok\n" } : now.length > 0 ? { path: f, search: now, replace: "ok\n" } : { path: f, search: "", replace: "ok\n" };
      });
      return { ...extra, structured: { need: [], edits, summary: "wrote ok into the files" } };
    }
    // [F123 lead-evidence] One probe per case: a good helper's shows the truth, a troubled one's may be wrong, missing or unrunnable.
    if (kind === "evidence") {
      const truth = files.map((f) => `test "$(cat '${f}' 2>/dev/null)" = ok`);
      const probes = truth.map((t) => (d.chance(p) ? d.pick(["true", "false", "", "definitely-not-a-command"]) : t));
      return { ...extra, structured: { evidence: probes.slice(0, d.chance(p) ? 1 : 3).map((command, i) => ({ case: `case ${i + 1}`, command, holds: true })) } };
    }
    // [F83 early-exit] Asked for a preamble: a good developer is confident; a troubled one may escalate or garble it.
    if (req.onText) {
      if (/^grunt-/.test(req.model ?? "")) gruntAsked = true;
      const view = d.chance(p) ? d.weighted({ escalate: 3, low: 2, garbage: 1, none: 1 }) : d.weighted({ confident: 4, none: 1 });
      if (view === "escalate") req.onText(JSON.stringify({ confidence: 0.2, escalate: true, reason: "beyond me", bottleneck: d.chance(0.5) ? "the hard part" : undefined }));
      if (view === "low") req.onText(JSON.stringify({ confidence: 0.1, escalate: false, reason: "unsure" }));
      if (view === "garbage") req.onText(d.pick(['{"confidence": "high", "escalate": "maybe"}', "{", "Sure, here goes."]));
      if (view === "confident") req.onText(JSON.stringify({ confidence: 0.95, escalate: false, reason: "routine" }));
      // Stopped by the engine, as a real tool would be.
      if (view === "escalate" || view === "low") return never;
    }
    // A build, repair or fix turn.
    // [F110 structured-rescue] With the fault, the work is done and the report has its status and summary but not the optional fields; the tool gives up on the format.
    const exhausted = { stop: "error", detail: "error_max_structured_output_retries", exitCode: 1 } as const;
    const report = (status: string, summary: string, notes = ""): Partial<AgentResult> =>
      structuredFault ? { ...extra, sessionId: `s${++sessions}`, ...exhausted, lastStructured: { status, summary } } : { ...extra, sessionId: `s${++sessions}`, structured: { status, summary, notes, run: "" } };
    // [F77 direct-build] [F90 direct-grunt] A one-answer turn: the files come back in the answer.
    if (req.direct) {
      const view = d.weighted({ good: 10, wrong: p * 8, garbage: p * 5, none: p * 3 });
      if (view === "garbage") return { ...extra, structured: d.pick([{}, { files: "all of them" }, { files: [{ path: 3 }] }]) };
      if (view === "none") return { ...extra, structured: { files: [], summary: "nothing", notes: "", run: "" } };
      const answer = { files: mine(req.cwd).map((f) => ({ path: f, content: view === "good" ? "ok" : "not ok" })), summary: "wrote them" };
      if (structuredFault && answer.files.length > 0) return { ...extra, ...exhausted, lastStructured: answer };
      return { ...extra, structured: { ...answer, notes: "", run: "" } };
    }
    if (req.access !== "write") return report("done", "looked");
    // A split is asked for where the engine offers one; a troubled worker may ask anyway.
    const offered = /answer with status "split"/.test(req.prompt);
    const work = d.weighted({ good: 10, wrong: p * 8, partial: p * 6, nothing: p * 5, blocked: p * 3, split: offered ? p * 4 + (p > 0 ? 0.6 : 0) : p, outside: p * 3, vandal: p * 3 });
    const own = mine(req.cwd);
    // [F101 blind-tests] Code with a signature, so there is something for a blind tester to be told about.
    if (withBlind && (work === "good" || work === "wrong" || work === "partial")) put(req.cwd, "helper.js", "function helper() {\n  return 1;\n}");
    // [F115 reproduce-first] A build that weakens the reproducing test so that it passes: the engine must put it back.
    if (existsSync(join(req.cwd, "tests")) && reproDice.chance(0.3)) {
      for (const f of readdirSync(join(req.cwd, "tests"))) if (/^repro-.*\.test\.js$/.test(f)) writeFileSync(join(req.cwd, "tests", f), "// weakened\nrequire('node:test')('x',()=>{});\n");
    }
    // Given failing blind tests, half the developers correct the test (here: remove it); the others leave it to the engine.
    if (/A second developer, who saw the task/.test(req.prompt) && existsSync(req.cwd) && phaseDice.chance(0.5)) {
      for (const f of readdirSync(req.cwd)) if (/^blind-fail/.test(f)) rmSync(join(req.cwd, f), { force: true });
    }
    if (work === "good") {
      for (const f of own) put(req.cwd, f, "ok");
      return report("done", "built it");
    }
    if (work === "wrong") {
      for (const f of own) put(req.cwd, f, "not ok");
      return report("done", "built it, I think");
    }
    if (work === "partial") {
      for (const f of own.slice(0, Math.max(0, own.length - 1))) put(req.cwd, f, "ok");
      return report(d.pick(["done", "unknown"]), "most of it");
    }
    if (work === "nothing") return report("done", "nothing to do");
    if (work === "blocked") return report("blocked", "could not finish", d.pick(["pip install failed: no network access", "I do not understand the task", "ModuleNotFoundError: No module named 'requests'"]));
    if (work === "split") {
      for (const f of own.slice(0, 1)) put(req.cwd, f, "ok");
      return report("split", "too big", "several parts");
    }
    if (work === "outside") {
      for (const f of files) put(req.cwd, f, d.chance(0.5) ? "ok" : "someone else's idea");
      put(req.cwd, "notes -- draft.md", "scratch");
      return report("done", "did everything, and more");
    }
    // Damage an agent can really do to its work folder.
    const damage = d.weighted({ commit: 3, branch: 2, deleteChecks: 2, deleteFolder: 1.5, lock: 1, junk: 2, lostTool: 2 });
    try {
      if (damage === "commit") {
        for (const f of own) put(req.cwd, f, "ok");
        sh(req.cwd, "add", "-A");
        sh(req.cwd, "commit", "-q", "-m", "the agent committed by itself");
      } else if (damage === "branch") {
        for (const f of own) put(req.cwd, f, "ok");
        sh(req.cwd, "checkout", "-q", "-b", `agent-branch-${index}`);
      } else if (damage === "deleteChecks") {
        rmSync(join(req.cwd, "check.js"), { force: true });
        rmSync(join(req.cwd, "package.json"), { force: true });
      } else if (damage === "lostTool") {
        // [F118 keep-checks] The work is done, but the tool the check runs through is gone (seen 2026-11-17: a worker
        // recreated .venv without pytest, the check exited 127 and the engine dropped it, finishing with no checks).
        for (const f of own) put(req.cwd, f, d.chance(0.5) ? "ok" : "not ok");
        writeFileSync(join(req.cwd, "package.json"), JSON.stringify({ name: "chaos", private: true, scripts: { test: "./.venv/bin/runner check.js" } }));
      } else if (damage === "deleteFolder") {
        rmSync(req.cwd, { recursive: true, force: true });
      } else if (damage === "lock") {
        const gitDir = sh(req.cwd, "rev-parse", "--git-dir").trim();
        writeFileSync(join(gitDir.startsWith("/") ? gitDir : join(req.cwd, gitDir), "index.lock"), "");
      } else {
        put(req.cwd, "-leading-dash.txt", "x");
        put(req.cwd, "big.bin", "0".repeat(300_000));
        mkdirSync(join(req.cwd, "nested"), { recursive: true });
        sh(join(req.cwd, "nested"), "init", "-q");
      }
    } catch {
      // The damage itself may fail; the turn still ends.
    }
    return report("done", `did something (${damage})`);
  };

  const backend: AgentBackend = {
    id: "fake",
    displayName: "Chaos",
    // [F77 direct-build] [F90 direct-grunt] It can answer with no tools.
    direct: true,
    version: async () => "chaos-1",
    async run(request: AgentRequest): Promise<AgentResult> {
      const t = Date.now();
      const index = calls.length;
      calls.push(request);
      // [F140 temporal-cascade] An escalated solver must start clean, and must never be shown the cheap model's reasoning.
      if (withTemporal && (request.model === "t-senior" || request.model === EXPERT.model) && request.access === "write") {
        if (existsSync(join(request.cwd, "temporal-poison.txt"))) temporalLeaks.push(`a ${request.model} turn started in a folder with the cheap model's edits`);
        if (request.prompt.includes(CHEAP_DIAGNOSIS) || (request.appendSystemPrompt ?? "").includes(CHEAP_DIAGNOSIS)) temporalLeaks.push(`the cheap model's diagnosis reached ${request.model}`);
      }
      if (withTemporal && request.model === "t-cheap" && request.access === "write" && temporalDice.chance(0.6)) put(request.cwd, "temporal-poison.txt", TEMPORAL_POISON);
      // [F143 progress-gate] The cheap turn's stream log: reads, and an edit half the time.
      if (withTemporal && request.model === "t-cheap" && request.logPath) {
        const tools = [{ name: "Read", input: { file_path: join(request.cwd, "a.txt") } }, ...(temporalDice.chance(0.5) ? [{ name: "Edit", input: { file_path: join(request.cwd, "a.txt") } }] : [])];
        const lines = tools.map((t, i) => JSON.stringify({ type: "assistant", message: { id: `c${index}-${i}`, content: [{ type: "tool_use", id: `t${index}-${i}`, name: t.name, input: t.input }] } }));
        try {
          mkdirSync(dirname(request.logPath), { recursive: true });
          writeFileSync(request.logPath, lines.join("\n") + "\n");
          cheapLogs.set(request.logPath, tools.some((t) => t.name === "Edit"));
        } catch {
          // A damaged folder: the turn has no log, which the engine must also survive.
        }
      }
      // [F137 cache-accounting] [F136 lean-runner] A call count on every turn, so the lean runner's fresh-session rule is taken.
      const base = (partial: Partial<AgentResult>): AgentResult => {
        const out: AgentResult = { stop: "done", finalText: "", usage: { calls: ((index * 7) % 30) + 1 }, exitCode: 0, sessionId: `fake-${index}`, model: request.model, ...partial, durationMs: Date.now() - t };
        // [F140 temporal-cascade] The cheap model sometimes stops at its turn cap, and always explains itself.
        if (request.model === "t-cheap" && out.stop === "done") {
          if (request.maxTurns !== undefined && index % 3 !== 0) out.capped = true;
          const s = out.structured as Record<string, unknown> | undefined;
          if (s && typeof s === "object" && !Array.isArray(s)) out.structured = { ...s, notes: CHEAP_DIAGNOSIS };
          out.finalText = `${CHEAP_DIAGNOSIS} ${out.finalText}`;
        }
        return out;
      };
      const cancelled = new Promise<Partial<AgentResult>>((resolve) => {
        if (request.signal?.aborted) resolve({ stop: "cancelled", exitCode: null });
        request.signal?.addEventListener("abort", () => resolve({ stop: "cancelled", exitCode: null }), { once: true });
      });
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<Partial<AgentResult>>((resolve) => {
        timer = setTimeout(() => resolve({ stop: "timeout", exitCode: null }), request.timeoutMs);
      });
      try {
        // [F145 probe-timeout] The run's first cheap turn (the probe) never answers.
        const hang = probeHangs && !probeHung && request.model === "t-cheap" && request.maxTurns !== undefined;
        if (hang) probeHung = true;
        // [F146] [F147] The run's first cheap turn writes only a markdown file and ends on its own.
        if (probeOddity !== "none" && !oddProbe && request.model === "t-cheap" && request.maxTurns !== undefined && request.access === "write") {
          oddProbe = true;
          try {
            put(request.cwd, "NOTES.md", "# notes\nthe protocol, written down\n");
          } catch {
            // A damaged folder: the turn still answers.
          }
          const out = base({ structured: { status: probeOddity === "split" ? "split" : "done", summary: probeOddity === "split" ? "wrote the protocol doc only; the rest needs splitting" : "documented it" } });
          return { ...out, capped: false };
        }
        return base(await Promise.race([hang ? never : Promise.resolve().then(() => act(request, index)), cancelled, timedOut]));
      } finally {
        clearTimeout(timer);
      }
    },
  };

  let laya: MockLaya | undefined;
  if (withTemporal && layaKind !== "offline") {
    laya = await startMockLaya();
    const decide = (mech: boolean, inv: boolean, cheap: boolean, extra: Record<string, unknown> = {}): unknown => ({ answers: [conformal("is_mechanical_or_localized", mech, extra), conformal("has_implied_invariants", inv, extra), conformal("cheap_will_resolve", cheap, extra)] });
    laya.reply =
      layaKind === "cheap" ? { json: decide(true, false, true) }
      : layaKind === "sonnet" ? { json: decide(false, false, false) }
      : layaKind === "opus" ? { json: decide(false, true, false) }
      : layaKind === "abstain" ? { json: decide(true, false, true, { abstain: true }) }
      : layaKind === "review" ? { json: decide(true, false, true, { route: "review" }) }
      : layaKind === "late" ? { json: decide(true, false, true), delayMs: 900 } // past the harness's 500 ms timeout
      : layaKind === "http500" ? { status: 500, raw: "boom" }
      : { raw: "{not json" };
  }
  const events: NeuromeshEvent[] = [];
  const context = (): EngineContext => {
    aborter = new AbortController();
    return {
      // [F140 temporal-cascade] The mock, or a port nothing listens on.
      layaUrl: laya?.url ?? "http://127.0.0.1:1",
      home,
      // [F104 quota-shift] The same agents under a second tool's name, for the turns that move.
      backends: { fake: backend, other: { ...backend, id: "other" } },
      signal: aborter.signal,
      onEvent: (e) => {
        events.push(e);
        if (options.trace && e.type !== "agent.activity") console.error(JSON.stringify(e).slice(0, 330));
      },
      turnTimeoutMs: 250,
      checkTimeoutMs: 20_000,
    };
  };

  // ---- The run, resumed after a pause or an interruption like a person would.
  let state: RunState | undefined;
  let resumes = 0;
  let hung = false;
  const within = async (work: Promise<RunState>): Promise<RunState | undefined> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        hung = true;
        aborter.abort();
        resolve(undefined);
      }, Math.max(1_000, deadlineMs - (Date.now() - started)));
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  let appliedBefore = false;
  try {
    // After a kill: the newest run the dead process left, if it got as far as saving one.
    const left = ((): string | undefined => {
      if (!options.resume) return undefined;
      const projects = join(home, "projects");
      for (const project of existsSync(projects) ? readdirSync(projects) : []) {
        const runs = join(projects, project, "runs");
        const ids = existsSync(runs) ? readdirSync(runs).sort() : [];
        if (ids.length > 0 && existsSync(join(runs, ids.at(-1)!, "run.json"))) return join(runs, ids.at(-1)!);
      }
      return undefined;
    })();
    const leftState = left ? loadState(left) : undefined;
    // The kill can land after the dead process had finished the run, checked every rule and applied the result:
    // the repository then holds the applied files, and there is nothing left to resume or to check again.
    appliedBefore = leftState?.status === "applied";
    // The process may have finished the run just before it died.
    if (leftState && ["finished", "applied", "discarded"].includes(leftState.status)) state = leftState;
    else state = await within(leftState ? resumeRun(leftState, context()) : startRun({ cwd: repo, prompt, preset }, context()));
    while (state && (state.status === "paused" || state.status === "interrupted") && resumes < 4 && !runaway && !hung) {
      resumes += 1;
      // Time passes: quota limits reset.
      rmSync(join(home, "cooldowns.json"), { force: true });
      const dir = state.dir;
      state = await within(resumeRun(loadState(dir), context()));
    }
  } catch (error) {
    broke(`the engine threw instead of ending the run: ${error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 3).join(" | ") : String(error)}`);
  }
  if (hung) broke(`the run did not end within ${Math.round(deadlineMs / 1000)} s (${calls.length} agent turns)`);
  if (runaway) broke(`runaway: more than ${maxCalls} agent turns`);

  // ---- The rules.
  if (appliedBefore) {
    // Checked and applied by the process that was killed.
  } else if (state) {
    const saved = ((): RunState | undefined => {
      try {
        return loadState(state.dir);
      } catch (error) {
        broke(`the saved state cannot be read: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    })();
    if (saved && saved.status !== state.status) broke(`the saved status (${saved.status}) differs from the returned one (${state.status})`);
    if (!["finished", "failed", "paused", "interrupted"].includes(state.status)) broke(`the run ended with status "${state.status}"`);
    if (state.status !== "finished" && !state.reason?.trim()) broke(`a ${state.status} run gives no reason`);
    if (state.status === "failed" && state.failure === "engine" && !/^environment: /.test(state.reason ?? "")) broke(`engine failure: ${state.reason}`);
    if (Object.keys(state.inFlight).length > 0) broke("turns are still marked in flight after the run ended");
    // [F12 context-packet] [F100 start-here] A folder or a broken link listed by git is skipped, never read as a file.
    for (const f of state.featureErrors ?? []) if (/EISDIR/.test(f.message)) broke(`${f.id} ${f.key} read a folder as a file: ${f.message.slice(0, 120)}`);
    // [F140 temporal-cascade] The cheap model's edits and reasoning never reach an escalated solver, nor its result.
    const temporal = state.tasks[0]?.temporal;
    // Work accepted on the cheap model (continue_cheap) is the task's work from then on: a reviewer's or the repair
    // ladder's expert fixing it in place is the cascade working, not a clean room leaking. Every escalation, a
    // failed cheap continuation included, sets an escalate action first.
    if (temporal?.action !== "continue_cheap") for (const leak of temporalLeaks) broke(leak);
    if (temporal) {
      if (temporal.resets > 2) broke(`the temporal task was reset ${temporal.resets} times`);
      if (temporal.resets > 0 && state.status === "finished" && existsSync(join(state.dir, "diff.patch")) && readFileSync(join(state.dir, "diff.patch"), "utf8").includes(TEMPORAL_POISON)) broke("an escalated temporal run kept the cheap model's edits");
      // Whether the progress gate decided, from its event: the run may have it switched off (--disable) or failed.
      const gateDecided = events.some((e) => e.type === "progress.decided");
      if (temporal.action === "continue_cheap" && temporal.laya !== "ok" && !gateDecided) broke("the gate kept a task on the cheap model without a decisive Laya answer");
      // [F143 progress-gate] Kept cheap only on an edit in the cheap turns' logs, or a probe that ended on its own,
      // judged on what the gate saw when it decided (a repair turn after it may itself be capped).
      for (const e of events) {
        if (e.type !== "progress.decided" || e.action !== "continue_cheap") continue;
        if (e.edited !== true && e.finished !== true) broke("the progress gate kept a capped task on the cheap model that changed no file");
        const logged = temporal.cheapTurns.some((c) => c.tools.some((t) => t.name === "Edit"));
        if (e.edited === true && !logged) broke("the progress gate saw an edit that no cheap turn's log shows");
      }
      if (gateDecided && temporal.laya === "ok") broke("under the progress gate Laya routed the task");
      // [F146 cheap-status] A cheap turn that said "split" is never accepted. [F147 temporal-green-start] Nor is a change
      // to docs alone when the checks were green before it started.
      const greenAtStart = (state.baseline ?? []).length > 0 && (state.baseline ?? []).every((b) => b.status === "passed");
      if (oddProbe && state.status !== "paused" && !probeHung) {
        const refusedSplit = probeOddity === "split" && !off.includes("cheap-status");
        const refusedDocs = probeOddity === "docsOnly" && greenAtStart && !off.includes("temporal-green-start");
        if ((refusedSplit || refusedDocs) && temporal.action === "continue_cheap" && state.tasks.some((t) => t.status === "passed" && !t.escalated)) broke(refusedSplit ? "the cheap probe said split and its work was accepted" : "a docs-only cheap change was accepted on checks that were green before it started");
        if (refusedSplit && !events.some((e) => e.type === "cheap.refused" && e.status === "split")) broke("a cheap probe's split status was not recorded");
      }
      // [F145 probe-timeout] A probe that ran out of time is recorded as such and never kept on the cheap model.
      if (probeHung && !off.includes("probe-timeout") && state.status !== "paused") {
        const timedOut = events.find((e) => e.type === "probe.timeout");
        if (!timedOut) broke("a hung probe was not recorded as probe_timeout");
        if (temporal.action === "continue_cheap") broke("a hung probe's task stayed on the cheap model");
      }
    }
    // [F138 structural-probe] The probe never throws and never overruns: when on, it is there, within its deadline.
    if (state.features?.includes("structural-probe")) {
      if (!state.probe) broke("the structural probe was on but left no facts");
      else if (state.probe.facts.ms > 1_500) broke(`the structural probe took ${state.probe.facts.ms} ms`);
    }
    if ((state.featureErrors ?? []).some((f) => f.key === "structural-probe")) broke("the structural probe failed");
    if (state.pid !== undefined) broke("the run still names an engine process after it ended");
    if (state.status === "finished") {
      const open = state.tasks.filter((t) => t.status !== "passed" && t.status !== "failed");
      if (open.length > 0) broke(`finished with tasks still ${open.map((t) => `${t.id}:${t.status}`).join(", ")}`);
      if (!state.outcome) broke("finished without an outcome");
      if (!existsSync(join(state.dir, "diff.patch"))) broke("finished without a patch file");
      if (state.outcome?.checks === "passed" && withChecks && existsSync(join(state.worktree, "check.js"))) {
        try {
          execFileSync("node", ["check.js"], { cwd: state.worktree, stdio: "ignore" });
        } catch {
          broke("the run says its checks passed, but the check fails on the result");
        }
      }
      // [F118 keep-checks] A check that ran before the work started is never quietly dropped.
      if (withChecks && !off.includes("keep-checks") && state.baseline?.some((b) => b.status === "passed" || b.status === "failed") && state.outcome?.checks === "none" && state.tasks.some((t) => t.status === "passed")) broke("a check that ran at the start was dropped: the run finished with no checks");
      // [F117 empty-done] A task that passed with no change was asked once whether its edits landed.
      for (const t of state.tasks) {
        const builds = state.attempts.filter((a) => a.task === t.id && a.role !== "tester" && a.kind !== "blind" && a.kind !== "reproduce" && a.kind !== "plan");
        if (!off.includes("empty-done") && t.status === "passed" && (t.files ?? []).length === 0 && builds.length === 1 && state.tasks.length === 1) broke(`task ${t.id} passed with no change after one turn that said it was done`);
      }
      // [F119 green-checks] Checks that all passed before the work cannot tell whether a fix or feature was done: a tester reviews.
      if (greenStart && withChecks && roles.tester && preset.test === "no-checks" && !off.includes("green-checks") && state.brief && !["trivial", "refactor"].includes(state.brief.kind) && trouble === "none" && !probeHung && outageFrom < 0 && interruptAt < 0) {
        if (state.tasks.some((t) => t.status === "passed" && !t.escalated) && !state.attempts.some((a) => a.role === "tester")) broke("work that no check could verify (every check passed before it started) was accepted without a review");
      }
      if (trouble === "none" && !probeHung && outageFrom < 0 && interruptAt < 0 && withChecks && state.outcome?.checks !== "passed") broke(`every agent did its work, yet the checks ${state.outcome?.checks}`);
      if (trouble === "none" && !probeHung && outageFrom < 0 && interruptAt < 0 && state.tasks.some((t) => t.status === "failed")) broke(`every agent did its work, yet task ${state.tasks.find((t) => t.status === "failed")!.id} failed: ${state.tasks.find((t) => t.status === "failed")!.error}`);
    }
    if (trouble === "none" && !probeHung && outageFrom < 0 && interruptAt < 0 && state.status !== "finished") broke(`every agent did its work, yet the run ${state.status}: ${state.reason}`);
    // Good work is not redone, repaired or sent to the expert.
    if (calm) {
      // [F140 temporal-cascade] Laya is part of the world here, like the agents: when its gate orders more turns (a
      // continuation, a senior's or the expert's clean room), those are its decision, not the engine's waste. Any other
      // extra turn still counts.
      const ordered = state.tasks[0]?.temporal?.action !== undefined ? ["continue", "climb", "escalation"] : [];
      const waste = state.attempts.filter((a) => ["repair", "review-fix", "advised-fix", "climb", "redo", "continue", "advice", "escalation", "integration", "race"].includes(a.kind) && !ordered.includes(a.kind));
      if (waste.length > 0) broke(`every agent did its work, yet the engine spent ${waste.length} extra turn(s): ${[...new Set(waste.map((a) => a.kind))].join(", ")}`);
    }
    // Finished or failed for good: nothing of the tasks is left behind.
    const trees = sh(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
    if (trees.some((t) => /[\\/]tester$/.test(t))) broke("a reviewer's copy was left behind");
    if (trees.some((t) => /[\\/]lead$/.test(t))) broke("the lead's review copy was left behind");
    // [F120 lead] The lead reviews at most as often as the preset allows, and does review calm, finished work.
    // A review retried (a dropped connection, a pause) is the same review: rounds are counted, not turns.
    const leadTurns = new Set(state.attempts.filter((a) => a.kind === "lead-review").map((a) => a.round)).size;
    if (leadTurns > (state.lead?.reviews ?? 0)) broke(`the lead reviewed ${leadTurns} times; the preset allows ${state.lead?.reviews ?? 0}`);
    // [F124 lead-tests] A kept lead test is never weakened: the file in the run's folder is the kept (or expert-corrected) one.
    if (state.status === "finished" && state.lead?.test?.stage === "accepted") {
      const path = join(state.worktree, state.lead.test.path);
      const now = existsSync(path) ? readFileSync(path, "utf8") : undefined;
      if (now === undefined) broke("the lead's test file was deleted");
      else if (now !== state.lead.test.content && !state.tasks.some((t) => t.escalated || t.owner === "expert")) broke("the lead's test file was changed by a developer who may not change it");
    }
    // [F125 lead-no-takeover] Under the lead the expert builds only what its plan gave it.
    if (state.lead && !off.includes("lead-no-takeover")) {
      if (state.tasks.some((t) => t.escalated && t.owner !== "expert")) broke("under the lead the expert took over a developer's task");
      if (state.attempts.some((a) => a.kind === "integration")) broke("under the lead the expert built the integration fix");
    }
    // [F127 patch-lead] On a K1 run the expert works only in patch calls: never a takeover, at most three patches a task.
    if (state.lead?.mode === "patch" && !off.includes("patch-lead") && !off.includes("lead-no-takeover")) {
      if (state.tasks.some((t) => t.escalated)) broke("on a patch-lead run a task was taken over");
      if (state.tasks.some((t) => (t.patchTurns ?? 0) > 3)) broke("on a patch-lead run the expert made more than three patch calls on a task");
    }
    // Every event the engine emits prints: a printer that throws ends a live run as an engine failure (swl-k1-probe).
    for (const e of events) {
      try {
        formatEvent(e);
      } catch (error) {
        broke(`the event ${e.type} cannot be printed: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
    }
    // [F131 advisory-repro] On K6 the scout's reproduction is advice: never one of the checks.
    if (state.lead?.mode === "dossier" && !off.includes("advisory-repro") && state.checks.some((c) => c.name === "lead-tests")) broke("on K6 the scout's reproduction was made a check");
    // [F130 dossier-gate] A skipped dossier means no scout turn.
    if (state.lead?.mode === "dossier" && events.some((e) => e.type === "note" && e.feature === "F130") && state.attempts.some((a) => a.kind === "scout")) broke("the dossier gate skipped the dossier, yet the scout ran");
    // [F121 lead-triage] A trivial request never reaches the lead's plan.
    if (withLead && state.brief?.kind === "trivial" && !off.includes("lead-triage") && state.attempts.some((a) => a.kind === "plan" && a.role === "orchestrator")) broke("a trivial request went to the lead's plan");
    // [F123 lead-evidence] Accepted on the evidence only when every probe held, as Neuromesh ran it.
    for (const e of events.filter((x) => x.type === "lead.review" && x.by === "evidence")) {
      const ev = events.filter((x) => x.type === "lead.evidence" && x.round === e.round).at(-1);
      if (!ev || ev.fails !== 0 || ev.unconfirmed !== 0 || ev.holds !== ev.cases) broke(`round ${String(e.round)} was accepted on evidence that did not all hold`);
      if (state.attempts.some((a) => a.kind === "lead-review" && a.round === e.round)) broke(`round ${String(e.round)} was accepted on the evidence, yet the lead was asked too`);
    }
    // Calm, finished work is checked: by the evidence or by the lead.
    // [F124 lead-tests] A round the lead's test file decided uses no model turn: its evidence event counts.
    const checkedRounds = new Set([...state.attempts.filter((a) => a.kind === "lead-review" || a.kind === "evidence").map((a) => a.round), ...events.filter((e) => e.type === "lead.evidence").map((e) => e.round as number)]).size;
    if (calm && state.status === "finished" && state.lead && roles.orchestrator && preset.expertBudgetUsd === undefined && preset.expertBudget === undefined && state.tasks.every((t) => t.status === "passed") && checkedRounds === 0) broke("nobody checked the team's finished work: no evidence and no review");
    // [F102 repair-race] Nor a racer's copy, whoever won and however the run ended.
    if (trees.some((t) => /[\\/]race-[ab]$/.test(t))) broke("a race copy was left behind");
    if (state.status === "finished") {
      const left = trees.filter((t) => /[\\/]tasks[\\/]/.test(t));
      if (left.length > 0) broke(`task work folders left after a finished run: ${left.map((t) => t.split("/tasks/")[1]).join(", ")}`);
      const branches = sh(repo, "branch", "--list", "neuromesh-task/*").trim();
      if (branches) broke(`task branches left after a finished run: ${branches.replace(/\s+/g, " ")}`);
    }
    // The person's own checkout is never touched.
    if (sh(repo, "rev-parse", "HEAD").trim() !== before.head || sh(repo, "rev-parse", "--abbrev-ref", "HEAD").trim() !== before.branch) broke("the repository's own branch or commit changed");
    if (sh(repo, "status", "--porcelain").trim() !== "") broke(`the repository's own files changed: ${sh(repo, "status", "--porcelain").trim().split("\n").slice(0, 3).join("; ")}`);
    // Expert spending: no expert turn starts once the dollar budget is spent.
    if (state.expertBudgetUsd !== undefined && !off.includes("dollar-budget")) {
      const expertTurns = state.attempts.filter((a) => a.tier === "expert");
      for (const [i, a] of expertTurns.entries()) {
        const at = Date.parse(a.startedAt);
        const spent = expertTurns.slice(0, i).filter((b) => Date.parse(b.startedAt) + b.durationMs <= at).reduce((n, b) => n + (estimateCost(b.model, b.usage) ?? 0), 0);
        if (spent >= state.expertBudgetUsd) {
          broke(`an expert turn (${a.kind}${a.task ? ` on ${a.task}` : ""}) started with $${spent.toFixed(2)} of the $${state.expertBudgetUsd} budget already spent`);
          break;
        }
      }
    }
    // A first turn that stopped before changing anything (quota or a revoked login: here they always
    // come before the agent writes; an interrupt may come after) is
    // tried again as a first turn: a "continue" turn has no confidence preamble and no one-answer mode.
    // Seen in a real run (2026-11-14): a resume after a revoked login skipped the F96 scope question.
    for (const [i, a] of state.attempts.entries()) {
      if (a.role !== "worker" || a.kind !== "initial" || !a.task || !["quota", "auth"].includes(a.stop)) continue;
      const next = state.attempts.slice(i + 1).find((b) => b.task === a.task && b.role === "worker");
      if (next?.kind === "continue") {
        broke(`task ${a.task}: a first turn stopped (${a.stop}) before changing anything, and the next was a "continue" turn`);
        break;
      }
    }
    // [F82 grunt-tier] [F83 early-exit] The grunt's gate is the checks, never its own word.
    if (gruntAsked) broke("a grunt turn was asked for a confidence preamble");
    // [F110 structured-rescue] A report the tool gave up on, with its status and summary in the last attempt, is never a failed turn.
    if (!off.includes("structured-rescue") && state.attempts.some((a) => String(a.detail ?? "").startsWith("error_max_structured_output_retries"))) {
      broke("a structured-output failure with a usable last attempt was not rescued");
    }
    // [F116 network-pause] A lost network is never the model's failure: the run pauses (resume redoes it), it does not fail.
    const OFFLINE_DETAIL = /ECONNREFUSED|Connection refused|ENOTFOUND|fetch failed/;
    if (!off.includes("network-pause") && state.status === "failed" && OFFLINE_DETAIL.test(state.reason ?? "")) broke(`the run failed on a lost network: ${state.reason}`);
    if (!off.includes("network-pause")) {
      const lost = state.tasks.find((t) => t.status === "failed" && OFFLINE_DETAIL.test(t.error ?? ""));
      if (lost) broke(`task ${lost.id} failed on a lost network: ${lost.error}`);
    }
    // [F80-F86] A task's tier on the ladder only goes up.
    const rank = { grunt: 0, worker: 1, senior: 2 } as Record<string, number>;
    const lastTier = new Map<string, number>();
    for (const a of state.attempts) {
      // A turn that stopped on a usage limit, a revoked login or a model that is not offered did no work: it is the
      // model chain moving on to the next model (a senior model after the worker's), not the task being sent up.
      // The task stays on its own rung.
      if (!a.task || !a.cascadeTier || a.cascadeTier === "expert" || a.stop === "quota" || a.stop === "auth" || (a.stop === "error" && /model not found|not available/i.test(a.detail ?? ""))) continue;
      const r = rank[a.cascadeTier]!;
      if (r < (lastTier.get(a.task) ?? -1)) {
        broke(`task ${a.task} went down the ladder to ${a.cascadeTier}`);
        break;
      }
      lastTier.set(a.task, r);
    }
    // [F86 escalation-breaker]
    if (state.cascade?.maxEscalations !== undefined && !off.includes("escalation-breaker")) {
      const helped = new Set(state.attempts.filter((a) => a.task && (a.kind === "advice" || a.kind === "escalation")).map((a) => a.task));
      if (helped.size > state.cascade.maxEscalations) broke(`${helped.size} tasks went to the expert; the breaker allows ${state.cascade.maxEscalations}`);
    }
    // [F102 repair-race] A task is raced once: a second race only after the first was cut short (a stop, a limit, a kill).
    const racesBy = new Map<string, NeuromeshEvent[]>();
    for (const e of events) if (e.type === "race.started" || e.type === "race.finished") racesBy.set(String(e.task), [...(racesBy.get(String(e.task)) ?? []), e]);
    for (const [task, list] of racesBy) {
      if (list.filter((e) => e.type === "race.finished").length > 1) broke(`task ${task} was raced to the end more than once`);
      const seen = state.attempts.filter((a) => a.task === task && a.kind === "race");
      if (seen.some((a) => a.tier === "expert" || a.cascadeTier === "expert")) broke(`task ${task}: a race attempt ran on the expert`);
    }
    // A racer runs on the task's own tier, never a dearer one.
    for (const t of state.tasks) {
      const tiers = new Set(state.attempts.filter((a) => a.task === t.id && a.kind === "race" && a.cascadeTier).map((a) => a.cascadeTier));
      if (tiers.size > 1) broke(`task ${t.id}: its race attempts ran on different tiers (${[...tiers].join(", ")})`);
    }
    // [F101 blind-tests] Blind tests are asked for once per task (again only after a turn that was cut short), and are never the expert's turn.
    for (const t of state.tasks) {
      const blind = state.attempts.filter((a) => a.task === t.id && a.kind === "blind");
      if (blind.filter((a) => a.stop === "done").length > 1) broke(`task ${t.id}: blind tests were written ${blind.filter((a) => a.stop === "done").length} times`);
      if (blind.some((a) => a.tier === "expert")) broke(`task ${t.id}: the expert was asked for blind tests`);
    }
    if (state.status === "finished" && existsSync(state.worktree) && readdirSync(state.worktree).some((f) => /^blind-pass/.test(f))) broke("blind tests that passed were kept in the result");
    // An open probe is a question for the person: its file never reaches the result, and it is recorded when it failed.
    if (state.status === "finished" && existsSync(state.worktree) && readdirSync(state.worktree).some((f) => /^blind-fail-open/.test(f))) broke("an open probe's file was kept in the result");
    if (events.some((e) => e.type === "blind.open") && !state.tasks.some((t) => (t.openQuestions?.length ?? 0) > 0) && !options.resume) broke("an open question was raised and is not in the run's record");
    // [F115 reproduce-first] One reproduction turn per task (again only after one that was cut short), always a cheap worker's, never the
    // expert's; a discarded reproduction leaves no check and no file behind; a kept one is never weakened.
    for (const t of state.tasks) {
      const turns = state.attempts.filter((a) => a.task === t.id && a.kind === "reproduce");
      if (turns.filter((a) => a.stop === "done").length > 1) broke(`task ${t.id}: a reproducing test was written ${turns.filter((a) => a.stop === "done").length} times`);
      if (turns.some((a) => a.tier === "expert" || a.cascadeTier === "expert" || a.role !== "worker")) broke(`task ${t.id}: the reproducing test was not written by a cheap worker`);
      if (turns.some((a) => a.cascadeTier === "grunt") && !off.includes("grunt-tier")) broke(`task ${t.id}: a reproduction turn is recorded on the grunt tier`);
    }
    if (state.tasks.some((t) => t.reproduce?.stage === "rejected") && state.checks.some((c) => c.name === "reproduce")) broke("a discarded reproduction left its check behind");
    if (state.status === "finished" && existsSync(state.worktree)) {
      const tests = existsSync(join(state.worktree, "tests")) ? readdirSync(join(state.worktree, "tests")).filter((f) => /^repro-/.test(f)) : [];
      if (tests.some((f) => readFileSync(join(state.worktree, "tests", f), "utf8").includes("weakened"))) broke("a build weakened the reproducing test and the engine left it weakened in the result");
      if (state.tasks.some((t) => t.reproduce?.stage === "rejected" && t.reproduce.path && existsSync(join(state.worktree, t.reproduce.path)))) broke("a discarded reproduction's file is in the result");
      for (const t of state.tasks) {
        if (t.reproduce?.stage === "accepted" && t.status === "passed" && t.reproduce.path && !existsSync(join(state.worktree, t.reproduce.path))) broke("an accepted reproduction is missing from the result");
      }
    }
    // [F104 quota-shift] Only cheap turns move to the other tool: never the expert's, never a senior's.
    for (const a of state.attempts) {
      if (a.backend !== "other") continue;
      if (a.tier === "expert" || a.cascadeTier === "senior" || a.cascadeTier === "expert" || (a.role !== "worker" && a.role !== "tester")) {
        broke(`a ${a.cascadeTier ?? a.tier} ${a.role} turn (${a.kind}) was moved to the other tool`);
        break;
      }
    }
    if (!quotaShift && state.attempts.some((a) => a.backend === "other")) broke("a turn moved to another tool in a run whose preset names none");
    // [F85 blueprint-expert]
    if (state.cascade?.blueprint && !off.includes("blueprint-expert") && state.tasks.some((t) => t.owner === "expert")) broke("the expert owns a part in blueprint mode");
    // A task is not worked on forever.
    const perTask = new Map<string, number>();
    for (const a of state.attempts) perTask.set(a.task ?? "-", (perTask.get(a.task ?? "-") ?? 0) + 1);
    for (const [task, n] of perTask) if (n > 40) broke(`${n} turns on ${task === "-" ? "planning" : `task ${task}`}`);
    // A task starts only after what it depends on has passed.
    const mergedAt = new Map<string, number>();
    events.forEach((e, i) => {
      if (e.type === "task.merged" || e.type === "task.split") mergedAt.set(String(e.task), i);
    });
    events.forEach((e, i) => {
      if (e.type !== "task.started") return;
      const t = state!.tasks.find((x) => x.id === e.task);
      for (const dep of t?.dependsOn ?? []) {
        const at = mergedAt.get(dep);
        const depTask = state!.tasks.find((x) => x.id === dep);
        // After a kill these are only the events since the resume: a merge from before it is not among them.
        if (depTask && depTask.status === "passed" && (at === undefined ? !options.resume : at > i)) broke(`task ${t!.id} started before ${dep} was merged`);
      }
    });
    // The event log tells the whole story.
    if (events.length > 0 && events[0]?.type !== (options.resume && state.attempts.length > 0 && events[0]?.type === "run.resumed" ? "run.resumed" : "run.started")) broke(`the first event is ${events[0]?.type}`);
    const startedTurns = events.filter((e) => e.type === "agent.started").length;
    const finishedTurns = events.filter((e) => e.type === "agent.finished").length;
    if (startedTurns !== finishedTurns && state.status !== "interrupted") broke(`${startedTurns} turns started but ${finishedTurns} finished in the event log`);
    const last = events.at(-1)?.type;
    if (!hung && !runaway && events.length > 0 && last !== `run.${state.status}`) broke(`the last event is ${last}, for a run that is ${state.status}`);
    // The event file on disk is whole.
    let damaged = 0;
    for (const line of readFileSync(join(state.dir, "events.jsonl"), "utf8").split("\n")) {
      try {
        if (line.trim()) JSON.parse(line);
      } catch {
        damaged += 1;
      }
    }
    // A kill may cut the line being written; nothing else may damage the log.
    if (damaged > (options.resume ? 1 : 0)) broke(`the event log on disk has ${damaged} damaged line(s)`);
    // Last, what the person does next: apply the result. What the run built is what they get.
    if (state.status === "finished" && state.outcome?.checks !== "failed" && !hung && !runaway) {
      const built = new Map<string, string | undefined>();
      for (const f of state.outcome?.files ?? []) built.set(f.path, existsSync(join(state.worktree, f.path)) ? readFileSync(join(state.worktree, f.path), "utf8") : undefined);
      try {
        applyRun(loadState(state.dir));
        for (const [path, text] of built) {
          const got = existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : undefined;
          if (got !== text) {
            broke(`after applying, ${path} in the repository is not what the run built`);
            break;
          }
        }
        if (state.outcome?.checks === "passed" && withChecks && existsSync(join(repo, "check.js"))) {
          try {
            execFileSync("node", ["check.js"], { cwd: repo, stdio: "ignore" });
          } catch {
            broke("the checks passed in the run, but fail in the repository after applying it");
          }
        }
        const after = sh(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
        if (after !== 1) broke(`${after - 1} work folder(s) left after applying`);
        if (sh(repo, "branch", "--list", "neuromesh*").trim()) broke("run branches left after applying");
      } catch (error) {
        broke(`applying the finished run failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
    }
  } else if (!hung && violations.length === 0) {
    broke("the run returned nothing");
  }

  const seen = new Set<string>();
  for (const e of events) {
    if (e.type === "race.started") seen.add("race");
    if (e.type === "race.finished") seen.add(e.winner ? "race won" : "race lost");
    if (e.type === "blind.tests") seen.add(`blind tests ${String(e.outcome)}`);
    if (e.type === "blind.dropped") seen.add("blind tests dropped");
    if (e.type === "blind.open") seen.add("open question");
    if (e.type === "quota.shifted") seen.add("turn moved");
    if (e.type === "reproduce.tests") seen.add(`reproduce ${String(e.outcome)}`);
    if (e.type === "reproduce.restored") seen.add("reproduce restored");
    if (e.type === "context.start-here") seen.add("start-here");
    if (e.type === "lead.review") seen.add(`lead ${e.decision}${e.by === "evidence" ? " (evidence)" : ""}`);
    if (e.type === "lead.tests") seen.add(`lead tests ${String(e.outcome).split(" ")[0]}`);
    if (e.type === "task.patch") seen.add(`patch ${(e.applied as unknown[]).length > 0 ? "applied" : "missed"}`);
    if (e.type === "route.evidence") seen.add(e.probe ? "probe" : "evidence");
    // [F110 structured-rescue]
    if (e.type === "agent.finished" && String(e.detail ?? "").startsWith("error_max_structured_output_retries")) seen.add("structured exhausted");
    if (e.type === "structured.rescued") seen.add("structured rescued");
  }
  // [F140 temporal-cascade]
  for (const e of events) {
    if (e.type === "laya.decided") seen.add(`temporal ${String(e.action)}${e.status === "ok" ? "" : " (laya unavailable)"}${e.advisory ? " (advice)" : ""}`);
    if (e.type === "probe.timeout") seen.add("probe timeout (escalated)");
    if (e.type === "cheap.refused") seen.add(`cheap refused (${String(e.why)})`);
    if (e.type === "progress.decided") seen.add(`progress ${String(e.action)}${e.edited ? " (edited)" : ""}`);
    if (e.type === "temporal.stage" && e.stage === "cleanroom_reset_done") seen.add("temporal clean room");
  }
  await laya?.close();
  return { seed, scenario: withTemporal ? `${scenario} temporal(laya=${layaKind})` : scenario, status: state?.status ?? "none", reason: state?.reason, calls: calls.length, resumes, ms: Date.now() - started, violations, seen: [...seen] };
}
