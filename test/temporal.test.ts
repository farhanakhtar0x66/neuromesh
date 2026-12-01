// [F140 temporal-cascade] [F141 cleanroom-handoff] The temporal cascade end to end on the fake backend and the mock
// Laya server, and the handoff's pieces. No model calls; Laya is the in-process mock or a closed port.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { claudeArgs, claudeParser } from "../src/backends/claude.ts";
import { createFakeBackend } from "../src/backends/fake.ts";
import type { AgentRequest, AgentResult } from "../src/backends/types.ts";
import { resumeRun, startRun } from "../src/engine/run.ts";
import type { EngineContext } from "../src/engine/run.ts";
import { loadState } from "../src/engine/store.ts";
import type { NeuromeshEvent } from "../src/engine/store.ts";
import type { RunState } from "../src/engine/types.ts";
import { loadPreset, validatePreset } from "../src/presets/presets.ts";
import type { Preset } from "../src/presets/presets.ts";
import { EDIT_TOOLS, PROGRESS_CAP, TEST_PATH, madeEdit, progressGate } from "../src/routing/progress-gate.ts";
import { MAX_DIGEST_TOKENS, buildCleanRoomFactsPacket, buildTrajectoryDigest, framePointers, parseTrajectory } from "../src/routing/handoff.ts";
import type { CheapTurn } from "../src/routing/handoff.ts";
import { estimateTokens } from "../src/routing/probe.ts";
import type { ProbeFacts } from "../src/routing/probe.ts";
import { conformal, startMockLaya } from "./support/mock-laya.ts";
import type { MockLaya } from "./support/mock-laya.ts";

const scratch = mkdtempSync(join(tmpdir(), "nm-temporal-test-"));
let laya: MockLaya;
let closedUrl: string;
before(async () => {
  laya = await startMockLaya();
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  closedUrl = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  await new Promise<void>((r) => s.close(() => r()));
});
after(async () => {
  await laya.close();
  rmSync(scratch, { recursive: true, force: true });
});
let counter = 0;

/** What the cheap model "thinks": none of it may reach the stronger model. */
const CHEAP_TEXT = "CHEAP-DIAGNOSIS the root cause is the cache in store.js; plan: rewrite the mutex";
const POISON = "cheap-probe-edit";

function repo(files: Record<string, string>): string {
  const dir = join(scratch, `repo-${++counter}`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  return dir;
}

/** A check that passes once `file` contains `text`. */
const checkFor = (file: string, text: string): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "demo", scripts: { test: "node check.js" } }),
  "check.js": `const fs=require('fs');if(!fs.existsSync(${JSON.stringify(file)})||!fs.readFileSync(${JSON.stringify(file)},'utf8').includes(${JSON.stringify(text)})){console.error('AssertionError: expected ${file} to contain ${text}\\n    at check (check.js:1:1)');process.exit(1)}`,
});

/** The small, coupled async app of probe archetype 1. */
function coupledApp(): string {
  const files: Record<string, string> = {
    ...checkFor("src/store.js", "versioned"),
    "src/store.js": "import { Mutex } from './mutex.js';\nconst lock = new Mutex();\nexport async function update(key, value) {\n  await lock.acquire();\n  try { state[key] = value; } finally { lock.release(); }\n}\nexport const state = {};\n",
    "src/mutex.js": "export class Mutex { async acquire() {} release() {} }\n",
  };
  for (const name of ["cart", "users", "orders", "search", "checkout", "profile"]) files[`src/${name}.js`] = `import { update, state } from './store.js';\nexport function ${name}View() {\n  return state.${name};\n}\n`;
  return repo(files);
}

