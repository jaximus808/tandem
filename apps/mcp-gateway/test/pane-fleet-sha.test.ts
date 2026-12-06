/**
 * The hash a Fleet card shows for a completion (pane/fleet.ts `shaIn`): the
 * commit the result says landed, not the first hash-like word in its prose.
 * TDM-81's real result mentions 5c0846d before `Landed 9ea3a289a5`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fleetOf, renderFleet, shaIn } from "../src/pane/fleet.js";
import { painter } from "../src/pane/theme.js";
import { PANE_FLEET_NOW, paneFleetAgo, paneRenderState } from "./pane-fixtures.js";

/** TDM-81's result as the board holds it, trimmed in the middle (the parts around both hashes kept verbatim). */
const TDM81_RESULT = [
  "Reproduction (test/pane-held-keys.test.ts, first test): one held-back ticket under an approved epic, Waiting focused, 84x30. NONE of the three suspected cases holds on this branch, and the same test run against tdmcli-v0.3.0 (= 3.9.2 key code, unchanged since 5c0846d) gives the same: y IS handled (heldOnScreen is set, no approval row exists, so no other row holds the cursor), and the frame's footer is always its last rows.",
  "",
  "Changes:",
  "- keys.ts: y on a held-back ticket's card opens the approve confirm; a second y sends the approve intent (Y unchanged).",
  "Check: tsc --noEmit clean; tsx --test test/pane-*.test.ts 423 pass, 0 fail.",
  "",
  "Landed 9ea3a289a5 on tandem/pane-fewer-words-clearer-movement-a-side-column (6 file(s), +319 -28; tests +248 lines in 2 file(s), 1 new; check `pnpm install --frozen-lockfile && cd apps/mcp-gateway && pnpm exec tsc --noEmit && pnpm exec tsx --test test/pane-*.test.ts` passed).",
].join("\n");

/** One executor whose only ticket is done with `result`. */
function doneState(result: string) {
  const roster = { agents: [{ id: "w", name: "tdm81-worker", role: "executor", registeredAt: paneFleetAgo(20), lastActivityAt: paneFleetAgo(1) }] };
  const tasks = [
    {
      id: "t-81",
      ticketId: "TDM-81",
      state: "done",
      createdAt: paneFleetAgo(25),
      updatedAt: paneFleetAgo(1),
      claimedBy: "tdm81-worker",
      result,
      payload: { title: "A held-back ticket's card takes its listed keys", claim: { at: paneFleetAgo(10), generation: 1 } },
    },
  ];
  return paneRenderState({ working: [], fleet: fleetOf(roster, tasks, []) });
}

const cardText = (result: string) => renderFleet(doneState(result), { width: 80, now: PANE_FLEET_NOW, paint: painter(false) }).lines.join("\n");

test("Fleet card: TDM-81's result shows the landed commit 9ea3a28, not 5c0846d named earlier in its prose", () => {
  assert.equal(shaIn(TDM81_RESULT), "9ea3a28");
  const text = cardText(TDM81_RESULT);
  assert.match(text, /task_complete TDM-81/);
  assert.match(text, /9ea3a28/);
  assert.doesNotMatch(text, /5c0846d/);
});

test("Fleet card: a result of several repos shows the first landing note's commit", () => {
  assert.equal(shaIn("Fixed both, see abc1234 for the old way.\napi: Landed 1f2e3d4c5b on main (2 file(s), +3 -1).\nweb: Landed 7a8b9c0d1e on main (1 file(s), +1 -1)."), "1f2e3d4");
});

test("Fleet card: a result with no landing note keeps the first hash-like word", () => {
  assert.equal(shaIn("Done in b19f04e, follow-up in 1a2b3c4d."), "b19f04e");
  assert.equal(shaIn("Fixed. 1234567 rows read, no commit."), undefined);
  assert.equal(shaIn(undefined), undefined);
  const text = cardText("Done in b19f04e, follow-up in 1a2b3c4d.");
  assert.match(text, /b19f04e/);
  assert.doesNotMatch(text, /1a2b3c4/);
});
