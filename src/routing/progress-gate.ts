// [F143 progress-gate] Decide the temporal cascade's next step by what the cheap model has done, not by a
// prediction of what it will do.
//
// Measured on the owner's history with no model call (F142's replay, 2026-11-28; docs/30-progress-gate.md):
// on SWE-bench-Live, Haiku 5.5 runs that had not edited a file by their 8th model call (counting only non-test files: see madeEdit) resolved 1 of 18, and
// they held 7 of the 8 failures on issues Opus alone resolves; runs that had edited by then resolved 9 of 19.
// Nothing known before the run separated them (F138's facts: AUC 0.41 to 0.57), and uncalibrated Laya answered
// "will not resolve" to every run. So: no edit by the cap means the cheap model is still searching, and the
// expert takes the task in a clean room; an edit means it found where the work is, and it finishes.

import type { CheapTurn } from "./handoff.ts";
import type { GateResult } from "./laya-policy.ts";

/** The tools that change a file. A Bash command that writes one is not counted (the replay did not count it either). */
export const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;

/** The model calls the cheap model gets before the gate (Claude Code's --max-turns); the replay's best cut. */
export const PROGRESS_CAP = 8;

/** A test file by its path: a tests/ or spec/ folder, test_*, *_test.*, *.test.*, *.spec.*, conftest.py, tests.py. */
export const TEST_PATH = /(^|[\\/])(tests?|testing|spec|specs|__tests__)[\\/]|(^|[\\/])test_[^\\/]*$|_tests?\.[A-Za-z]+$|\.(test|spec)\.[A-Za-z]+$|(^|[\\/])(conftest|tests?)\.py$/;

/** [F147 temporal-green-start] A documentation file by its extension. */
export const DOC_PATH = /\.(md|markdown|rst|adoc)$/i;

/** [F147 temporal-green-start] Does this change touch code: a file that is neither documentation nor a test? */
export function changesCode(paths: string[]): boolean {
  return paths.some((p) => !DOC_PATH.test(p) && !TEST_PATH.test(p));
}

/**
 * Did any of these turns change a file other than a test through an edit tool? Writing tests or a reproduction
 * first is still searching: on SWE-bench-Live the one Opus-solvable failure that an any-edit rule kept on Haiku
 * (a2a-python-414) had edited only a test file by call 8, while every Haiku pass had edited the code. An edit with no
 * path counts (the tool did change something). In the engine, a file that existed at the base and now differs counts
 * too, whatever changed it: Sonnet (and Opus) usually edit through Bash (`python3 - <<EOF`, `sed -i`), which no tool
 * name shows. Files added since the base count only through an edit tool, so a build or test artifact is not progress.
 */
export function madeEdit(turns: Pick<CheapTurn, "tools" | "modifiedFiles">[]): boolean {
  return turns.some((t) => t.tools.some((c) => EDIT_TOOLS.test(c.name) && !(c.path && TEST_PATH.test(c.path))) || (t.modifiedFiles ?? []).some((p) => !TEST_PATH.test(p)));
}

/**
 * The gate. `finished`: the cheap turn ended on its own within the cap (its answer is in; the checks judge it).
 * Otherwise an edit keeps the work on the cheap model and no edit sends it to the expert.
 */
export function progressGate(turns: Pick<CheapTurn, "tools" | "capped" | "modifiedFiles" | "timedOut">[], tier = "the cheap model", escalateTo: "senior" | "expert" = "expert"): GateResult & { edited: boolean } {
  const edited = madeEdit(turns);
  const finished = turns.length > 0 && turns.at(-1)!.capped !== true && turns.at(-1)!.timedOut !== true;
  if (finished) return { action: "continue_cheap", reason: `${tier} finished within its first turns`, conformalAuto: false, edited };
  if (edited) return { action: "continue_cheap", reason: `${tier} has started changing files: it found where the work is, so it finishes`, conformalAuto: false, edited };
  return escalateTo === "senior"
    ? { action: "escalate_sonnet", reason: `${tier} changed no file in its first turns: it is still searching, so the senior takes it`, conformalAuto: false, edited }
    : { action: "escalate_opus", reason: `${tier} changed no file in its first turns: it is still searching, so the expert takes it`, conformalAuto: false, edited };
}