/** A Claude Code stream log for the cheap turn: tool calls, and text that must never be read. */
function writeLog(req: AgentRequest, tools: { name: string; input: Record<string, unknown>; error?: boolean }[]): void {
  if (!req.logPath) return;
  mkdirSync(dirname(req.logPath), { recursive: true });
  const lines: unknown[] = [{ type: "assistant", message: { id: "m0", content: [{ type: "text", text: CHEAP_TEXT }] } }];
  tools.forEach((t, i) => {
    lines.push({ type: "assistant", message: { id: `m${i + 1}`, content: [{ type: "tool_use", id: `tu${i}`, name: t.name, input: t.input }] } });
    lines.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `tu${i}`, is_error: t.error === true, content: "..." }] } });
  });
  writeFileSync(req.logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

const report = (summary: string): Partial<AgentResult> => ({ structured: { status: "done", summary, notes: summary } });
const answers = (mech: boolean, inv: boolean, cheap: boolean) => ({ answers: [conformal("is_mechanical_or_localized", mech), conformal("has_implied_invariants", inv), conformal("cheap_will_resolve", cheap)] });

const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";

/** temporal-claude as F140 first built it: Laya's gate routes, a 4-turn probe, 6 more cheap turns (F143 off). */
function layaPreset(): Preset {
  const p = loadPreset("temporal-claude");
  return {
    ...p,
    enable: ["lean-runner", "structural-probe", "laya-gate", "temporal-cascade", "cleanroom-handoff"],
    temporal: { ...p.temporal!, probeMaxTurns: 4, trivialMaxTurns: 6, continueMaxTurns: 6, escalateTo: undefined },
  };
}

async function runTemporal(dir: string, prompt: string, script: (req: AgentRequest, i: number) => Partial<AgentResult>, layaUrl: string, extra: Partial<EngineContext> = {}, preset: Preset = layaPreset()) {
  const events: NeuromeshEvent[] = [];
  const fake = createFakeBackend(script as never, "claude");
  const ctx: EngineContext = { home: join(scratch, `home-${++counter}`), backends: { claude: fake }, onEvent: (e) => events.push(e), turnTimeoutMs: 10_000, layaUrl, ...extra };
  const state = await startRun({ cwd: dir, prompt, preset }, ctx);
  return { state, fake, events, ctx };
}

const diffOf = (state: RunState): string => (existsSync(join(state.dir, "diff.patch")) ? readFileSync(join(state.dir, "diff.patch"), "utf8") : "");

// ---------------------------------------------------------------------------
// 1. Easy-looking, complex: the probe wanders, Laya says Opus, the cheap edits are gone, Opus sees facts only.

test("easy-looking complex repo: a capped Haiku probe, Laya escalate_opus, a clean room, a facts-only Opus", async () => {
  laya.reply = { json: answers(false, true, false) };
  laya.requests.length = 0;
  const seen: { model?: string; poisonAtStart?: boolean; prompt: string; maxTurns?: number; append?: string }[] = [];
  const run = await runTemporal(coupledApp(), "the app sometimes shows stale data after a refresh, make it more robust", (req) => {
    seen.push({ model: req.model, poisonAtStart: existsSync(join(req.cwd, "poison.js")), prompt: req.prompt, maxTurns: req.maxTurns, append: req.appendSystemPrompt });
    if (req.model === HAIKU) {
      writeLog(req, [
        { name: "Read", input: { file_path: join(req.cwd, "src/cart.js") } },
        { name: "Grep", input: { path: join(req.cwd, "src/users.js"), pattern: "state" } },
        { name: "Read", input: { file_path: join(req.cwd, "src/cart.js") } },
        { name: "Bash", input: { command: "node check.js" }, error: true },
        { name: "Bash", input: { command: "node check.js" }, error: true },
        { name: "Edit", input: { file_path: join(req.cwd, "src/store.js") } },
      ]);
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      writeFileSync(join(req.cwd, "src/store.js"), `// ${POISON}: ${CHEAP_TEXT}\n`);
      return { ...report(CHEAP_TEXT), capped: true, usage: { calls: 4 } };
    }
    // Opus: fixes the store properly.
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("versioned the store");
  }, laya.url);
  assert.equal(run.state.status, "finished", run.state.reason);
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.action, "escalate_opus");
  assert.equal(t.conformalAuto, true);
  assert.equal(t.resets, 1);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, OPUS]);
  assert.equal(seen[0]!.maxTurns, 4, "the probe's checkpoint cap");
  const opus = seen[1]!;
  assert.equal(opus.poisonAtStart, false, "the cheap edits were discarded before Opus started");
  assert.equal(opus.maxTurns, undefined);
  assert.ok(!opus.prompt.includes("CHEAP") && !opus.prompt.includes("root cause") && !opus.prompt.includes(POISON), "no cheap diagnosis, plan or edit in Opus's input");
  assert.ok(!opus.append?.includes("CHEAP"));
  assert.match(opus.prompt, /the app sometimes shows stale data/, "the request as typed");
  assert.match(opus.prompt, /Facts Neuromesh verified by running the project's checks before any change/);
  assert.match(opus.prompt, /`npm test` exits 1 on the unchanged code/);
  assert.match(opus.prompt, /expected src\/store\.js to contain versioned/, "the verified failure output");
  assert.ok(!opus.prompt.includes("behaviour the request does not mention"), "F132");
  assert.ok(!diffOf(run.state).includes(POISON), "nothing of the cheap work in the result");
  // Laya was asked once, with the probe's text and the digest, and no file names or cheap text.
  assert.equal(laya.requests.length, 1);
  const context = (laya.requests[0]!.body as { state: string }).state;
  assert.match(context, /tiny repository, with high cross-module coupling/);
  assert.match(context, /re-read a file|same failing command/);
  assert.ok(!context.includes("CHEAP") && !context.includes("store.js") && !context.includes("cart.js"));
  const stages = run.events.filter((e) => e.type === "temporal.stage").map((e) => e.stage);
  assert.deepEqual(stages, ["probe_running", "probe_done", "laya_decided", "cleanroom_reset", "cleanroom_reset_done", "escalated_running"]);
});

// ---------------------------------------------------------------------------
// 2. Complex-looking, easy: a rename in a 200-file repository, Laya says continue, Haiku finishes.

test("complex-looking easy repo: a rename, Laya continue_cheap, Haiku finishes in its extra turns", async () => {
  const files: Record<string, string> = { ...checkFor("src/dto/UserDto.ts", "AccountDto") };
  for (let i = 0; i < 199; i++) files[`src/dto/Item${i}Dto.ts`] = `export interface Item${i}Dto {\n  id: string;\n  name: string;\n}\n`;
  files["src/dto/UserDto.ts"] = "export interface UserDto {\n  id: string;\n  name: string;\n}\n";
  laya.reply = { json: answers(true, false, true) };
  const models: (string | undefined)[] = [];
  const resumes: (string | undefined)[] = [];
  const caps: (number | undefined)[] = [];
  const run = await runTemporal(repo(files), "Rename `UserDto` to `AccountDto` in src/dto/UserDto.ts.", (req, i) => {
    models.push(req.model);
    resumes.push(req.resumeSessionId);
    caps.push(req.maxTurns);
    if (i === 0) {
      writeLog(req, [{ name: "Read", input: { file_path: join(req.cwd, "src/dto/UserDto.ts") } }]);
      return { ...report("started"), capped: true, sessionId: "haiku-1" };
    }
    writeFileSync(join(req.cwd, "src/dto/UserDto.ts"), "export interface AccountDto {\n  id: string;\n  name: string;\n}\n");
    return { ...report("renamed"), sessionId: "haiku-1" };
  }, laya.url);
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(models, [HAIKU, HAIKU], "no stronger model");
  assert.deepEqual(resumes, [undefined, "haiku-1"], "the same session, resumed");
  assert.equal(run.state.probe?.facts.trivialSelfContained, true, "a named one-file rename is trivially self-contained");
  assert.deepEqual(caps, [6, 6], "the trivial cap, then the continuation cap");
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.action, "continue_cheap");
  assert.equal(t.resets, 0);
  assert.match(diffOf(run.state), /AccountDto/);
});

// ---------------------------------------------------------------------------
// 3. An explicit bug in a medium repository: Haiku stalls, Laya says Sonnet, Sonnet fixes it.

test("explicit bug, Haiku stalls: Laya escalate_sonnet (nothing implied, auto), Sonnet runs in a clean room", async () => {
  const files: Record<string, string> = { ...checkFor("lib/parse.js", "trim()") };
  for (let i = 0; i < 40; i++) files[`lib/mod${i}.js`] = `export function mod${i}() { return ${i}; }\n`;
  files["lib/parse.js"] = "export function parseLine(line) {\n  return line.split(',');\n}\n";
  laya.reply = { json: answers(false, false, false) };
  const seen: { model?: string; prompt: string; poison: boolean }[] = [];
  const run = await runTemporal(repo(files), "parseLine in lib/parse.js keeps surrounding spaces: `parseLine(' a, b')` should return ['a', 'b'].", (req) => {
    seen.push({ model: req.model, prompt: req.prompt, poison: existsSync(join(req.cwd, "scratch-repro.js")) });
    if (req.model === HAIKU) {
      writeLog(req, [1, 2, 3].map(() => ({ name: "Bash", input: { command: "node check.js" }, error: true })));
      writeFileSync(join(req.cwd, "scratch-repro.js"), `// ${POISON}\n`);
      return { ...report(CHEAP_TEXT), capped: true };
    }
    writeFileSync(join(req.cwd, "lib/parse.js"), "export function parseLine(line) {\n  return line.split(',').map((s) => s.trim());\n}\n");
    return report("trimmed");
  }, laya.url);
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, SONNET]);
  const sonnet = seen[1]!;
  assert.equal(sonnet.poison, false, "Haiku's reproduction script was discarded");
  assert.ok(!sonnet.prompt.includes("CHEAP") && !sonnet.prompt.includes(POISON));
  assert.equal(run.state.tasks[0]!.temporal!.action, "escalate_sonnet");
  assert.ok(!diffOf(run.state).includes(POISON));
});

test("Sonnet failing the checks falls back once to Opus, in a fresh clean room", async () => {
  const files: Record<string, string> = { ...checkFor("lib/parse.js", "trim()") };
  files["lib/parse.js"] = "export function parseLine(line) {\n  return line.split(',');\n}\n";
  laya.reply = { json: answers(false, false, false) };
  const seen: { model?: string; sonnetLeft: boolean }[] = [];
  const run = await runTemporal(repo(files), "parseLine in lib/parse.js keeps surrounding spaces.", (req) => {
    seen.push({ model: req.model, sonnetLeft: existsSync(join(req.cwd, "sonnet-attempt.js")) });
    if (req.model === HAIKU) return { ...report("tried"), capped: true };
    if (req.model === SONNET) {
      writeFileSync(join(req.cwd, "sonnet-attempt.js"), "// wrong\n");
      return report("wrong fix");
    }
    writeFileSync(join(req.cwd, "lib/parse.js"), "export const parseLine = (l) => l.split(',').map((s) => s.trim());\n");
    return report("fixed");
  }, laya.url);
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, SONNET, OPUS]);
  assert.equal(seen[2]!.sonnetLeft, false, "Sonnet's failed work was discarded too");
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.resets, 2);
  assert.equal(t.seniorFellBack, true);
});

// ---------------------------------------------------------------------------
// 4. Laya offline: conservative escalation, no crash.

test("Laya offline: the gate escalates conservatively by the probe and the run finishes", async () => {
  const run = await runTemporal(coupledApp(), "make the store more robust", (req) => {
    if (req.model === HAIKU) {
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      return { ...report("partial"), capped: true };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, closedUrl);
  assert.equal(run.state.status, "finished", run.state.reason);
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.laya, "unavailable");
  assert.equal(t.action, "escalate_opus", "a hard repository goes to the expert, never stays cheap");
  assert.equal(t.conformalAuto, false);
  assert.ok(run.fake.calls.every((c) => c.model !== SONNET));
  assert.ok(!diffOf(run.state).includes(POISON));
});

test("a passing, mechanical probe is accepted without Laya; a green-start suite is not trusted", async () => {
  laya.requests.length = 0;
  const files: Record<string, string> = { ...checkFor("src/dto/UserDto.ts", "AccountDto") };
  for (let i = 0; i < 30; i++) files[`src/dto/Item${i}Dto.ts`] = `export interface Item${i}Dto {\n  id: string;\n}\n`;
  files["src/dto/UserDto.ts"] = "export interface UserDto {\n  id: string;\n}\n";
  const run = await runTemporal(repo(files), "Rename `UserDto` to `AccountDto` in src/dto/UserDto.ts.", (req) => {
    writeFileSync(join(req.cwd, "src/dto/UserDto.ts"), "export interface AccountDto {\n  id: string;\n}\n");
    return report("renamed");
  }, laya.url);
  assert.equal(run.state.status, "finished");
  assert.equal(run.fake.calls.length, 1);
  assert.equal(laya.requests.length, 0, "Laya not needed");
  assert.equal(run.state.tasks[0]!.temporal!.stage, "probe_done");
});

// ---------------------------------------------------------------------------
// Resume: a kill mid-solve neither resets again nor brings the cheap edits back.

test("an interrupted Opus turn resumes in the clean room without a second reset", async () => {
  laya.reply = { json: answers(false, true, false) };
  const stopper = new AbortController();
  const dir = coupledApp();
  const first = await runTemporal(dir, "make the store more robust", (req) => {
    if (req.model === HAIKU) {
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      return { ...report(CHEAP_TEXT), capped: true };
    }
    // Opus starts, writes part of its work, and the engine is stopped under it.
    writeFileSync(join(req.cwd, "opus-progress.txt"), "half\n");
    stopper.abort();
    return new Promise(() => {}) as never;
  }, laya.url, { signal: stopper.signal });
  assert.equal(first.state.status, "interrupted");
  assert.equal(first.state.tasks[0]!.temporal!.stage, "escalated_running");
  const second = createFakeBackend(((req: AgentRequest) => {
    assert.equal(existsSync(join(req.cwd, "poison.js")), false);
    assert.equal(existsSync(join(req.cwd, "opus-progress.txt")), true, "Opus's own work so far is kept");
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }) as never, "claude");
  const resumed = await resumeRun(loadState(first.state.dir), { ...first.ctx, signal: undefined, backends: { claude: second } });
  assert.equal(resumed.status, "finished", resumed.reason);
  assert.equal(resumed.tasks[0]!.temporal!.resets, 1, "no second reset");
  assert.deepEqual(second.calls.map((c) => c.model), [OPUS]);
});

test("a run interrupted mid-reset redoes the reset and goes on", async () => {
  laya.reply = { json: answers(false, true, false) };
  const stopper = new AbortController();
  const first = await runTemporal(coupledApp(), "make the store more robust", (req) => {
    writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
    return { ...report("x"), capped: true };
  }, laya.url, {
    signal: stopper.signal,
    onEvent: (e) => {
      if (e.type === "temporal.stage" && e.stage === "cleanroom_reset") stopper.abort();
    },
  });
  assert.equal(first.state.tasks[0]!.temporal!.stage, "cleanroom_reset");
  const second = createFakeBackend(((req: AgentRequest) => {
    assert.equal(existsSync(join(req.cwd, "poison.js")), false);
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }) as never, "claude");
  const resumed = await resumeRun(loadState(first.state.dir), { ...first.ctx, signal: undefined, onEvent: undefined, backends: { claude: second } });
  assert.equal(resumed.status, "finished", resumed.reason);
  assert.equal(resumed.tasks[0]!.temporal!.resets, 1);
});

// ---------------------------------------------------------------------------
// F141 pieces

const BIG: ProbeFacts = { repoFileCount: 400, namedSymbols: [], candidateFiles: ["src/store.js"] } as unknown as ProbeFacts;

test("the trajectory is read from tool calls only, and the digest has no names and stays short", () => {
  const log = [
    { type: "assistant", message: { content: [{ type: "text", text: CHEAP_TEXT }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "src/a/x.js" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: false }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "npm test" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true }] } },
    "not json",
  ].map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  const tools = parseTrajectory(log);
  assert.deepEqual(tools, [{ name: "Read", path: "src/a/x.js" }, { name: "Bash", command: "npm test", failed: true }]);
  assert.ok(!JSON.stringify(tools).includes("CHEAP"));
  const scattered: CheapTurn = { tools: ["a", "b", "c", "d", "e"].map((d) => ({ name: "Read", path: `${d}/f.js` })), changedFiles: ["a/x.js", "b/y.js", "c/z.js"], checks: [{ name: "test", command: "npm test", status: "failed", exitCode: 1, durationMs: 1, tail: "x", logPath: "" }], capped: true };
  const digest = buildTrajectoryDigest(BIG, [scattered], [{ name: "test", command: "npm test", status: "passed", exitCode: 0, durationMs: 1, tail: "", logPath: "" }]);
  assert.match(digest, /many unrelated parts/);
  assert.match(digest, /spread over several modules/);
  assert.match(digest, /broke something it was not asked to touch/);
  assert.match(digest, /whole turn allowance/);
  assert.ok(estimateTokens(digest) < MAX_DIGEST_TOKENS);
  assert.ok(!/\.js|npm/.test(digest), "no file names or commands");
  assert.match(buildTrajectoryDigest(undefined, [{ tools: [{ name: "Read", path: "src/store.js" }] }]), /looked around/);
  assert.match(buildTrajectoryDigest(BIG, [{ tools: [{ name: "Read", path: "src/store.js" }], changedFiles: ["src/store.js"] }]), /went straight to the code the request names/);
});

test("the facts packet holds verified check output and gated pointers, never the cheap turns", () => {
  const dir = repo({ "src/store.js": "x\n", "lib/util.py": "y\n" });
  const baseline = [
    { name: "test", command: "npm test", status: "failed" as const, exitCode: 1, durationMs: 1, tail: "\u001b[31mError\u001b[0m at update (src/store.js:12:5)\n  File \"lib/util.py\", line 3, in f\n at node:internal/x.js:1:1", logPath: "" },
    { name: "lint", command: "npm run lint", status: "passed" as const, exitCode: 0, durationMs: 1, tail: "", logPath: "" },
  ];
  const cheap: CheapTurn[] = [{ tools: [{ name: "Bash", command: CHEAP_TEXT }], changedFiles: ["poison.js"] }];
  const packet = buildCleanRoomFactsPacket(BIG, cheap, { files: 2 }, { baseline, dir });
  assert.ok(!packet.includes("CHEAP") && !packet.includes("poison"));
  assert.match(packet, /an earlier attempt's changes were discarded/);
  assert.match(packet, /`npm test` exits 1 on the unchanged code/);
  assert.match(packet, /`npm run lint` passes on the unchanged code/);
  assert.ok(!packet.includes("\u001b["), "through F136's filter");
  assert.match(packet, /- src\/store\.js:12\n- lib\/util\.py:3/);
  assert.ok(!packet.split("Locations named")[1]!.includes("node:internal"), "a runtime frame is not a pointer");
  const named = buildCleanRoomFactsPacket({ ...BIG, namedSymbols: ["update"] } as ProbeFacts, cheap, { files: 0 }, { baseline, dir });
  assert.ok(!named.includes("Locations named"), "no pointers when the request names code (F130)");
  assert.ok(!named.includes("discarded"));
  const small = buildCleanRoomFactsPacket({ ...BIG, repoFileCount: 20 } as ProbeFacts, cheap, undefined, { baseline, dir });
  assert.ok(!small.includes("Locations named"), "no pointers in a small repository");
  assert.equal(buildCleanRoomFactsPacket(BIG, cheap, undefined, { dir }), "");
  assert.deepEqual(framePointers("a.js:1 b.js:2 c.js:3", dir), [], "only files that exist");
});

test("the Claude adapter caps turns with --max-turns and reads error_max_turns as a checkpoint", () => {
  const args = claudeArgs({ cwd: "/r", prompt: "p", access: "write", timeoutMs: 1, maxTurns: 4 });
  assert.equal(args[args.indexOf("--max-turns") + 1], "4");
  assert.ok(!claudeArgs({ cwd: "/r", prompt: "p", access: "write", timeoutMs: 1 }).includes("--max-turns"));
  const parser = claudeParser({});
  parser.onEvent({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "s9", usage: { input_tokens: 1, output_tokens: 2 } });
  const r = parser.result();
  assert.equal(r.stop, "done");
  assert.equal(r.capped, true);
  assert.equal(r.sessionId, "s9");
});

// ---------------------------------------------------------------------------
// [F143 progress-gate] temporal-claude as shipped: route by what Haiku did by its 8th call.

const edits = (cwd: string, n: number) => Array.from({ length: n }, (_, i) => ({ name: "Read", input: { file_path: join(cwd, `src/cart.js`), i } }));

test("progress gate: no edit by the cap sends the task to Opus in a clean room, without asking Laya", async () => {
  laya.requests.length = 0;
  const seen: { model?: string; maxTurns?: number; poison: boolean; prompt: string }[] = [];
  const run = await runTemporal(coupledApp(), "the app sometimes shows stale data after a refresh, make it more robust", (req) => {
    seen.push({ model: req.model, maxTurns: req.maxTurns, poison: existsSync(join(req.cwd, "poison.js")), prompt: req.prompt });
    if (req.model === HAIKU) {
      writeLog(req, [...edits(req.cwd, 6), { name: "Bash", input: { command: "node check.js" }, error: true }]);
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      return { ...report(CHEAP_TEXT), capped: true, sessionId: "h1", usage: { calls: 8 } };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("versioned the store");
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, OPUS]);
  assert.equal(seen[0]!.maxTurns, PROGRESS_CAP);
  assert.equal(seen[1]!.poison, false, "the cheap work was discarded");
  assert.ok(!seen[1]!.prompt.includes("CHEAP"));
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.action, "escalate_opus");
  assert.equal(t.laya, "skipped");
  assert.equal(laya.requests.length, 0, "Laya is not asked while laya-gate is off");
  const decided = run.events.find((e) => e.type === "progress.decided")!;
  assert.equal(decided.feature, "F143");
  assert.equal(decided.edited, false);
  assert.equal(decided.finished, false);
});

test("progress gate: an edit by the cap keeps Haiku, which resumes its own session with the long cap", async () => {
  const calls: { model?: string; resume?: string; maxTurns?: number }[] = [];
  const run = await runTemporal(coupledApp(), "make the store versioned", (req, i) => {
    calls.push({ model: req.model, resume: req.resumeSessionId, maxTurns: req.maxTurns });
    if (i === 0) {
      writeLog(req, [...edits(req.cwd, 3), { name: "Edit", input: { file_path: join(req.cwd, "src/store.js") } }]);
      writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // half done\n");
      return { ...report("started"), capped: true, sessionId: "h1" };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return { ...report("done"), sessionId: "h1" };
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(calls, [
    { model: HAIKU, resume: undefined, maxTurns: PROGRESS_CAP },
    { model: HAIKU, resume: "h1", maxTurns: 40 },
  ]);
  const t = run.state.tasks[0]!.temporal!;
  assert.equal(t.action, "continue_cheap");
  assert.equal(t.resets, 0);
  assert.match(diffOf(run.state), /versioned/);
});

test("progress gate: a probe that finishes with passing checks is kept; one that changed nothing goes on", async () => {
  const kept = await runTemporal(coupledApp(), "make the store versioned", (req) => {
    writeLog(req, [{ name: "Edit", input: { file_path: join(req.cwd, "src/store.js") } }]);
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(kept.state.status, "finished", kept.state.reason);
  assert.equal(kept.fake.calls.length, 1, "Haiku alone");

  const models: (string | undefined)[] = [];
  const gaveUp = await runTemporal(coupledApp(), "make the store versioned", (req) => {
    models.push(req.model);
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Read", input: { file_path: join(req.cwd, "src/store.js") } }]);
      return report("nothing to do");
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(gaveUp.state.status, "finished", gaveUp.state.reason);
  assert.deepEqual(models, [HAIKU, OPUS]);
  assert.match(gaveUp.state.tasks[0]!.temporal!.reason ?? "", /without changing any file/);
});

test("progress gate: escalateTo senior sends a stalled task to Sonnet; laya-gate on is logged as advice only", async () => {
  laya.reply = { json: answers(true, false, true) };
  laya.requests.length = 0;
  const p = loadPreset("temporal-claude");
  const preset: Preset = { ...p, enable: [...(p.enable ?? []), "laya-gate"], temporal: { ...p.temporal!, escalateTo: "senior" } };
  const models: (string | undefined)[] = [];
  const run = await runTemporal(coupledApp(), "make the store versioned", (req) => {
    models.push(req.model);
    if (req.model === HAIKU) {
      writeLog(req, edits(req.cwd, 8));
      return { ...report("searching"), capped: true, sessionId: "h1" };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, laya.url, {}, preset);
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(models, [HAIKU, SONNET], "Laya said continue_cheap; the progress gate routes anyway");
  assert.equal(laya.requests.length, 1);
  const advice = run.events.find((e) => e.type === "laya.decided")!;
  assert.equal(advice.advisory, true);
  assert.equal(advice.action, "continue_cheap");
  const kept = advice.answers as Record<string, { value: boolean | null; route: string }>;
  assert.deepEqual(Object.keys(kept).sort(), ["cheap_will_resolve", "has_implied_invariants", "is_mechanical_or_localized"], "each question's answer is kept for calibration");
  assert.equal(kept.cheap_will_resolve!.value, true);
  assert.equal(kept.has_implied_invariants!.value, false);
});

test("[F144] temporal-claude-full: the probe and the clean-room solver get the solo prompt, map included, and no lean skill", async () => {
  const seen: { model?: string; prompt: string; append?: string; maxTurns?: number }[] = [];
  const MAP = "The repository, mapped by Neuromesh before you started";
  const run = await runTemporal(coupledApp(), "the app sometimes shows stale data after a refresh, make it more robust", (req) => {
    seen.push({ model: req.model, prompt: req.prompt, append: req.appendSystemPrompt, maxTurns: req.maxTurns });
    if (req.model === HAIKU) {
      writeLog(req, edits(req.cwd, 8));
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      return { ...report(CHEAP_TEXT), capped: true, sessionId: "h1", usage: { calls: 8 } };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("versioned the store");
  }, laya.url, {}, loadPreset("temporal-claude-full"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, OPUS]);
  assert.equal(seen[0]!.maxTurns, PROGRESS_CAP, "the probe keeps its cap");
  for (const s of seen) {
    assert.ok(s.prompt.includes(MAP), `${s.model} gets the repository map`);
    assert.equal(s.append, undefined, `${s.model} gets no lean skill`);
  }
  assert.match(seen[1]!.prompt, /an earlier attempt's changes were discarded/, "the solver still gets F141's facts");
  assert.ok(!seen[1]!.prompt.includes("CHEAP"), "and never the cheap model's text");
  const lean = await runTemporal(coupledApp(), "the app sometimes shows stale data after a refresh, make it more robust", (req) => {
    if (req.model === HAIKU) {
      writeLog(req, edits(req.cwd, 8));
      return { ...report(CHEAP_TEXT), capped: true, sessionId: "h1", usage: { calls: 8 } };
    }
    assert.ok(!req.prompt.includes(MAP), "temporal-claude keeps the lean prompt");
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("versioned the store");
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(lean.state.status, "finished", lean.state.reason);
});

test("progress gate: a file changed through Bash (no edit tool) counts; a new untracked file alone does not", async () => {
  const models: (string | undefined)[] = [];
  const run = await runTemporal(coupledApp(), "make the store versioned", (req, i) => {
    models.push(req.model);
    if (i === 0) {
      writeLog(req, [{ name: "Bash", input: { command: "python3 - <<'EOF'\np='src/store.js'; open(p,'w').write('x')\nEOF" } }]);
      writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // half done\n");
      writeFileSync(join(req.cwd, "reproduce.py"), "print(1)\n");
      return { ...report("started"), capped: true, sessionId: "h1" };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return { ...report("done"), sessionId: "h1" };
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(models, [HAIKU, HAIKU], "the modified store.js is progress");
  assert.deepEqual(run.state.tasks[0]!.temporal!.cheapTurns[0]!.modifiedFiles, ["src/store.js"]);

  const after: (string | undefined)[] = [];
  const onlyNew = await runTemporal(coupledApp(), "make the store versioned", (req) => {
    after.push(req.model);
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Bash", input: { command: "echo x > notes.txt" } }]);
      writeFileSync(join(req.cwd, "notes.txt"), "x\n");
      return { ...report("searching"), capped: true, sessionId: "h1" };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, laya.url, {}, loadPreset("temporal-claude"));
  assert.equal(onlyNew.state.status, "finished", onlyNew.state.reason);
  assert.deepEqual(after, [HAIKU, OPUS], "a new file made by a command is not progress");
});

test("progress gate pieces: edit tools only, finished turns judged by the checks", () => {
  assert.equal(madeEdit([{ tools: [], modifiedFiles: ["tests/test_x.py"] }]), false, "a modified test is not progress");
  assert.equal(madeEdit([{ tools: [], modifiedFiles: ["src/x.py"] }]), true);
  assert.ok(EDIT_TOOLS.test("Edit") && EDIT_TOOLS.test("Write") && EDIT_TOOLS.test("MultiEdit") && EDIT_TOOLS.test("NotebookEdit"));
  assert.ok(!EDIT_TOOLS.test("Bash") && !EDIT_TOOLS.test("Read") && !EDIT_TOOLS.test("EditFile"));
  assert.equal(madeEdit([{ tools: [{ name: "Read" }] }, { tools: [{ name: "Write" }] }]), true);
  assert.equal(madeEdit([]), false);
  // Writing tests or a reproduction first is still searching.
  assert.equal(madeEdit([{ tools: [{ name: "Edit", path: "tests/server/test_integration.py" }, { name: "Write", path: "src/pkg/conftest.py" }] }]), false);
  assert.equal(madeEdit([{ tools: [{ name: "Edit", path: "tests/test_a.py" }, { name: "Edit", path: "src/pkg/core.py" }] }]), true);
  for (const p of ["tests/test_a.py", "src/a_test.go", "a.test.ts", "b.spec.js", "spec/x_spec.rb", "app/tests.py", "__tests__/x.js"]) assert.ok(TEST_PATH.test(p), p);
  for (const p of ["src/latest.py", "contest.py", "src/testing_utils.py", "attr/_make.py", "manifest.json"]) assert.ok(!TEST_PATH.test(p), p);
  assert.equal(progressGate([{ tools: [{ name: "Read" }], capped: true }]).action, "escalate_opus");
  assert.equal(progressGate([{ tools: [{ name: "Read" }], capped: true }], "Haiku", "senior").action, "escalate_sonnet");
  assert.equal(progressGate([{ tools: [{ name: "Edit" }], capped: true }]).action, "continue_cheap");
  assert.equal(progressGate([{ tools: [], capped: false }]).action, "continue_cheap", "finished: the checks decide");
  assert.equal(progressGate([]).action, "escalate_opus", "no turn at all is no progress");
});

test("a preset's temporal escalateTo must be senior or expert", () => {
  const p = JSON.parse(readFileSync(new URL("../presets/temporal-claude.json", import.meta.url), "utf8"));
  assert.equal(validatePreset(p, "temporal-claude.json").temporal?.escalateTo, "expert");
  p.temporal.escalateTo = "opus";
  assert.throws(() => validatePreset(p, "bad.json"), /escalateTo must be "senior" or "expert"/);
});

test("[F143] the escalation line names the tier that takes the task", async () => {
  const { formatEvent } = await import("../src/cli/format.ts");
  const base = { t: "2026-11-29T00:00:00.000Z", run: "r", type: "task.escalated", task: "main", reason: "x" } as never;
  assert.match(String(formatEvent({ ...(base as object), solver: "senior" } as never)), /to the senior: x/);
  assert.match(String(formatEvent({ ...(base as object), solver: "expert" } as never)), /to the expert: x/);
  assert.match(String(formatEvent(base)), /to the expert: x/);
});

// ---------------------------------------------------------------------------
// [F145 probe-timeout] Seen live: Tuxemon-3068's probe hung after 3 model calls until the 40-minute turn limit.

test("[F145] a probe that runs out of time is recorded as probe_timeout and goes to Opus in a clean room", async () => {
  const seen: { model?: string; timeoutMs: number; idleMs?: number; poison: boolean }[] = [];
  const run = await runTemporal(coupledApp(), "the app sometimes shows stale data after a refresh, make it more robust", (req) => {
    seen.push({ model: req.model, timeoutMs: req.timeoutMs, idleMs: req.idleMs, poison: existsSync(join(req.cwd, "poison.js")) });
    if (req.model === HAIKU) {
      writeLog(req, edits(req.cwd, 3));
      writeFileSync(join(req.cwd, "poison.js"), `// ${POISON}\n`);
      return { stop: "timeout", exitCode: null, usage: { calls: 3 } };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("versioned the store");
  }, "", { turnTimeoutMs: 60 * 60_000 }, loadPreset("temporal-claude-full"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, OPUS]);
  assert.ok(seen[0]!.timeoutMs <= 5 * 60_000 && seen[0]!.timeoutMs > 4 * 60_000, `the probe has its own 5-minute limit, not the run's (${seen[0]!.timeoutMs})`);
  assert.equal(seen[0]!.idleMs, 2 * 60_000, "and a 2-minute no-output limit");
  assert.equal(seen[1]!.timeoutMs, 60 * 60_000, "the solver keeps the run's turn limit");
  assert.equal(seen[1]!.poison, false, "the probe's edits were discarded");
  const timedOut = run.events.find((e) => e.type === "probe.timeout")!;
  assert.equal(timedOut.feature, "F145");
  assert.equal(timedOut.calls, 3);
  assert.ok(!run.events.some((e) => e.type === "progress.decided"), "a timed-out probe is not judged as finished or edited");
  assert.match(run.state.tasks[0]!.temporal!.reason ?? "", /probe_timeout/);
  assert.equal(run.state.tasks[0]!.temporal!.action, "escalate_opus");
});

test("[F145] a stalled probe is retried once inside its deadline, then escalated as probe_timeout", async () => {
  const models: (string | undefined)[] = [];
  const run = await runTemporal(coupledApp(), "make the store versioned", (req) => {
    models.push(req.model);
    if (req.model === HAIKU) return { stop: "error", exitCode: null, detail: "stalled: no output for 2 minutes" };
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  }, "", {}, loadPreset("temporal-claude-full"));
  assert.equal(run.state.status, "finished", run.state.reason);
  assert.deepEqual(models, [HAIKU, HAIKU, OPUS], "one transient retry, then the solver");
  assert.ok(run.events.some((e) => e.type === "probe.timeout"));
});

test("[F145] probe limits are validated in presets", () => {
  const p = loadPreset("temporal-claude-full");
  for (const bad of [0, -1, "5", 2000]) assert.throws(() => validatePreset({ ...p, temporal: { ...p.temporal!, probeTimeoutMinutes: bad as never } }, "t.json"), /probeTimeoutMinutes/);
  assert.equal(validatePreset({ ...p, temporal: { ...p.temporal!, probeTimeoutMinutes: 0.5, probeIdleMinutes: 1 } }, "t.json").temporal!.probeTimeoutMinutes, 0.5);
});

test("[F139] Laya is never asked unless an address is configured; temporal-claude-full asks it nothing by default", async () => {
  laya.requests.length = 0;
  const script = (req: AgentRequest) => {
    if (req.model === HAIKU) {
      writeLog(req, edits(req.cwd, 8));
      return { ...report("searching"), capped: true, sessionId: "h1" };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "export const state = {}; // versioned\n");
    return report("done");
  };
  const byDefault = await runTemporal(coupledApp(), "make the store versioned", script, laya.url, {}, loadPreset("temporal-claude-full"));
  assert.equal(byDefault.state.status, "finished", byDefault.state.reason);
  assert.equal(laya.requests.length, 0, "laya-gate is off in temporal-claude-full");
  const p = loadPreset("temporal-claude-full");
  const noAddress = await runTemporal(coupledApp(), "make the store versioned", script, "", {}, { ...p, enable: [...(p.enable ?? []), "laya-gate"] });
  assert.equal(noAddress.state.status, "finished", noAddress.state.reason);
  assert.equal(laya.requests.length, 0, "laya-gate on, but no address configured");
  assert.ok(!noAddress.events.some((e) => e.type === "laya.decided"));
});

// ---------------------------------------------------------------------------
// [F146 cheap-status] [F147 temporal-green-start] [F148 baseline-env] Bad-run report 20261201-093756-42eb: Haiku wrote
// one markdown file, answered status "split" after 3 model calls, the suite was green at the start and stayed green, and
// the change was merged as passed.

/** coupledApp with a check that already passes before any change (the suite green at the start). */
function greenApp(): string {
  const dir = coupledApp();
  writeFileSync(join(dir, "check.js"), `const fs=require('fs');if(!fs.readFileSync('src/store.js','utf8').includes('Mutex')){console.error('AssertionError');process.exit(1)}`);
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "green"], { cwd: dir });
  return dir;
}

test("[F146] 20261201-093756-42eb: a probe that answers status split is never merged; Opus takes it in a clean room", async () => {
  const seen: { model?: string; doc: boolean }[] = [];
  const run = await runTemporal(greenApp(), "Build stage 1 and stage 2 of the decoupled TUI architecture: the protocol doc, the socket bridge and the Rust TUI", (req) => {
    seen.push({ model: req.model, doc: existsSync(join(req.cwd, "docs/31-ipc-protocol.md")) });
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Bash", input: { command: "sed -n 1,58p src/store.js" } }, { name: "Write", input: { file_path: join(req.cwd, "docs/31-ipc-protocol.md") } }]);
      mkdirSync(join(req.cwd, "docs"), { recursive: true });
      writeFileSync(join(req.cwd, "docs/31-ipc-protocol.md"), "# 31 IPC protocol\n\nwire version 1\n");
      return { structured: { status: "split", summary: "I froze the IPC protocol in docs/31-ipc-protocol.md; I did not build the bridge or the TUI.", notes: "well past one sitting" }, usage: { calls: 3 } };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "import { Mutex } from './mutex.js';\nexport const state = {}; // bridge\n");
    return report("built it");
  }, "", {}, loadPreset("temporal-claude-full"));
  assert.equal(run.state.baseline?.every((r) => r.status === "passed"), true, "the suite was green at the start, as in the bad run");
  assert.deepEqual(seen.map((s) => s.model), [HAIKU, OPUS], "never merged on the cheap model");
  assert.equal(seen[1]!.doc, false, "the split probe's edits were discarded");
  const refused = run.events.find((e) => e.type === "cheap.refused")!;
  assert.equal(refused.feature, "F146");
  assert.equal(refused.status, "split");
  const probe = run.events.find((e) => e.type === "agent.finished" && e.kind === "probe")!;
  assert.equal(probe.status, "split", "the agent's own status is recorded beside the tool's stop reason");
  assert.ok(!run.events.some((e) => e.type === "progress.decided"), "F143 never judged it as finished work");
  assert.equal(run.state.tasks[0]!.temporal!.action, "escalate_opus");
  assert.match(run.state.tasks[0]!.temporal!.reason ?? "", /status split/);
  assert.ok(!diffOf(run.state).includes("31-ipc-protocol"), "the doc-only change did not land");
});

test("[F147] green checks never accept a cheap change to docs alone; a change to code is still judged by F143", async () => {
  const docsOnly = await runTemporal(greenApp(), "document the store", (req) => {
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Write", input: { file_path: join(req.cwd, "STORE.md") } }]);
      writeFileSync(join(req.cwd, "STORE.md"), "# the store\n");
      return { ...report("documented it"), usage: { calls: 2 } };
    }
    writeFileSync(join(req.cwd, "src/store.js"), "import { Mutex } from './mutex.js';\nexport const state = {}; // documented\n");
    return report("done");
  }, "", {}, loadPreset("temporal-claude-full"));
  const refused = docsOnly.events.find((e) => e.type === "cheap.refused")!;
  assert.equal(refused.feature, "F147");
  assert.equal(refused.why, "green-start");
  assert.equal(docsOnly.state.tasks[0]!.temporal!.action, "escalate_opus");

  const code = await runTemporal(greenApp(), "make the store versioned", (req) => {
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Edit", input: { file_path: join(req.cwd, "src/store.js") } }]);
      writeFileSync(join(req.cwd, "src/store.js"), "import { Mutex } from './mutex.js';\nexport const state = {}; // versioned\n");
      return { ...report("versioned it"), usage: { calls: 3 } };
    }
    throw new Error("the solver should not be called");
  }, "", {}, loadPreset("temporal-claude-full"));
  assert.equal(code.state.status, "finished", code.state.reason);
  assert.ok(!code.events.some((e) => e.type === "cheap.refused"));
  assert.equal(code.state.tasks[0]!.temporal!.action, "continue_cheap");
  assert.equal(code.state.tasks[0]!.report?.status, "done", "the cheap model's answer is kept as the task's report");
});

const hasPython3 = spawnSync("python3", ["--version"]).status === 0;
test("[F148] a check that cannot run before the dependencies are installed is retried after F54 installs them", { skip: !hasPython3 }, async () => {
  const dir = repo({ "main.py": "print('ok')\n", "neuromesh.json": JSON.stringify({ checks: [{ name: "venv-check", command: "./.venv/bin/python main.py" }] }) });
  const run = await runTemporal(dir, "print ok", (req) => {
    if (req.model === HAIKU) {
      writeLog(req, [{ name: "Edit", input: { file_path: join(req.cwd, "main.py") } }]);
      writeFileSync(join(req.cwd, "main.py"), "print('ok')  # done\n");
      return { ...report("done"), usage: { calls: 2 } };
    }
    return report("done");
  }, "", {}, loadPreset("temporal-claude-full"));
  assert.equal(run.state.baseline?.find((r) => r.name === "venv-check")?.status, "passed", "retried after the .venv was made, not dropped");
  assert.ok(run.state.checks.some((c) => c.name === "venv-check"), "the check stays for the rest of the run");
  assert.ok(run.events.some((e) => e.type === "note" && e.feature === "F148"));
});
