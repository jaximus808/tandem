/**
 * `tdmcli pane`: the board and the owner's open decision questions in a
 * terminal pane.
 *
 *   tdmcli pane                  the live screen (needs a terminal)
 *   tdmcli pane --once           one plain snapshot, then exit
 *   tdmcli pane --line           one summary line (renderLine), then exit
 *   tdmcli pane --quiet          the live screen, without the bell or notifications
 *   tdmcli pane --open           open the pane beside this one (tmux or Ghostty), see open.ts
 *
 * The live screen takes the alternate screen, reads raw keys through the
 * reducer in keys.ts, and changes the moment something happens (pane/live.ts):
 * the local decision files' folder is watched, and the board is re-read when
 * the server's websocket says the canvas changed (polled every 2 seconds while
 * the socket is down, on `--interval` where the runtime has no WebSocket). It
 * redraws when the frame changed, the terminal was resized, or the slow clock
 * moved a relative time. A new state that brings a new question, a refused
 * landing or a newly stalled claim rings the bell and sends a desktop
 * notification (pane/alert.ts), and marks it "new" on screen. However it ends
 * (q, Ctrl-C, a signal, an uncaught error) it closes the socket and the
 * watcher, clears its timers, leaves the alternate screen, shows the cursor and
 * turns raw mode off.
 *
 * It is a viewer of the board: it never starts a Tandem server, and on the
 * websocket it only listens. A server that is down reads as `offline`, and the
 * screen keeps polling until it is back.
 *
 * The one thing it writes is the owner's answer to a decision question: `y`
 * or `n` on the question card, or Enter and a sentence in his own words that
 * becomes the rule's sentence, all through pane/answer.ts and so through the
 * same `answerQuestion` and terminal check as `tdmcli decisions answer`;
 * `u` undoes the last answer through `dropRule` and the same check, or the
 * last proposed rule saved or dismissed with `a` or `x` (pane/proposed.ts),
 * whichever came last. When that
 * check refuses (inside a Claude Code session), the answer keys do nothing and
 * the card says why.
 *
 * The other is an approval, in local mode only: `A` on a proposed epic or
 * ticket under "Waiting on you", then `y`, approves it through pane/approve.ts,
 * behind the same terminal check and a fresh read of /api/config. `X` on a
 * proposed epic or ticket (under "Waiting on you", on the Board, in a plan)
 * asks for the reason, states what rejecting does, and `y` rejects it through
 * pane/reject.ts, the same way.
 *
 * And in "Your rules", `x` then `y` retires the selected rule or brings back
 * the selected retired one, through pane/rules.ts (so `dropRule` or
 * `restoreRule`) and the same terminal check.
 *
 * On the Board, `i` opens a ticket in full: one read of it (state.ts
 * `loadTicket`), shown when it returns, and read again (debounced) each time
 * the board changes while it is open, so the view stays live.
 *
 * `i` on a proposed epic (its Board heading, or its row under "Waiting on
 * you") opens its plan: the list shows at once from the board state, then one
 * read of the epic and one of each of its tickets, in parallel (state.ts
 * `loadPlan`), fill in the bodies, and the owner's rules run over them (state.ts
 * `planDecisions`, local only). The plan is read again (debounced) when the
 * board changes while it is open, and its decisions recomputed from the bodies
 * held, with no request, when the rules change. `A` then `y` approves the epic
 * through the same approve.ts path as its row, and the plan then shows what the
 * server says for each ticket.
 *
 * `b` lists the boards on the server, over the whole screen: one read of
 * `GET /api/me/canvases`, the web dashboard's, as the local owner (state.ts
 * `loadBoardList`, local mode only). Enter on one switches the pane to it for
 * this run: the gateway connects to its code (state.ts `connectForSwitch`),
 * everything tied to the old board is dropped (keys.ts `switchedUi`), and the
 * feed replaces the board half and reconnects the socket (live.ts
 * `switchBoard`). The local half is not re-read and nothing rings. A board
 * opened there is recorded for this folder in folders.json (folders.ts), with
 * no question; `F` there forgets one for a folder.
 *
 * With no single board to open (none recorded for this folder, or several) the
 * pane starts at home (home.ts): the Tandem title and a short menu of this
 * folder's boards and the actions. `H` brings it up from the board. Home is
 * "no board" for following a board just recorded for this folder.
 *
 * The processes `agent_launch` started on the board (launch/spawn.ts) are read
 * from its state.json at the screen's refresh pace (each new state, and the
 * slow clock), never per frame: `createLaunchReads`. A board with no
 * state.json costs one `stat` per refresh and reads nothing. `o` on a launched
 * process reads the end of its log file, and again every second while the log
 * is open. `T` then `y` stops the process through `stopProcess`, behind the
 * terminal check.
 *
 * The board's keeper (keep.json, keep/state.ts) is read where the launches
 * are and at the same pace: `createKeepReads` (keep.ts), one `stat` on a board
 * with no keep.json. `T` then `y` on the keeper line stops the keeper through
 * `stopKeeper`, behind the same check. These two are the only signals the pane
 * ever sends, and nothing in it starts a keeper.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { answerRefusals } from "../decisions-cli.js";
import { boardsForFolder, folderChain, folderRootSync, foldersPath, forgetBoardInFolder, readFolders } from "../folders.js";
import { Gateway } from "../gateway.js";
import { VERSION } from "../server.js";
import { defaultDataDir, resolveApiUrl } from "../up.js";
import { defaultUpdateCheck } from "../update-check.js";
import { alertBytes, alertsFor, markAlerts, NO_MARKS, seenOnKey, startedBytes, type PaneMarks } from "./alert.js";
import { answerHeld, applyAnswer, describeHeld, describeOutcome, describeUndo, heldRules, matchWords, ruleScope, undoAnswer, type AnswerOutcome } from "./answer.js";
import { acceptSuggestion, describeSuggestion, dismissSuggestion, restoreSuggestion, suggestRules, type Suggestion } from "../suggest.js";
import { SUGGESTIONS_SHOWN } from "./rules.js";
import { applyProposal, applyProposalSwitch, proposedHint, undoProposal } from "./proposed.js";
import type { ProposalUndo } from "../proposals.js";
import { approveBatchFromPane, approveFromPane, approveReleases, describeApproval, describeBatch, plain, refsInWords, type BatchTicket } from "./approve.js";
import { describeRejection, reasonPromptLine, rejectBatchFromPane, rejectFromPane, rejectLeaves } from "./reject.js";
import {
  correctionCandidates,
  correctionReplay,
  correctionRule,
  describeCorrection,
  exampleCheck,
  replayLines,
  saveCorrection,
  CANDIDATES_SHOWN,
  CORRECTION_OFFER,
  offerOfBatch,
  offerOfMove,
  offerOfRejection,
  type CorrectionSource,
} from "./correction.js";
import { describeMove, moveAct, moveAsks, moveFromPane, movePickLine, noMoveSentence, notePromptLine, movesFor } from "./move.js";
import {
  approveTarget,
  behavePlanOf,
  moveTarget,
  launchTarget,
  reofferMoves,
  boardFilterOf,
  boardListViewOf,
  boardViewOf,
  docsViewOf,
  initialUi,
  withAppChart,
  openTicketId,
  numberKeys,
  planBlocks,
  planOpen,
  planTickets,
  reduceKey,
  rejectTarget,
  ruleFilterOf,
  selectedBoardRow,
  selectedRuleRow,
  selectedWaitingRule,
  shownRuleRows,
  startAtHome,
  switchedUi,
  withHomeBoards,
  withBoardFolders,
  withBoardList,
  withBoardStats,
  withViewRows,
  askSeed,
  withDocList,
  withDocTab,
  withPlanBlock,
  withSettings,
  withRepos,
  withOffer,
  askDeleteBoard,
  deletedBoardUi,
  withState,
  arrivedEpics,
  startedShown,
  type PaneIntent,
  type PaneKey,
  type PaneUi,
} from "./keys.js";
import {
  boardListHint,
  fit,
  heldEntries,
  heldTickets,
  OUTCOME_WORD,
  questionCards,
  recentEntries,
  renderBoardList,
  renderLine,
  renderPane,
  renderRuleRowView,
  ruleWords,
  startedPopup,
  overScreen,
  visibleWidth,
  type BehaveRenderView,
  type BoardEpic,
  type HeldEntry,
  type PaneLayout,
} from "./render.js";
import type { ProposalReason } from "../decisions.js";
import { findRepo, fromWords } from "../vcs.js";
import { changeRule, describeRuleChange, describeRuleSwitch, ruleKeys, ruleTarget, switchRule } from "./rules.js";
import { colorDepth, keyCaps, type Color } from "./theme.js";
import { cleanLogLines, createFleetLog, fleetEventOfMessage, FLEET_FRAME_MS, FLEET_SETTLE_MS, type FleetRenderView, type LaunchLogData } from "./fleet.js";
import { launchLogPath, launchStatePath, readLaunches, stopProcess, type Launch, type StopResult } from "../launch/spawn.js";
import { createKeepReads, isKeepPick, keepIo, stopKeeperFromPane, type PaneKeep } from "./keep.js";
import { createUsageReads, harnessLimits, readRoom, roomTexts, usageWords, type PaneLaunchUsage, type PaneRoom } from "./room.js";
import { launchUsage } from "../launch/status.js";
import { readHarnesses } from "../launch/harness.js";
import { apiHost, renderSplash, revealStepMs, splashConnecting, splashHoldMs, splashLineCount, splashWanted } from "./splash.js";
import { HOME_REVEAL_STEPS, renderHome, type HomeBoard, type HomeInfo } from "./home.js";
import { runPaneOpen, selfCommand, spawnExec } from "./open.js";
import { allLivePanes, announcePane, besideKey } from "./auto.js";
import { startWatch, type WatchData, type Watcher } from "./watch.js";
import { spawn } from "node:child_process";
import { everyBoardTicket, boardModel, sideBehaveEpic } from "./render.js";
import { createReread, planStamp, rereadWanted, ticketStamp } from "./reread.js";
import {
  describeRepoSave,
  listRepos,
  readRepoNow,
  readRepoRefs,
  renderRepos,
  reposHint,
  reposStepLines,
  runGit,
  saveRepoSetting,
  selectedRepo,
  withRepoBranches,
  withRepoNow,
  withRepoReading,
  withRepoRefs,
  withReposData,
} from "./repos.js";
import { appChartHint, chartTickets, describeSeeded, focusedEntry, loadAppChart, regionsOfText, regionsText, renderAppChart, repoRegions, seedAct, seedAppChart } from "./appview.js";
import { appView, type StoredAppChart } from "../appchart.js";
import { openChartFile, writeChartHtml } from "../charthtml.js";
import { describeNoteEdit, describeSavedNote, docsHint, editNote, keptSentence, loadDocList, loadDocTab, removeEditFile, renderDocs, saveNoteFromPane, shellEditor, type NoteToEdit } from "./docs.js";
import { composePromptLine, createTaskFromPane, describeCreated, draftText } from "./compose.js";
import {
  CREATE_POLICIES,
  describeForgotten,
  FORGET_BOARD_KEEPS,
  forgetBoardAct,
  createBoardWithPolicy,
  deleteBoardFromPane,
  deleteBoardQuestion,
  describeCreatedBoard,
  describeDeletedBoard,
  describeRenamed,
  executingRefusal,
  forgetDeletedBoard,
  boardsToCount,
  loadBoardContents,
  loadBoardStats,
  recordCreatedBoard,
  recordOpenedBoard,
  renameBoardFromPane,
  switchToCreated,
} from "./boards.js";
import {
  describePolicyChange,
  dismissOffer,
  loadSettings,
  offerFor,
  policyAct,
  policyConsequence,
  policyLabel,
  policyName,
  policyQuestion,
  policySentence,
  POLICIES,
  readPolicy,
  renderSettings,
  setPolicyFromPane,
  settingsHint,
  type ApprovalPolicy,
} from "./settings.js";
import {
  boardChanges,
  createBoardFlashes,
  createPaneFeed,
  folderFollower,
  followFolderBoards,
  fsWatch,
  paneFoldersTarget,
  paneSocketUrl,
  paneWatchTarget,
  runtimeSocket,
  withoutQuestions,
  type BoardFlash,
  type FeedWord,
  type SocketFactory,
  type WatchFactory,
} from "./live.js";
import {
  connectForSwitch,
  findCanvasCode,
  loadBoardList,
  loadPaneBoard,
  loadPaneLocal,
  loadPaneState,
  loadPlan,
  loadTicket,
  planDecisions,
  resolvePaneCodeSync,
  resolvePaneStart,
  emptyPaneBoard,
  withHeldReasons,
  withRulesHere,
  type HeldCache,
  type PaneCodeSource,
  type PaneStart,
  type PaneState,
  type PaneTicket,
  type PaneTicketError,
  type PlanDecisions,
  type PlanRead,
} from "./state.js";

type Env = Record<string, string | undefined>;

export class PaneUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaneUsageError";
  }
}

// ── flags ───────────────────────────────────────────────────────────────────

export type PaneArgs = {
  code?: string;
  /** `--dir PATH` (or `tdm PATH`): the folder the pane runs for, as if started there. Absent: the working directory. */
  dir?: string;
  /** The fallback timer, in seconds: how often the live screen re-reads what it cannot follow live. */
  interval: number;
  once: boolean;
  line: boolean;
  /** No bell and no desktop notification; the screen still marks what is new. */
  quiet: boolean;
  /** Open the pane beside this terminal (tmux, Ghostty) instead of here. */
  open: boolean;
  help: boolean;
  /** `--no-splash`: the live screen starts on the board, with no splash. Absent: the splash shows. */
  noSplash?: true;
  /** `--beside KEY`: the terminal an opener started this pane beside (auto.ts besideKey). Written to the presence file. */
  beside?: string;
};

type FlagSpec = {
  /** Placeholder for a flag that takes a value; absent for a switch. */
  value?: string;
  help: string;
  /** Set by the opener, not typed: left out of --help. */
  hidden?: true;
  set: (args: PaneArgs, value: string) => void;
};

/** Every flag `pane` takes. A new flag is a new row; anything else is a usage error. */
const FLAGS: Record<string, FlagSpec> = {
  "--code": {
    value: "CODE",
    help: "The canvas code. Default: the one in the nearest .mcp.json.",
    set: (a, v) => {
      if (!v.trim()) throw new PaneUsageError("--code needs a canvas code");
      a.code = v.trim();
    },
  },
  "--dir": {
    value: "PATH",
    help: "The folder to open the pane for, as if started there (tdm PATH does this).",
    set: (a, v) => {
      if (!v.trim()) throw new PaneUsageError("--dir needs a folder");
      a.dir = v;
    },
  },
  "--interval": {
    value: "SECONDS",
    help: "The fallback timer: re-reads anything not followed live. Default: 2.",
    set: (a, v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0.5) throw new PaneUsageError(`--interval must be a number of seconds, at least 0.5 (got "${v}")`);
      a.interval = n;
    },
  },
  "--once": { help: "Print one plain snapshot and exit. Works without a terminal.", set: (a) => (a.once = true) },
  "--line": { help: "Print one summary line and exit, for a status bar.", set: (a) => (a.line = true) },
  "--quiet": { help: "No bell and no desktop notification. New things are still marked.", set: (a) => (a.quiet = true) },
  "--no-splash": { help: "No splash or reveal at start; home still shows. So does TANDEM_PANE_SPLASH=0.", set: (a) => (a.noSplash = true) },
  "--open": {
    help: "Open the pane beside this terminal (tmux, Zellij, WezTerm, kitty, iTerm2, or Ghostty on macOS), then exit.",
    set: (a) => (a.open = true),
  },
  "--beside": {
    value: "TERMINAL",
    help: "The terminal this pane was opened beside. The opener sets it.",
    hidden: true,
    set: (a, v) => {
      if (v.trim()) a.beside = v.trim();
    },
  },
  "--help": { help: "Show this help.", set: (a) => (a.help = true) },
};
const ALIASES: Record<string, string> = { "-h": "--help" };

export function parsePaneArgs(argv: string[]): PaneArgs {
  const args: PaneArgs = { interval: 2, once: false, line: false, quiet: false, open: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const name = ALIASES[raw] ?? (eq > 0 ? raw.slice(0, eq) : raw);
    const spec = FLAGS[name];
    if (!spec) throw new PaneUsageError(raw.startsWith("-") ? `unknown flag "${raw}"` : `unexpected argument "${raw}"`);
    if (spec.value === undefined) {
      if (eq > 0) throw new PaneUsageError(`${name} takes no value`);
      spec.set(args, "");
      continue;
    }
    const value = eq > 0 ? raw.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new PaneUsageError(`${name} needs a value (${spec.value})`);
    spec.set(args, value);
  }
  if (args.once && args.line) throw new PaneUsageError("use --once or --line, not both");
  if (args.open && (args.once || args.line)) throw new PaneUsageError(`--open opens the live screen: it does not go with ${args.once ? "--once" : "--line"}`);
  return args;
}

export function paneHelp(): string {
  const rows = Object.entries(FLAGS).filter(([, spec]) => !spec.hidden).map(([name, spec]) => [`${name}${spec.value ? ` ${spec.value}` : ""}`, spec.help]);
  const w = Math.max(...rows.map(([f]) => f.length));
  return (
    `Usage: tdmcli pane [options]        (or: tdm [PATH] [options])\n` +
    `\n` +
    `The board and the open decision questions, in this terminal. Reads the\n` +
    `canvas in the nearest .mcp.json (or --code), else this folder's boards,\n` +
    `and the local decision files. tdm PATH (tdm ., tdm ~/code/shop) is\n` +
    `pane --dir PATH: the pane for that folder, as if started there.\n` +
    `It never starts the server: start it with \`tdmcli up\`.\n` +
    `\n` +
    rows.map(([f, h]) => `  ${f.padEnd(w)}  ${h}\n`).join("") +
    `\n` +
    `It changes the moment something happens: the decision files' folder is\n` +
    `watched, and the board follows the server's websocket (the header says\n` +
    `live), or is read every 2 seconds while the socket is down (polling).\n` +
    `\n` +
    `Keys: up/down (or j/k) move over the rows, and past a section's last row\n` +
    `(or first) on to the next section (or the previous one); tab and shift-tab\n` +
    `switch section too. An open ticket, an open epic and the other full views keep\n` +
    `up/down to themselves. i shows the selected row in full (esc hides it), q\n` +
    `or Ctrl-C quits.\n` +
    `Number keys jump to a section: 1 Waiting, 2 Board, 3 Behaviour, 4 Fleet,\n` +
    `5 Recent, 6 Rules, each heading showing its number. A section not on\n` +
    `screen is skipped (3 does nothing with no machine drawn); the others keep\n` +
    `their numbers. In an open epic the number keys jump to its blocks in the order\n` +
    `drawn (DECISIONS, TOUCHES, FLOW when the epic declares an order, TICKETS),\n` +
    `each head showing its number. A number keeps its own meaning on a question\n` +
    `card with several lines (it picks a line), in the policy list, a move's\n` +
    `list and home's board list; no heading shows a number then.\n` +
    `Moving is the same in every list and scrolling view (sections, the Board, a\n` +
    `ticket, an epic, the board list, home, documents, settings, the app chart, the\n` +
    `repos, a session, the rules):\n` +
    `  j/k, up/down                a row or a line\n` +
    `  gg, Home                    to the first row or the top\n` +
    `  G, End                      to the last row or the end\n` +
    `  Ctrl-d / Ctrl-u             half the rows shown\n` +
    `  Ctrl-f / Ctrl-b, PgDn/PgUp  a page\n` +
    `In a prompt letters type and these do nothing. Ctrl-d never quits.\n` +
    `A board is this folder's once it was used from here: an agent connected to\n` +
    `it or made it from this folder, or it was opened in the pane here. A folder\n` +
    `also has the boards of the folders above it, up to its workspace (the\n` +
    `nearest folder holding git repos), so a pane in ~/ws/repo has those of ~/ws.\n` +
    `Home is the start screen when there is no single board to open (none for\n` +
    `this folder, or several): the Tandem title, then this folder's boards\n` +
    `(1-5), b all boards, n a new board, r the rules, v the repos, q quit;\n` +
    `up/down and enter work too. H opens it from the board, esc or H closes it.\n` +
    `--no-splash skips its reveal, not the screen.\n` +
    `b lists the boards on this server (local mode only), grouped: this folder's,\n` +
    `used from each folder above it, used from each other folder, then the rest\n` +
    `by age (Older folded). The boards used from a folder show a bar of their\n` +
    `tickets, done of total, how many wait and the agents working (two\n` +
    `requests a board, 8 boards at most, read once\n` +
    `when the list opens). j/k move over boards and headings, enter or i on a\n` +
    `heading folds it, / filters by name, code or folder, enter opens a board\n` +
    `and records it for this folder, esc goes back. F forgets the selected board\n` +
    `for the folder it is listed under, after a y; the board itself is untouched.\n` +
    `Opening, forgetting, making or deleting a board writes folders.json.\n` +
    `N there (or n on home) makes a board: its name, Enter, then y for approve\n` +
    `by exception (agents start at once; a ticket waits only when it trips a\n` +
    `rule or names something new) or e for epic. The pane\n` +
    `switches to it and records it for this folder. R renames\n` +
    `the selected board (the new name, then Enter renames it). D deletes it, with\n` +
    `everything on it: the pane reads its contents, refuses while a ticket on\n` +
    `it is executing, and asks for its code typed out. The same checks as A.\n` +
    `d lists the board's documents: j/k move, / filters by name, enter reads\n` +
    `one (j/k scroll, g top, G end), esc goes back. They are read only while open.\n` +
    `e in a tab opens the selected note (its line marked ›) in $VISUAL, $EDITOR\n` +
    `or vi; a changed note is saved when the editor closes, unless it changed\n` +
    `on the server (the edited text is then kept in a file the footer names).\n` +
    `c shows the app chart: the board's state machines by region, the selected\n` +
    `one drawn as boxes and arrows, the open and recently finished tickets that\n` +
    `change it numbered on it and listed under it. j/k move over the machines,\n` +
    `h/l switch machine, tab moves between the machines, the tickets and the\n` +
    `diagram (j/k scroll it), enter opens a ticket in full, esc or c closes it.\n` +
    `A finished ticket that built differently from its own chart says so; f flips\n` +
    `it between the ticket's chart and the built one. M offers a legend ticket's moves.\n` +
    `o writes the chart to one HTML file and opens it. On a board with no app\n` +
    `chart yet, S lists the repo's top-level units in the editor as regions;\n` +
    `after a y it adds one task per region asking an agent for its built charts.\n` +
    `It reads the App chart tab when opened and after a board read, nothing else.\n` +
    `s shows the board's settings: its approval policy, the gate record (with\n` +
    `the server's caveat) and how many webhooks it has. Read once when opened;\n` +
    `j/k scroll, esc goes back. P there changes the approval policy: 1-4 picks\n` +
    `one, then y for strict or epic, or the policy's name typed out and Enter\n` +
    `for auto or peer. The same checks as A.\n` +
    `v shows the workspace's repos (this folder's repo, or the repos in it or in\n` +
    `the nearest folder above that holds some), with or without a board: each\n` +
    `repo's checked-out branch and a warning when work would build on the wrong\n` +
    `line; the selected repo's settings (defaults dim) and a list of Tandem's work\n` +
    `there now: ticket worktrees and the branches not merged into the base, each\n` +
    `with its commits and the command that pushes it (shown, never run). tab\n` +
    `moves between the repos, the settings and that list. Enter on a setting\n` +
    `offers its choices (a number, the branches with / to filter, or a prompt),\n` +
    `then says the change for tickets claimed from now on: y saves it to\n` +
    `repos.json, as \`tdmcli repos set\` does: from the owner's terminal only,\n` +
    `never inside a Claude Code session.\n` +
    `Git is read when the view opens, on a move to a repo not yet read, and\n` +
    `after a board read while it is open; never on a timer, never while closed.\n` +
    `A board on strict or epic shows one row under Waiting offering\n` +
    `approve by exception (auto): P switches to it after auto is typed, x hides\n` +
    `the offer for that board for good.\n` +
    `Board lists the epics with a ticket executing first, then Todos\n` +
    `(tasks for the owner, not the agents), then the other epics: proposed, ready\n` +
    `(approved, with work left), finished, rejected. An approved ticket reads\n` +
    `ready when an agent can take it now, waits on TDM-n while a ticket its\n` +
    `After: lines name is not done, blocked by TDM-n when that one never will\n` +
    `be, and todo when it is the owner's. With no ticket executing Todos\n` +
    `are first. The selection starts on the first executing ticket. Finished\n` +
    `epics fold to one line saying when each drained, with its summary.\n` +
    `The heading names the oldest open ticket.\n` +
    `i on a ticket opens it in full (j/k scroll it, esc goes back to the list);\n` +
    `i on an epic folds or unfolds it. / filters the tickets by ref, title or\n` +
    `holder while typing (enter keeps it, esc clears it).\n` +
    `Rules lists every rule, deny first, then ask, then allow, then\n` +
    `the retired ones; tab to it and the selected rule shows in full. / filters\n` +
    `the list while typing (enter keeps it, esc clears it). x retires the selected\n` +
    `rule at once, or brings a retired one back at once: x again undoes either.\n` +
    `f switches an ask or deny rule, or a proposed one under Waiting, to the\n` +
    `other at once: f again switches it back.\n` +
    `Open questions show as cards, one ticket's questions to a card; questions\n` +
    `from \`tdmcli check\` have no ticket, so one repo and branch's go on a\n` +
    `card. Left/right (or h/l) flip cards; y allows and n denies everything on\n` +
    `the card at once, or press 1-9 first to answer one line alone. u undoes the\n` +
    `last answer, the last proposed rule saved or dismissed, or the last\n` +
    `suggested rule dismissed.\n` +
    `A ticket the proposal check held back (it trips a rule or names\n` +
    `something new) is a card too, after the landing questions: TICKET\n` +
    `DECISION on its heading in place of a landing question's CODE DECISION.\n` +
    `There y asks to approve it and a second y sends it; n rejects it once a\n` +
    `reason is typed and enter pressed; neither saves a rule. Y (capital) approves it and saves an allow\n` +
    `rule for each thing that tripped, in this repo; N (capital) rejects it and\n` +
    `saves the reason as a deny rule. Y and N count the rules first and wait\n` +
    `for a y. i shows the ticket, each thing that tripped and its text.\n` +
    `Two or more held back under one epic are ONE card, for the epic: y approves\n` +
    `the epic, which releases them all, and i opens the epic; there A or X on a\n` +
    `ticket open in full answers that ticket alone.\n` +
    `Enter answers in own words instead: the typed text is the sentence an\n` +
    `agent reads when the rule refuses it. Start with yes, ok, sure, fine, allow\n` +
    `or go ahead to allow; no, nope, deny, don't, never, stop, use or instead to\n` +
    `refuse. Anything else asks once, y or n. Esc cancels and writes nothing.\n` +
    `\n` +
    `i on a proposed epic (its Board heading, or its row under Waiting)\n` +
    `opens it in full; p opens any epic in full, from its heading or one of\n` +
    `its tickets on the Board. An open epic reads top-down: the hits on a rule\n` +
    `or on the repo's detectors (DECISIONS), the packages and files it names with the\n` +
    `ones two tickets share (TOUCHES), the order its After: lines declare as\n` +
    `waves (FLOW), its progress, then the tickets, one line each. j moves from\n` +
    `the top to each of those, then over the tickets, the\n` +
    `selected one open; k goes back up. i opens a ticket, esc goes back. A\n` +
    `approves a proposed epic from there too.\n` +
    `\n` +
    `A (capital) approves the proposed epic or ticket selected under Waiting.\n` +
    `One ticket is approved at once. An epic is asked about first, since\n` +
    `it starts every ticket under it: y approves, any other key cancels. Only in local mode\n` +
    `(checked each time) and only from the owner's terminal; otherwise approve on\n` +
    `the web page. Approving an epic releases every proposed ticket under it,\n` +
    `held-back ones included. In an open epic A approves it (again, when\n` +
    `it is approved and tickets under it still wait), or the ticket open in full.\n` +
    `\n` +
    `X (capital) rejects the proposed epic or ticket selected under Waiting\n` +
    `or on the Board, or the open epic (or its ticket open in full). It asks for\n` +
    `a reason first (the agent reads it, word for word; empty does nothing).\n` +
    `Enter on the reason rejects one ticket at once. For an epic it then says\n` +
    `the effect of rejecting: y rejects, any other key cancels. Rejecting an epic\n` +
    `leaves its tickets as they are. M on it later re-proposes it. The\n` +
    `same local-mode and terminal checks as A.\n` +
    `\n` +
    `Space under Waiting picks the selected proposed ticket, or un-picks\n` +
    `it (an epic is approved alone). With tickets picked, A approves them all and\n` +
    `X rejects them all with one reason, in one request, after a y that follows\n` +
    `a line with their refs. Esc there drops every pick.\n` +
    `\n` +
    `In Rules, rules suggested from this repo are listed\n` +
    `under Suggested: a saves the selected one and x dismisses it, each at\n` +
    `once, and u puts the last dismissed one back. tdmcli rules suggest prints\n` +
    `the same list.\n` +
    `\n` +
    `Rules agents proposed (rule_propose) are rows under Waiting, counted in\n` +
    `its total, not in force. a saves the selected one at once, x dismisses it\n` +
    `at once, and u puts the last of either back. f makes a proposed ask rule\n` +
    `deny, and f again makes it ask; a then saves the verdict shown. i shows\n` +
    `one in full, these keys at the top under its verdict.\n` +
    `\n` +
    `R (capital), right after a rejection or a send-back with a reason, while\n` +
    `the footer offers it: turn the reason into a rule. Edit its sentence, pick\n` +
    `its match (a name or path the ticket names, a file its landing\n` +
    `changed, or l for a typed line pattern), d deny or a ask, h this repo\n` +
    `or e every repo; it shows the rule, whether it catches its example and the\n` +
    `recent commits it would have caught, and y saves it.\n` +
    `\n` +
    `M (capital) moves the selected ticket (on the Board, in Working or the\n` +
    `Fleet, or open in full) or epic (its Board heading, or open in full): it\n` +
    `lists the moves the server allows from its state, numbered. A ticket:\n` +
    `start or send back to proposed; mark done, mark failed or release;\n` +
    `re-queue; reopen to the queue or to proposed; re-propose. An epic: send\n` +
    `back to proposed; reopen or retire; re-propose. A number moves it at\n` +
    `once. n before the number adds a note or reason first: type it, and enter\n` +
    `moves it. Three kinds of move ask first, and y moves it: one on a ticket\n` +
    `an agent holds (it takes the work from it), one on a done ticket (its\n` +
    `result is cleared), and any move of an epic (its tickets move with it).\n` +
    `Any other key cancels. Proposed work has no move: approve or reject it.\n` +
    `The same checks as A.\n` +
    `\n` +
    `N (capital) on the Board adds a task: its title, then its body on one line\n` +
    `(enter with none goes on), then y adds it for agents (born approved, in the\n` +
    `ready queue at once) or h as a todo, which no agent takes; any other\n` +
    `key cancels, and esc cancels at every step. With the selection on or in an\n` +
    `approved epic, it goes under that epic. The same checks as A.\n` +
    `\n` +
    `w on a Fleet card opens that agent's Claude Code session in the Fleet's\n` +
    `place: one line per step, newest at the bottom, following as it goes. k/j\n` +
    `scroll, G jumps to the latest, esc goes back to the card. It is read only\n` +
    `while it is open (every 1.5 seconds), and only when the agent runs in Claude\n` +
    `Code on the machine the server runs on; otherwise it says so.\n` +
    `\n` +
    `A process agent_launch started shows in the Fleet: on its agent's card\n` +
    `(its harness, and alive or how it ended), or as a row of its own while no\n` +
    `agent is known to be it. o on one opens the end of its log, following it:\n` +
    `k/j scroll, G jumps to the latest, esc goes back. T (capital) on a live one\n` +
    `asks, then y sends it SIGTERM; any other key cancels. Nothing on the board\n` +
    `is closed for a process that ends. The same checks as A.\n` +
    `\n` +
    `A new question, a landing or a check a rule refused, or a claim\n` +
    `gone stalled rings the bell and sends a desktop notification (OSC 9), and is\n` +
    `marked new until it is seen. --quiet turns the bell and notification\n` +
    `off. In tmux the notification needs \`set -g allow-passthrough on\`; the bell\n` +
    `works anyway.\n` +
    `\n` +
    `--open is for a session-start hook. In tmux it splits the agent's pane, 38%\n` +
    `wide on the right, and does not move the focus; in Ghostty (1.3 or\n` +
    `later, macOS) it splits the terminal this session runs in (found by its\n` +
    `tty, not by which tab is in front) through AppleScript. Zellij,\n` +
    `WezTerm, kitty (with remote control on) and iTerm2 are split too, focus\n` +
    `given back. A second --open in the same tmux window or Ghostty tab does\n` +
    `nothing. Anywhere else it prints the command to run. --code, --quiet and\n` +
    `--interval carry over to the pane. It prints nothing when it worked, one\n` +
    `line on stderr when it did not, and exits 0 either way.\n` +
    `\n` +
    `The pane also opens by itself: when an agent session started in a terminal\n` +
    `connects to a board, its MCP server opens the pane on that board beside it,\n` +
    `once, and not when a pane already shows for the folder.\n` +
    `TANDEM_PANE_AUTO=0 (or false, off, no) turns that off.\n`
  );
}

// ── the gateway ─────────────────────────────────────────────────────────────

/**
 * The Gateway the pane reads through, built the way the MCP server builds its
 * own: API_URL, else the .mcp.json entry's API_URL, else the local server
 * (paneApiUrl). Two differences: no auto-start (a viewer must not start a server), and the
 * request log goes nowhere, so it never lands on the screen or in a snapshot.
 */
export function paneGateway(env: Env, cwd: string, code?: string): Gateway {
  const apiUrl = paneApiUrl(env, cwd, code);
  const webUrl = (env.PUBLIC_URL?.trim() || apiUrl).replace(/\/$/, "");
  const timeout = Number(env.REQUEST_TIMEOUT_MS);
  return new Gateway({
    apiUrl,
    webUrl,
    userToken: env.TANDEM_TOKEN?.trim() || undefined,
    // A poll every 2 seconds should not hang 15 on a server that stopped answering.
    requestTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 5000,
    log: () => {},
  });
}

/** A path with the home directory as `~`: `~/code/shop`. */
export function shortFolder(p: string, home: string = os.homedir()): string {
  return home && (p === home || p.startsWith(`${home}${path.sep}`)) ? `~${p.slice(home.length)}` : p;
}

/**
 * The server the pane talks to: API_URL, else the .mcp.json entry's API_URL,
 * else the running server `up` recorded, else 7891 (up.ts resolveApiUrl).
 */
export function paneApiUrl(env: Env, cwd: string, code?: string): string {
  const found = code ? null : findCanvasCode(cwd);
  const pinned = env.API_URL?.trim() || found?.apiUrl;
  return pinned ? pinned.replace(/\/$/, "") : resolveApiUrl(env);
}

// ── the frame ───────────────────────────────────────────────────────────────

const oneLine = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** Words over as many lines of `width` as they need; a word too long is cut. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (visibleWidth(next) <= width || !line) line = next;
    else {
      lines.push(fit(line, width));
      line = word;
    }
  }
  if (line) lines.push(fit(line, width));
  return lines;
}

/** Label/value pairs, the values wrapped beside their label. */
function fields(pairs: [string, string | undefined][], width: number): string[] {
  const kept = pairs.map(([k, v]) => [k, oneLine(v)] as const).filter(([, v]) => v);
  const w = Math.max(0, ...kept.map(([k]) => k.length));
  const room = Math.max(1, width - w - 4);
  return kept.flatMap(([k, v]) => wrap(v, room).map((l, i) => fit(`  ${i === 0 ? k.padEnd(w) : " ".repeat(w)}  ${l}`, width)));
}

/** The selected row of the focused section, every field in full. */
export function renderDetail(state: PaneState, ui: PaneUi, width: number, at?: number): string[] {
  const i = ui.selected;
  if (ui.section === "waiting") {
    // The card on screen, every question on it in full.
    const cards = questionCards(state.waitingOnYou.questions);
    const card = cards[ui.card];
    // A held-back ticket's card (after the landing questions, in one sequence): the ticket, each thing that tripped, its text.
    if (!card) return heldDetail(heldEntries(state)[ui.card - cards.length], width);
    const first = card.questions[0];
    return fields(
      [
        // A ticket card names its ticket; a card from `tdmcli check` what was checked, and has no agent's account.
        first.ticket
          ? ["Ticket", `${first.ticket.ticketId ?? first.ticket.taskId} ${first.ticket.title}`]
          : ["Checked", `${[...new Set(card.questions.map((q) => fromWords(q.from ?? {})))].join(", ")} (tdmcli check)`],
        ["Repo", `${first.repo} (${first.branch})`],
        ["Agent", first.ticket ? first.reason : undefined],
        ...card.questions.flatMap((q): [string, string | undefined][] => [
          ["Question", `${q.id}  ${q.question}`],
          // A line pattern's catch is the whole line at its place; the fragment it matched names nothing.
          q.about.source === "rule" && (q.about.kind === "lines" || q.about.kind === "blocks")
            ? ["Found", `${q.about.file}${q.about.line ? `:${q.about.line}` : ""}: ${(q.about.text ?? "").trim()}`]
            : ["Found", `${q.about.kind} ${q.about.name} in ${q.about.file}${q.about.line ? `:${q.about.line}` : ""}`],
          ["Repo has", (q.has ?? []).join(", ")],
          ["Asked", q.askedAt],
        ]),
      ],
      width
    );
  }
  if (ui.section === "working") {
    const r = state.working[i];
    if (!r) return [fit("  Nothing selected.", width)];
    return fields(
      [
        ["Ticket", `${r.ticketId ?? r.taskId} ${r.title}`],
        ["Held by", `${r.holder}${typeof r.minutesHeld === "number" ? `, ${r.minutesHeld}m` : ""}${typeof r.quietMinutes === "number" ? `, quiet ${r.quietMinutes}m` : ""}${r.slow ? ", slow" : ""}${r.stalled ? ", stalled: no heartbeat" : ""}`],
        ["Last said", r.lastProgress],
      ],
      width
    );
  }
  // The Board shows a ticket in full in place of its list: no detail under it.
  if (ui.section === "board") return [];
  if (ui.section === "rules") {
    // The rule in full, as the section shows it under the list.
    const row = shownRuleRows(ui)[i];
    if (!row) return [fit("  Nothing selected.", width)];
    const now = at ?? Date.parse(state.readAt);
    return renderRuleRowView(row, { width, ...(ui.answerBlocked ? { blocked: ui.answerBlocked } : {}), ...(Number.isFinite(now) ? { now } : {}) });
  }
  // One landing, as Recent lists them (newest first): every rule that fired on it. Or a ticket stopped for going quiet.
  const entry = recentEntries(state)[i];
  if (!entry) return [fit("  Nothing selected.", width)];
  if (entry.kind === "stopped") {
    const s = entry.stop;
    return fields(
      [
        ["Ticket", `${s.ticketId ?? s.taskId} ${s.title}`],
        ["Stopped", `by Tandem, ${s.at}: no report${s.holder ? ` from ${s.holder}` : ""} for ${s.minutes}m`],
      ],
      width
    );
  }
  const row = entry.row;
  return fields(
    [
      // A landing names its ticket; a check what it compared, on which branch.
      [row.taskId ? "Landing" : "Check", `${OUTCOME_WORD[row.outcome]}, ${row.at}`],
      row.taskId ? ["Ticket", row.ticketId ?? row.taskId] : ["Checked", `${fromWords({ kind: row.from, range: row.range })}${row.branch ? ` on ${row.branch}` : ""}`],
      ["Repo", row.repo],
      ...row.fires.map((f): [string, string] => ["Rule", `${f.verdict} ${f.ruleId}: ${ruleWords(state.rules, f.ruleId)}`]),
    ],
    width
  );
}

/**
 * `i` on a held-back card: a ticket's ref and title, its repo, each thing that
 * tripped and the ticket's text; for the card of an epic's held-back tickets,
 * the epic and each ticket with the things that tripped on it.
 */
function heldDetail(entry: HeldEntry | undefined, width: number): string[] {
  if (!entry) return [fit("  Nothing selected.", width)];
  const tripped = (r: ProposalReason): [string, string] => ["Tripped", `${r.verdict} · ${r.source === "rule" ? `rule ${r.ruleId ?? "?"}: ${r.say ?? ""}` : `${r.kind} ${r.name}`} · in: ${r.text}`];
  if (entry.kind === "epic") {
    const g = entry.group;
    return fields(
      [
        ["Epic", `${g.title} (${g.state})`],
        ["About", g.intro],
        ...g.tickets.flatMap((t): [string, string | undefined][] => [["Ticket", `${t.ref} ${t.title}`], ...(t.reasons ?? []).map(tripped)]),
      ],
      width
    );
  }
  const t = entry.ticket;
  return fields([["Ticket", `${t.ref} ${t.title}`], ["Repo", t.repo], ...(t.reasons ?? []).map(tripped), ["Text", t.body]], width);
}

/** What an owner call on its way is, in words. */
const OWNER_CALL_WORD = { approve: "an approval", reject: "a rejection", move: "a move", batch: "a batch", create: "a new task", edit: "a note's save", policy: "a policy change", board: "a board change" } as const;

/**
 * The browse hint. The answer keys are listed on the question card itself. On a narrow screen `q quit` goes first, then `H home`, then `v repos`, then `s settings`.
 * `1-6` are the sections' number keys (keys.ts numberKeys); on a card with several lines they pick a line instead, and the card says so.
 */
const KEY_HINT = "↑↓ move · tab/1-6 section · i details · b boards · d docs · c chart · s settings · v repos · H home · q quit";
/**
 * The browse hint; with `M move` after `i details` when the selected row is a ticket the server allows a move on, `w watch`
 * on a Fleet card, and `m machine` while Behaviour draws a plan (its own heading names the key too, so it goes early on a narrow screen).
 */
const keyHint = (width: number, ui?: PaneUi) => {
  let hint = ui && movable(ui) ? KEY_HINT.replace("i details", "i details · M move") : KEY_HINT;
  if (ui && numberKeys(ui) !== "sections") hint = hint.replace("tab/1-6 section", "tab section");
  const pick = ui && ui.section === "working" ? ui.fleet[ui.selected] : undefined;
  // A launched process is selected (its agent's card, or its own row): its log, and stop while it is alive.
  if (ui && pick?.launch) hint = hint.replace(" · b boards", ` · ${launchKeys(ui, pick.launch.alive)} · b boards`);
  // The keeper line: stop while the keeper is alive. Neither it nor a ticket it gave up on is an agent to watch.
  if (ui && pick?.keeper?.alive && !ui.answerBlocked) hint = hint.replace(" · b boards", " · T stop · b boards");
  if (pick && !pick.launch?.own && !isKeepPick(pick.name)) hint = hint.replace(" · b boards", " · w watch · b boards");
  if (ui && behavePlanOf(ui)) hint = hint.replace(" · b boards", " · m machine · b boards");
  for (const drop of [" · q quit", " · H home", " · v repos", " · m machine", " · s settings", " · c chart"]) if (visibleWidth(hint) > width) hint = hint.replace(drop, "");
  // With a launched process selected its keys stay on a narrow screen: the keys every section has go before them.
  if (pick?.launch || pick?.keeper) for (const drop of [" · d docs", " · b boards", " · w watch", " · tab/1-6 section"]) if (visibleWidth(hint) > width) hint = hint.replace(drop, "");
  return hint;
};
/** A launched process's keys, for a hint: `T stop` only while it is alive and where answering works. */
const launchKeys = (ui: PaneUi, alive: boolean) => `o log${alive && !ui.answerBlocked ? " · T stop" : ""}`;
/** The hint while a launched process's log is open over the Fleet. */
const launchLogHint = (ui: PaneUi) => {
  const target = launchTarget(ui);
  return `k/j scroll · G latest${target?.alive && !ui.answerBlocked ? " · T stop" : ""} · esc back · q quit`;
};
/**
 * A confirm's first line: `before`, then `quoted` in quotes, then `after`, on
 * one line. Past the width the quoted text is cut with an ellipsis, so the
 * words after it stay.
 */
function actLine(width: number, before: string, quoted = "", after = ""): string {
  const q = oneLine(quoted);
  if (!q) return fit(`${before}${after}`, width);
  const room = width - visibleWidth(before) - visibleWidth(after) - 2;
  const cut = [...q].length > room ? `${[...q].slice(0, Math.max(1, room - 1)).join("").trimEnd()}…` : q;
  return fit(`${before}"${cut}"${after}`, width);
}
/** A confirm's last line: each key with the verb of the act, in bold, then the way out. */
const keysLine = (width: number, bold: (s: string) => string, keys: string[], out = "any key cancels") => fit(`${keys.map(bold).join(" · ")} · ${out}`, width);
/** A title in a confirm's first line: cut to `max` characters with an ellipsis. */
const cutTo = (s: string | undefined, max: number) => {
  const t = [...oneLine(s)];
  return t.length > max ? `${t.slice(0, max - 1).join("").trimEnd()}…` : t.join("");
};

/** The stop footer, two lines: the process and the part of it left running, then `y`. */
function stopLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const t = ui.stopping;
  const keys = keysLine(width, bold, ["y stop"]);
  if (!t) return [keys];
  // The keeper: the signal reaches it alone. A launched process: its group too, and no ticket is closed for it.
  const asked = t.keeper ? `Stop the keeper (pid ${t.keeper.pid}). The workers it started keep running.` : `Stop ${oneLine(t.name)} and the processes it started. No ticket is closed.`;
  return [fit(asked, width), keys];
}
/** `M` has a move to offer here: a ticket is selected and its state has one. */
const movable = (ui: PaneUi) => {
  const t = moveTarget(ui);
  return !!t && movesFor(t).length > 0;
};
/** The hint while an agent's session is open over the Fleet. */
const WATCH_HINT = "k/j scroll · G latest · esc back · q quit";
/** On a suggested rule: take it or dismiss it. */
const SUGGESTED_HINT = "↑↓ move · a take it · x dismiss it · / filter · tab/1-6 section · q quit";

/**
 * The browse hint in Rules: on the selected rule, the keys its full view names
 * under the verdict line, in the same order (rules.ts `ruleKeys`): `f` with the
 * verdict it makes an ask or deny rule, then `x retire`, or `x bring back` on a
 * retired rule. No key where none acts: off in this process, or a retired rule
 * that cannot come back.
 */
function rulesHint(ui: PaneUi): string {
  const row = selectedRuleRow(ui);
  const target = row && !ui.answerBlocked ? ruleTarget(row) : undefined;
  const keys = target ? ruleKeys(target).map((k) => k.hint) : [];
  const parts = ui.ruleFilter ? ["↑↓ move", "/ edit filter", "esc all rules", ...keys] : ["↑↓ move", "/ filter", ...keys, "tab/1-6 section", "q quit"];
  return parts.join(" · ");
}

/** The footer with Behaviour focused: its machine scrolls, h/l go round the epic's machines, and p opens the epic whole. */
export const BEHAVE_HINT = "j/k scroll · h/l machine · p epic · tab/1-6 section · q quit";

/**
 * The browse hint on the Board: what `i` does to the selected row, the filter,
 * and with a ticket open, how to scroll and go back. On a narrow screen the
 * keys every section has (q, then tab) go first.
 */
export function boardHint(ui: PaneUi, width = Infinity): string {
  if (planOpen(ui)) return planHint(ui, width);
  const row = selectedBoardRow(ui);
  const filtered = !!ui.boardFilter;
  const reject = rejectTarget(ui) ? "X reject" : "";
  // A: the selected proposed ticket (a todo too), where no proposed epic covers it.
  const approve = approveTarget(ui) ? "A approve" : "";
  const moves = movable(ui) ? "M move" : "";
  const parts = ui.boardOpen
    ? ["j/k scroll", ...(approve ? [approve] : []), ...(reject ? [reject] : []), ...(moves ? [moves] : []), "esc back to the list", "tab/1-6 section", "q quit"]
    : [
        "↑↓ move",
        !row ? "" : row.kind === "ticket" ? "i open" : row.epic.state === "proposed" ? "i open" : row.folded ? "i unfold" : "i fold",
        // p: the plan of the epic in any state, from its heading or one of its tickets.
        row && (row.kind === "epic" ? row.epic.state !== "proposed" : !!row.ticket.epicId) ? "p epic" : "",
        // m: the next machine of the plan Behaviour draws under the Board.
        behavePlanOf(ui) ? "m machine" : "",
        approve,
        reject,
        moves,
        filtered ? "/ edit filter" : "/ filter",
        "N add",
        filtered ? "esc all tickets" : "tab/1-6 section",
        "q quit",
      ].filter(Boolean);
  let hint = parts.join(" · ");
  const dropped: string[] = [];
  for (const drop of ["q quit", "tab/1-6 section", "N add", "m machine", "p epic"]) {
    if (visibleWidth(hint) <= width) break;
    dropped.push(drop);
    hint = parts.filter((p) => !dropped.includes(p)).join(" · ");
  }
  return hint;
}

/**
 * The browse hint in a plan: j/k over its tickets, the number keys of its
 * blocks, `i` to open one, `A` and `X` while they work here, Esc back. With a ticket of it open: scroll, `X`
 * while that ticket is proposed, and back to the plan.
 */
export function planHint(ui: PaneUi, width = Infinity): string {
  const p = planOpen(ui);
  const reject = rejectTarget(ui) ? ["X reject"] : [];
  // The number keys of the plan's blocks (keys.ts planBlocks), as their heads show them.
  const n = p && !p.open ? planBlocks(ui).length : 0;
  const blocks = n > 1 ? `1-${n} block` : n === 1 ? "1 block" : "";
  const parts = p?.open
    ? ["j/k scroll", ...(approveTarget(ui) ? ["A approve"] : []), ...reject, ...(movable(ui) ? ["M move"] : []), "esc back to the epic", "q quit"]
    : ["j/k move", ...(blocks ? [blocks] : []), "i open", ...(approveTarget(ui) ? ["A approve"] : []), ...reject, "esc back", "q quit"];
  let hint = parts.join(" · ");
  // On a narrow screen `q quit` goes first, then the blocks' number keys.
  for (const drop of [["q quit"], ["q quit", blocks]]) if (visibleWidth(hint) > width) hint = parts.filter((x) => !drop.includes(x)).join(" · ");
  return hint;
}

/** Above the prompt for an answer in words: which first words decide it. */
const WORDS_HINT = "yes/ok/fine… allows · no/don't/use… refuses · anything else asks y or n";

/** The prompt's line: its label, the end of the text typed so far, a cursor. */
function promptLine(ui: PaneUi, width: number): string {
  const p = ui.prompt;
  if (!p) return "";
  const head = `${p.label}: `;
  // What Enter does where it is the last key: one ticket rejected, a move that does not ask, a board renamed.
  const sends =
    p.purpose.kind === "reason" && p.purpose.target.kind === "ticket" && !p.purpose.always
      ? "rejects it"
      : p.purpose.kind === "note" && !moveAsks(p.purpose.target, p.purpose.move)
        ? "moves it"
        : p.purpose.kind === "boardRename"
          ? "renames it"
          : "";
  const tail = sends
    ? `█  enter ${sends} · esc cancels`
    : p.purpose.kind === "filter"
      ? "█  enter keeps it · esc clears it"
      : p.purpose.kind === "reason" || p.purpose.kind === "batchReason" || p.purpose.kind === "note"
        ? "█  enter, then y · esc cancels"
        : p.purpose.kind === "title" || p.purpose.kind.startsWith("rule")
          ? "█  enter goes on · esc cancels"
          : p.purpose.kind === "body"
            ? "█  enter, then y or h · esc cancels"
            : "█  enter answers · esc cancels";
  const room = Math.max(1, width - head.length - tail.length);
  const text = oneLine(p.text);
  return fit(head + (text.length > room ? `…${text.slice(-(room - 1))}` : text) + tail, width);
}

/** The ask-once footer, two lines: the typed sentence in quotes, cut to the line, then the keys. */
function confirmLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  return [actLine(width, "Answer: ", ui.prompt?.text), keysLine(width, bold, ["y allow", "n refuse"], "esc cancels")];
}

/** The new-task footer, two lines: the title typed and the epic it goes under, then a key for each kind of task. */
function composeLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const keys = keysLine(width, bold, ["y add for agents", "h add as a todo"]);
  const d = ui.composing;
  if (!d) return [keys];
  return [actLine(width, "Add ", draftText(d.title), d.epic ? ` under the epic "${cutTo(d.epic.title, 24)}"` : " outside an epic"), keys];
}

/**
 * The policy footer. On the list: the policy in force, then the four, numbered,
 * one sentence each (the one in force marked `now`). Once one is picked that a
 * `y` confirms, two lines: the change, then `y`.
 */
function policyLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const c = ui.policyChange;
  if (!c) return [fit("any key closes", width)];
  if (!c.to) {
    const list = POLICIES.flatMap((p, i) => wrap(`${bold(String(i + 1))} ${policyLabel(p)}${p === c.from ? " (now)" : ""}: ${policySentence(p)}`, width).slice(0, p === "auto" ? 3 : 2));
    return [fit(`Approval policy now: ${policyName(c.from)}. Change it to:`, width), ...list, fit(`${bold("1-4 pick one")}  · another key cancels`, width)];
  }
  return [fit(policyAct(c.from, c.to), width), keysLine(width, bold, ["y change"])];
}

/** The board footer. A forget, three lines: the board and the folder, the part left alone, then `y`. A new board, two: its name, then a key for each policy it can start on. */
function boardChangeLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const c = ui.boardChange;
  if (!c) return [fit("any key closes", width)];
  if (c.kind === "forget") return [fit(forgetBoardAct(c.code, c.name, c.folder), width), fit(FORGET_BOARD_KEEPS, width), keysLine(width, bold, ["y forget"])];
  return [actLine(width, "Create the board ", plain(c.name)), keysLine(width, bold, CREATE_POLICIES.map((p) => `${p.key} ${p.words}`))];
}

/** The approve footer, two lines: the epic and the tickets it releases, or the ticket and the rules saved with it, then `y`. */
function approveLines(ui: PaneUi, width: number, bold: (s: string) => string, state: PaneState | null): string[] {
  // y on a landing card: this one landing (or check) through, and no rule.
  const once = ui.answeringOnce;
  if (once) {
    const n = once.ids.length;
    const lines = n === 1 ? "" : `, all ${n} lines`;
    const act = once.check ? `Allow the next check of ${once.ref} once${lines}.` : `Let ${once.ref} land once${lines}.`;
    return [fit(`${act} No rule is saved.`, width), keysLine(width, bold, ["y allow once"])];
  }
  const t = ui.approving;
  const keys = keysLine(width, bold, ["y approve"]);
  if (!t) return [keys];
  if (t.kind === "epic") return [actLine(width, "Approve epic ", t.title || t.id, approveReleases(t)), keys];
  // y on a held-back ticket's card: the ticket by its title, and no rule. Y: the rules it saves, counted.
  if (!ui.approvingAlways) return [actLine(width, `Approve ${t.ref} `, t.title, " into the ready queue. No rule is saved."), keys];
  return [fit(`Approve ${t.ref}${alwaysWords(state, t.id, "allow")}`, width), keys];
}

/**
 * The rules Y or N on a held-back card saves besides the approve or reject, as
 * the end of the confirm's first line: how many, of which verdict, in which
 * repo, and the things no rule can be saved for. Counted from `heldRules`, the
 * function `answerHeld` saves with. The sentences are on the card.
 */
function alwaysWords(state: PaneState | null, id: string, verdict: "allow" | "deny", say?: string): string {
  const t = state ? heldTickets(state).find((x) => x.id === id) : undefined;
  if (!t || !state) return "";
  const plan = heldRules(t, verdict, say, state.rules?.rules ?? []);
  const n = plan.rules.length;
  if (!n) return ". No rule can be saved for it here.";
  const repo = t.repo ? path.basename(t.repo) : "";
  const saved = verdict === "allow" ? `save ${n === 1 ? "an allow rule" : `${n} allow rules`}` : `save its reason as ${n === 1 ? "a deny rule" : `${n} deny rules`}`;
  return ` and ${saved} in ${repo}${plan.stuck.length ? ` (none for ${plan.stuck.join(", ")})` : ""}`;
}

/**
 * The reject footer. A ticket, two lines: the ticket and the reason typed (or,
 * from N on a held-back card, the rules its reason is saved as), then `y`. An
 * epic, three: a rejected epic leaves its tickets waiting, said on the second.
 */
function rejectLines(ui: PaneUi, width: number, bold: (s: string) => string, state: PaneState | null): string[] {
  const r = ui.rejecting;
  const keys = keysLine(width, bold, ["y reject"]);
  if (!r) return [keys];
  const t = r.target;
  if (t.kind === "epic") return [actLine(width, `Reject epic "${cutTo(t.title || t.id, 24)}", reason `, r.reason), fit(rejectLeaves(t), width), keys];
  if (r.always) return [fit(`Reject ${t.ref}${alwaysWords(state, t.id, "deny", r.reason)}`, width), keys];
  return [actLine(width, `Reject ${t.ref}, reason `, r.reason), keys];
}

/**
 * The move footer. On the list: what is being moved and its state, then each
 * move the server allows, numbered, then the keys, which say what a number
 * does here: moves it now, asks first (`then y`, for the moves `moveAsks`
 * names), or after `n` takes a note first; with no move, the reason. Each part
 * is capped and cut with an ellipsis; the last line is never cut. At the
 * question a move that asks puts, two lines: the move, the holder it is taken
 * from or the part it clears, and the note in quotes; then `y`.
 */
function moveLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const m = ui.moving;
  const cap = (lines: string[], n: number) => (lines.length > n ? [...lines.slice(0, n - 1), fit(`${lines[n - 1]} …`, width)] : lines);
  if (!m) return [fit("any key closes", width)];
  if (!m.moves.length) return [...cap(wrap(oneLine(noMoveSentence(m.target)), width), 3), fit("any key closes", width)];
  if (!m.chosen) {
    const list = m.moves.map((x, i) => `${bold(String(i + 1))} ${x.label}`).join(" · ");
    return [
      ...cap(wrap(oneLine(movePickLine(m.target)), width), 2),
      ...cap(wrap(list, width), 2),
      fit(`${bold(`${m.moves.length === 1 ? "1" : `1-${m.moves.length}`} ${m.withNote ? "then type the note" : m.moves.some((x) => moveAsks(m.target, x)) ? "then y" : "moves it now"}`)} · ${bold(m.withNote ? "n no note" : "n add a note")}  · another key cancels`, width),
    ];
  }
  // Two lines: the move, the thing that makes it one to ask about, and the note typed for it; then `y`.
  const act = moveAct(m.target, m.chosen);
  const asked = m.note ? actLine(width, `${act}, ${m.chosen.door === "board" ? "note" : "reason"} `, m.note) : fit(act, width);
  return [
    // In bold while the claim is live, since an agent may be working on it now.
    m.target.lease === "live" && m.chosen.label !== "start" ? bold(asked) : asked,
    keysLine(width, bold, [`y ${m.chosen.label === "start" ? "start" : m.chosen.label === "retire" ? "retire" : "move"}`]),
  ];
}

/** The correction a rule comes from: "the rejection of TDM-41", "sending TDM-41 back". */
function correctionWhat(s: CorrectionSource): string {
  const refs = s.items.map((i) => i.ref).join(", ");
  const what = s.kind === "epic" ? `the epic ${s.items[0]?.title ? `"${oneLine(s.items[0].title)}"` : refs}` : refs;
  return s.from === "reject" ? `the rejection of ${what}` : `sending ${what} back`;
}

/**
 * The rule form's footer, one step at a time: above the sentence's prompt,
 * what the rule is made from; at the match step, the candidates numbered and
 * `l` for a pattern; above the pattern's prompts, what each is for; deny or
 * ask; this repo or every repo; at the review, the rule in full, its example
 * check and its replay, then `y`. The last line is the keys and is never cut.
 */
function ruleFormLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const f = ui.ruleForm;
  const cancelLine = "another key cancels";
  if (!f) return [fit(cancelLine, width)];
  const cap = (lines: string[], n: number) => (lines.length > n ? [...lines.slice(0, n - 1), fit(`${lines[n - 1]} …`, width)] : lines);
  const say = cap(wrap(`Rule: "${oneLine(f.say)}"`, width), 2);
  const kind = ui.prompt?.purpose.kind;
  if (ui.mode === "prompt") {
    if (kind === "ruleSay") return cap(wrap(`A rule from ${correctionWhat(f.source)}. An agent it stops reads its sentence: edit it, then Enter.`, width), 3);
    if (kind === "rulePattern")
      return [...say, ...cap(wrap("A regular expression an added line must match, as the gate reads it: useEffect\\( matches useEffect(.", width), 2)];
    if (kind === "rulePaths")
      return [...say, ...cap(wrap(`Pattern: ${oneLine(f.pattern ?? "")}. Only in these paths, a glob like src/**/*.tsx; Enter with none: every file.`, width), 3)];
    if (kind === "ruleExample")
      return [...say, ...cap(wrap(`A line it must catch${f.paths ? ` in ${oneLine(f.paths)}` : ""}. It is not saved unless the pattern catches it.`, width), 2)];
    return [];
  }
  if (f.step === "match") {
    const cands = f.read?.candidates.slice(0, CANDIDATES_SHOWN) ?? [];
    const what = (c: (typeof cands)[number]) =>
      c.kind === "deps" ? `the dependency ${c.name}` : c.kind === "env" ? `the env var ${c.name}` : c.kind === "hosts" ? `calls to ${c.name}` : `${c.from === "landing" ? "the landed file" : "the path"} ${c.name}`;
    const list = !f.read
      ? [fit("Reading the things it names…", width)]
      : cands.length
        ? cands.map((c, i) => fit(`  ${bold(String(i + 1))} ${what(c)}`, width))
        : cap(wrap("It names no dependency, env var, host or path to match.", width), 2);
    const notes = (f.read?.notes ?? []).flatMap((n) => cap(wrap(n, width), 2));
    return [
      ...say,
      fit("Match on:", width),
      ...cap(list, CANDIDATES_SHOWN),
      fit(`  ${bold("l")} a typed line pattern`, width),
      ...notes,
      fit(`${bold(cands.length ? `1-${cands.length} or l` : "l")}  · ${cancelLine}`, width),
    ];
  }
  const matched = f.match?.kind === "lines" ? `added lines matching ${f.match.pattern}${f.match.paths ? ` in ${f.match.paths}` : ""}` : f.match ? matchWords(candidateWords(f.match.candidate)).join("; ") : "";
  const head = [...say, ...cap(wrap(`Matches: ${matched}`, width), 2)];
  if (f.step === "verdict")
    return [...head, fit(`${bold("d")} deny: refuse a landing that has it · ${bold("a")} ask: stop and ask the owner`, width), fit(`${bold("d or a")}  · ${cancelLine}`, width)];
  if (f.step === "scope")
    return [...head, fit(`${bold("h")} only in ${f.repoName ?? "this repo"} · ${bold("e")} in every repo`, width), fit(`${bold("h or e")}  · ${cancelLine}`, width)];
  // The review: the rule in full, its example check, its replay.
  const r = f.review;
  const rule = r?.rule;
  const out = [...say];
  if (!r) return [...out, fit("Checking it…", width), fit(cancelLine, width)];
  if (!rule) return [...out, ...cap(wrap(`It cannot be saved: ${oneLine(r.error ?? "unknown")}.`, width), 3), fit(`${bold("esc")} closes it`, width)];
  out.push(...cap(wrap(`${rule.verdict.toUpperCase()} ${ruleScope(rule) ? `in ${ruleScope(rule)} only` : "in every repo"} · matches ${matchWords(rule.match).join("; ")}`, width), 3));
  const ex = rule.example.file ? `${rule.example.file}: + ${rule.example.text}` : `+ ${rule.example.text}`;
  out.push(...cap(wrap(r.caught ? `Example: ${ex}  · it catches this` : `Example: ${ex}  · it does NOT catch this, so it will not be saved.`, width), 3));
  const rp = r.replay;
  if (rp && "reading" in rp) out.push(fit("Replaying it over this repo's recent commits…", width));
  else if (rp && "why" in rp) out.push(...cap(wrap(`No replay: ${oneLine(rp.why)}.`, width), 2));
  // A commit is one line, its subject cut; the count and the warning wrap.
  else if (rp) out.push(...rp.lines.flatMap((l) => (l.startsWith("  ") ? [fit(l, width)] : cap(wrap(l, width), 2))));
  out.push(fit(`${bold(r.caught ? "y saves it" : "y")}${r.caught ? "" : " gives the reason it is not saved"}  · ${cancelLine}`, width));
  return out;
}

/** A candidate's match, as matchWords reads one. */
function candidateWords(c: { kind: string; name: string }) {
  return c.kind === "deps" ? { deps: [c.name], imports: [c.name] } : c.kind === "env" ? { env: [c.name] } : c.kind === "hosts" ? { hosts: [c.name] } : { paths: [c.name] };
}

/** The line over the reason prompt for several tickets: how many, which, and who reads the reason. */
function batchReasonLine(tickets: BatchTicket[]): string {
  const n = tickets.length;
  return `Rejecting ${n === 1 ? "1 ticket" : `${n} tickets`}: ${refsInWords(tickets)}. Type one reason for all: the agents that proposed them read it, word for word.`;
}

/** The batch footer, two lines: how many tickets, their refs, and for a reject the one reason typed; then `y`. The picked rows are marked on the screen. */
function batchLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  const b = ui.batch;
  if (!b) return [fit("any key closes", width)];
  const n = b.tickets.length;
  const refs = b.tickets.length > 4 ? `${b.tickets.slice(0, 3).map((t) => t.ref).join(", ")} and ${n - 3} more` : refsInWords(b.tickets);
  const act = `${b.verb === "approve" ? "Approve" : "Reject"} ${n === 1 ? "1 ticket" : `${n} tickets`}: ${refs}`;
  return [b.verb === "reject" && b.reason ? actLine(width, `${act}, reason `, b.reason) : fit(act, width), keysLine(width, bold, [`y ${b.verb}`])];
}

/** `seed` mode, two lines: how many tasks `y` adds and the regions they are for, then `y`. */
function seedLines(ui: PaneUi, width: number, bold: (s: string) => string): string[] {
  return [fit(seedAct(ui.seeding?.regions ?? []), width), keysLine(width, bold, ["y add"])];
}

/** At most this many footer lines for what the last answer wrote; the rest are counted. */
const NOTICE_LINES = 6;

/** The notice's lines (one per rule an answer saved), each wrapped, capped with a count of the rest. */
function noticeLines(notice: string, width: number): string[] {
  const lines = notice.split("\n").flatMap((l) => wrap(oneLine(l), width));
  if (lines.length <= NOTICE_LINES) return lines;
  return [...lines.slice(0, NOTICE_LINES - 1), fit(`… ${lines.length - NOTICE_LINES + 1} more lines`, width)];
}

export type FrameOptions = {
  width: number;
  height: number;
  /** The pane's environment, for the repos view (the worktrees and check time defaults). Absent: process.env. */
  env?: Env;
  /** false: no escapes; true: the 16 basic colours; or the depth the terminal takes (theme.ts colorDepth). */
  color: Color;
  /** The live screen's look (renderPane `frames`): the header bar, a box per section, the key hint as key caps. */
  frames?: boolean;
  /** Above the hint: what the last answer (or undo) wrote, or why not. One line per rule, split on "\n". */
  notice?: string;
  /** How many rules are suggested for the repo the pane runs in: a line on home. */
  suggested?: number;
  /** What is marked "new". */
  fresh?: PaneMarks;
  /** The header's word for the board's feed. */
  feed?: "live" | "polling";
  /** What relative times are measured from (ms). Default: the state's read time. */
  now?: number;
  /** What reading the ticket open on the Board returned; absent while it is being read. */
  ticket?: PaneTicket | PaneTicketError;
  /** Filled in with what the frame drew (renderPane's PaneLayout): how far the open ticket can scroll. */
  layout?: PaneLayout;
  /** What the live screen holds for the plan in `ui.plan`: its read, its decisions, when it approved it here. */
  plan?: PlanData;
  /**
   * Behaviour, the main view's one machine of one plan: drawn when this is
   * passed (the live screen always does). `read`: what the screen holds for
   * the plan shown (`createBehaveReads`). The cycle position is `ui.behave`.
   */
  behave?: { read?: BehaveData };
  /** The Fleet's facts as the live screen has seen them (fleet.ts FleetLog), and when each arrived. The selected card comes from `ui`. */
  fleet?: Omit<FleetRenderView, "selected">;
  /** Board rows marked right now (live.ts createBoardFlashes), by ticket id. */
  flashes?: ReadonlyMap<string, BoardFlash>;
  /** What the session open in `ui.watch` holds (watch.ts); absent: none is being read. */
  watch?: WatchData;
  /** What the screen holds of the log open in `ui.launchLog` (`createLaunchReads`); absent: none is being read. */
  launchLog?: LaunchLogData;
  /** What home's bottom line says, and since when its reveal runs; absent: the version and nothing else. */
  home?: { info: HomeInfo; revealMs?: number };
  /** With no board open: the folder the pane is in, short, for the board list's header. */
  folder?: string;
};

/** What the live screen holds for an open plan. */
export type PlanData = {
  epicId: string;
  /** The epic and its tickets read whole; absent while the first read is on its way. */
  read?: PlanRead;
  /** The owner's rules over that text; absent until computed. */
  decisions?: PlanDecisions;
  /** This pane approved it: `reading` until a board read made after that is on screen, then `read`. */
  approved?: "reading" | "read";
  /** The board's app chart, read with the plan when a ticket of it carries a chart. */
  appChart?: StoredAppChart;
};

/** What the live screen holds for the plan Behaviour shows: the epic's own text and the board's app chart, as far as they were read. */
export type BehaveData = NonNullable<BehaveRenderView["read"]>;

/**
 * The reads behind Behaviour (render.ts `behaveSection`, and the side column's
 * and the strip's machine). The tickets' charts are already in the board
 * state, so only two things are read: the board's app chart (the built
 * machines, which a machine is drawn on), when a ticket of the plan shown or of `side`
 * (the epic the side column draws, render.ts `sideBehaveEpic`) carries a
 * chart; and the epic shown itself, when its own body carries one. Each is
 * read once; the app chart again when the charted tickets of either epic
 * change (another plan, a ticket changing state: the app chart may then hold
 * the chart it built), the epic again when another plan is shown or a charted
 * ticket of it changes state. The app chart is the board's, so it is kept
 * across plans until the next answer; the epic's text is not. A board with no
 * charted plan reads nothing. `onRead` is called when an answer changed the
 * data held. Never throws.
 */
export function createBehaveReads(gateway: Gateway, onRead: () => void): { sync(epic: BoardEpic | undefined, side?: BoardEpic): void; data(): BehaveData | undefined } {
  let epicKey: string | undefined;
  let chartKey: string | undefined;
  let held: BehaveData | undefined;
  const chartedOf = (e: BoardEpic | undefined) => (e ? e.tickets.filter((t) => t.charts) : []);
  return {
    data: () => held,
    sync(epic, side) {
      if (!epic) {
        epicKey = undefined;
        chartKey = undefined;
        held = undefined;
        return;
      }
      const charted = chartedOf(epic);
      const states = (ts: BoardEpic["tickets"]) => ts.map((t) => `${t.id}:${t.state}`);
      const nextEpic = [epic.id, epic.charts ?? 0, ...states(charted)].join("|");
      // The app chart serves both machines: the plan shown and the epic the side column draws, when that is another one.
      const sideCharted = side && side.id !== epic.id ? chartedOf(side) : [];
      const nextChart = charted.length || sideCharted.length ? [epic.id, ...states(charted), "|", side?.id ?? "", ...states(sideCharted)].join("|") : undefined;
      // Another plan starts with nothing of the old plan's own text; the board's app chart stays on screen until the answer.
      if (held?.epicId !== epic.id) held = { epicId: epic.id, ...(nextChart && held?.appChart ? { appChart: held.appChart } : {}) };
      else if (!nextChart && held.appChart) {
        const { appChart: _gone, ...rest } = held;
        held = rest;
      }
      if (nextChart !== chartKey) {
        chartKey = nextChart;
        const asked = nextChart;
        if (asked) {
          void loadAppChart(gateway).then((read) => {
            if (chartKey !== asked || !held || !read.ok) return;
            held = { ...held, appChart: read.chart };
            onRead();
          });
        }
      }
      if (nextEpic === epicKey) return;
      epicKey = nextEpic;
      if (epic.charts) {
        // The epic alone: no ticket of it is read (state.ts `loadPlan` with no ticket ids).
        void loadPlan(gateway, epic.id, []).then((read) => {
          // A re-read that fails keeps the last good one.
          if (epicKey !== nextEpic || !held || held.epicId !== epic.id || (!read.epic.ok && held.epic?.ok)) return;
          held = { ...held, epic: read.epic };
          onRead();
        });
      }
    },
  };
}

// ── launched processes ──────────────────────────────────────────────────────

/** Bytes of a log file read at most: its end. */
export const LAUNCH_LOG_TAIL_BYTES = 64 * 1024;
/** How often an open log is looked at again. */
export const LAUNCH_LOG_MS = 1000;
/** After a stop: when the launches are read once more, for the row that was `stopping` to say how it ended. */
const STOP_REREAD_MS = 1500;

/** The end of a log file, or why there is none. `added`: the lines ended among the bytes past `since`. */
export type LaunchLogTail = { ok: true; text: string; size: number; cut: boolean; added: number } | { ok: false; missing: boolean; error?: string };

/**
 * The end of `file`: at most `maxBytes`, read from that far before its end,
 * never the whole file. When that starts inside the file, the text starts at
 * the first whole line (`cut`). `since`: the size the file had at the last
 * read, to count the lines ended after it. Never throws.
 */
export function readLogTail(file: string, o: { maxBytes?: number; since?: number } = {}): LaunchLogTail {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - Math.max(1, Math.floor(o.maxBytes ?? LAUNCH_LOG_TAIL_BYTES)));
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    // Started inside a line (and perhaps inside a character): from the next line on. One line longer than the whole read is kept as it is.
    const firstEnd = start > 0 ? buf.subarray(0, got).indexOf(0x0a) : -1;
    const from = firstEnd >= 0 ? firstEnd + 1 : 0;
    let added = 0;
    if (o.since !== undefined) for (let i = Math.max(from, o.since - start); i < got; i++) if (buf[i] === 0x0a) added++;
    return { ok: true, text: buf.subarray(from, got).toString("utf8"), size: start + got, cut: start > 0, added };
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return { ok: false, missing, ...(missing ? {} : { error: (err as Error).message }) };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // nothing to do for a read-only descriptor
      }
    }
  }
}

/**
 * Everything the screen does with launched processes outside its own memory:
 * the reads of launch/spawn.ts's files, and the one signal. Injected, so a
 * test never reads the owner's data dir or signals a process.
 */
export type LaunchIo = {
  /** What tells the board's state.json from the one last read, without reading it (its size and change time). Undefined: the board has none. */
  stamp(code: string): string | undefined;
  /** The board's launched processes (`readLaunches`). */
  read(code: string): Launch[];
  /** One launch's log file (`launchLogPath`), or undefined when the name is not one a launch could have. */
  logPath(code: string, name: string): string | undefined;
  /** As `stamp`, for a log file. */
  logStamp(file: string): string | undefined;
  /** The end of a log file (`readLogTail`). */
  tail(file: string, since?: number): LaunchLogTail;
  /** Ask a launched process to end (`stopProcess`). */
  stop(code: string, name: string): StopResult;
};

/** The real thing: the data dir `env` names, and `stopProcess`. */
export function launchIo(env: Env): LaunchIo {
  const stampOf = (file: string | undefined) => {
    if (!file) return undefined;
    try {
      const s = fs.statSync(file);
      return `${s.size}:${s.mtimeMs}`;
    } catch {
      return undefined;
    }
  };
  return {
    stamp: (code) => stampOf(launchStatePath(code, env)),
    read: (code) => readLaunches(code, env),
    logPath: (code, name) => launchLogPath(code, name, env),
    logStamp: stampOf,
    tail: (file, since) => readLogTail(file, since === undefined ? {} : { since }),
    stop: (code, name) => stopProcess(code, name, env),
  };
}

const NO_LAUNCHES: Launch[] = [];

/**
 * What the live screen holds of the board's launched processes, and of the
 * one log open over the Fleet.
 *
 * `refresh` is called at the screen's refresh pace, not per frame. A board
 * with no state.json costs it one `stat` and nothing is read. With one, the
 * file is read (`readLaunches`, which also probes each live row's pid) when it
 * changed since the last read or a row was alive then; a file of ended rows
 * that did not change is not read again. It returns the same array while
 * nothing changed, so the caller can tell.
 *
 * The log: `openLog` reads the file's end at once; `refreshLog` reads it again
 * only when the file changed, and says how many lines were added, for a
 * scrolled-back view to stay where it was.
 */
export function createLaunchReads(io: LaunchIo): {
  refresh(code: string | undefined): Launch[];
  openLog(code: string, name: string): void;
  refreshLog(): { changed: boolean; added: number };
  closeLog(): void;
  log(): LaunchLogData | undefined;
  stop(code: string, name: string): StopResult;
} {
  let heldCode: string | undefined;
  let stamp: string | undefined;
  let held = NO_LAUNCHES;
  let log: { file?: string; stamp?: string; size?: number; data: LaunchLogData } | undefined;
  const readLog = (): { changed: boolean; added: number } => {
    if (!log?.file) return { changed: false, added: 0 };
    const now = io.logStamp(log.file);
    if (now !== undefined && now === log.stamp) return { changed: false, added: 0 };
    const base = { name: log.data.name, path: log.file };
    const tail = io.tail(log.file, log.size);
    const before = JSON.stringify(log.data);
    log.stamp = now;
    if (tail.ok) {
      log.size = tail.size;
      log.data = { ...base, lines: cleanLogLines(tail.text), ...(tail.cut ? { cut: true } : {}) };
    } else {
      log.size = undefined;
      log.data = { ...base, lines: [], ...(tail.missing ? { missing: true } : { error: tail.error ?? "it could not be read" }) };
    }
    return { changed: JSON.stringify(log.data) !== before, added: tail.ok ? tail.added : 0 };
  };
  return {
    refresh(code) {
      const now = code ? io.stamp(code) : undefined;
      if (!code || now === undefined) {
        heldCode = code;
        stamp = undefined;
        held = NO_LAUNCHES;
        return held;
      }
      if (code === heldCode && now === stamp && !held.some((l) => l.alive)) return held;
      const rows = io.read(code);
      if (code !== heldCode || JSON.stringify(rows) !== JSON.stringify(held)) held = rows.length ? rows : NO_LAUNCHES;
      heldCode = code;
      // The read writes the file when it finds a row's process gone: the stamp is the file's as it is now.
      stamp = io.stamp(code);
      return held;
    },
    openLog(code, name) {
      const file = io.logPath(code, name);
      log = { ...(file ? { file } : {}), data: { name, lines: [], ...(file ? { path: file } : { error: "this is not a launch's name" }) } };
      readLog();
    },
    refreshLog: readLog,
    closeLog() {
      log = undefined;
    },
    log: () => log?.data,
    stop: (code, name) => io.stop(code, name),
  };
}

/**
 * `T` then `y`: stop one launched process, behind the terminal check every
 * owner's act from the pane passes (`check`: why not, as `answerRefusals`
 * gives it). Returns the footer's sentence. Nothing is signalled when the
 * check refuses or no board is open.
 */
export function stopLaunchFromPane(reads: { stop(code: string, name: string): StopResult }, code: string | undefined, name: string, check: () => string[]): string {
  const refused = check();
  if (refused.length) return `Not stopped: ${refused.join(", and ")}. Stop it from a terminal.`;
  if (!code) return "Not stopped: no board is open here.";
  const out = reads.stop(code, name);
  return out.stopped ? out.detail : `Not stopped: ${out.detail}`;
}

/**
 * Exactly `height` lines for the live screen: the board, the selected row in
 * full when expanded, and a footer: the key hint, or the prompt being typed.
 */
export function renderFrame(state: PaneState | null, ui: PaneUi, opts: FrameOptions): string[] {
  const frame = frameUnder(state, ui, opts);
  // An epic that started is announced over whatever the frame shows (keys.ts startedShown).
  const started = state ? startedShown(ui) : undefined;
  if (!state || !started || opts.width <= 0 || opts.height <= 0) return frame;
  return overScreen(frame, startedPopup(state, started, { width: opts.width, height: opts.height - 1, color: opts.color }), { width: opts.width, height: opts.height });
}

/**
 * The footer of the live screen, before the frame caps it at half the screen:
 * the key hint, the prompt being typed, or the confirm open (two lines; three
 * for a forget and for an epic's rejection).
 */
export function frameFooter(state: PaneState | null, ui: PaneUi, opts: FrameOptions): string[] {
  const { width, color } = opts;
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  let footer: string[];
  if (ui.repos && ui.mode === "browse") {
    // The repos sit over everything: a choice, a prompt or the confirmation open there, else their hint.
    const hint = reposHint(ui.repos, width);
    const said = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), ...(ui.repos.said ? noticeLines(ui.repos.said, width).map(bold) : [])];
    footer = ui.repos.step ? reposStepLines(ui.repos, width, color, opts.env) : [...said, opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else if (ui.mode === "prompt") {
    const purpose = ui.prompt?.purpose;
    const above = purpose?.kind === "say" ? [fit(dim(WORDS_HINT), width)] : purpose?.kind === "reason"
          ? wrap(oneLine(`${reasonPromptLine(purpose.target)}${purpose.always ? " It is also saved as a deny rule's sentence." : ""}`), width).slice(0, 4)
          : purpose?.kind === "note"
            ? wrap(oneLine(notePromptLine(purpose.target, purpose.move)), width).slice(0, 3)
            : purpose?.kind === "batchReason"
              ? wrap(oneLine(batchReasonLine(purpose.tickets)), width).slice(0, 3)
              : purpose?.kind === "deleteCode"
                ? [...wrap(oneLine(deleteBoardQuestion(purpose.code, purpose.name, purpose.contents)), width).slice(0, 6).map(bold)]
              : purpose?.kind === "boardRename"
                ? wrap(oneLine(`Renaming "${purpose.from || purpose.code}" (${purpose.code}). Type its new name; Enter asks before anything is sent.`), width).slice(0, 2)
              : purpose?.kind === "policyName"
                ? [...wrap(oneLine(policyQuestion(purpose.from, purpose.to)), width).slice(0, 2), ...wrap(oneLine(policyConsequence(purpose.to)), width).slice(0, 7)]
              : purpose?.kind.startsWith("rule")
                ? ruleFormLines(ui, width, bold)
              : purpose?.kind === "title" || purpose?.kind === "body"
                ? [
                    ...(purpose.kind === "body" ? wrap(`Title: "${oneLine(purpose.title)}"`, width).slice(0, 2) : []),
                    ...wrap(oneLine(composePromptLine(purpose, purpose.kind)), width).slice(0, 3),
                  ]
                : [];
    footer = [...above, promptLine(ui, width)];
  } else if (ui.mode === "confirm") {
    footer = confirmLines(ui, width, bold);
  } else if (ui.mode === "approve") {
    footer = approveLines(ui, width, bold, state);
  } else if (ui.mode === "reject") {
    footer = rejectLines(ui, width, bold, state);
  } else if (ui.mode === "batch") {
    footer = batchLines(ui, width, bold);
  } else if (ui.mode === "compose") {
    footer = composeLines(ui, width, bold);
  } else if (ui.mode === "policy") {
    footer = policyLines(ui, width, bold);
  } else if (ui.mode === "board") {
    footer = boardChangeLines(ui, width, bold);
  } else if (ui.mode === "ruleForm") {
    footer = ruleFormLines(ui, width, bold);
  } else if (ui.mode === "seed") {
    footer = seedLines(ui, width, bold);
  } else if (ui.mode === "stop") {
    footer = stopLines(ui, width, bold);
  } else if (ui.mode === "move") {
    // A refused move offers the moves again: its refusal stays above the list.
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), ...moveLines(ui, width, bold)];
  } else if (ui.appChart && !ui.boards) {
    const hint = appChartHint(ui.appChart, width, focusedEntry(state, ui.appChart));
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else if (ui.docs && !ui.boards) {
    const hint = docsHint(docsViewOf(ui)!, width);
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else if (ui.settings && !ui.boards) {
    const hint = settingsHint(ui.settings, width);
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else if (ui.watch && !ui.boards) {
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(WATCH_HINT, width, color) : fit(dim(WATCH_HINT), width)];
  } else if (ui.launchLog && !ui.boards) {
    const hint = launchLogHint(ui);
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else if (ui.boards) {
    const hint = boardListHint(ui.boards, width);
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  } else {
    const proposal = selectedWaitingRule(ui);
    const hint = planOpen(ui) ? planHint(ui, width) : ui.section === "board" ? boardHint(ui, width) : ui.section === "behave" ? BEHAVE_HINT : proposal && !ui.answerBlocked ? proposedHint(proposal) : ui.section !== "rules" ? keyHint(width, ui) : selectedRuleRow(ui)?.kind === "suggested" && !ui.answerBlocked ? SUGGESTED_HINT : rulesHint(ui);
    footer = [...(opts.notice ? noticeLines(opts.notice, width).map(bold) : []), opts.frames ? keyCaps(hint, width, color) : fit(dim(hint), width)];
  }
  return footer;
}

/** The frame with no pop-up over it. */
function frameUnder(state: PaneState | null, ui: PaneUi, opts: FrameOptions): string[] {
  const { width, height, color } = opts;
  if (width <= 0 || height <= 0) return [];
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  let footer = frameFooter(state, ui, opts);
  // The footer never takes more than half the screen; its last line (the question it asks) is kept.
  if (footer.length > Math.max(1, Math.floor(height / 2))) footer = [...footer.slice(0, Math.max(0, Math.floor(height / 2) - 1)), footer[footer.length - 1]];
  const plan = planOpen(ui);
  const data = plan && opts.plan?.epicId === plan.epicId ? opts.plan : undefined;
  const numbers = numberKeys(ui);
  const pane = (h: number) =>
    state
      ? renderPane(state, {
          width,
          height: h,
          section: ui.section,
          selected: ui.selected,
          card: ui.card,
          picked: ui.picked,
          answerBlocked: ui.answerBlocked,
          marked: ui.marked,
          ...(ui.offer ? { offer: ui.offer } : {}),
          color,
          fresh: opts.fresh,
          // The card previews against the rules this same read loaded.
          rules: state.rules?.rules,
          rulesError: state.rules?.error,
          // `i` on a rule: its view at its fullest, in place under the list; on a proposed rule under Waiting, in Waiting's place.
          ruleFull: ui.expanded && (ui.section === "rules" || !!selectedWaitingRule(ui)),
          // As it is typed, in the prompt.
          ruleFilter: ruleFilterOf(ui),
          board: {
            ...boardViewOf(ui),
            filter: boardFilterOf(ui),
            ...(ui.boardOpen ? { open: { id: ui.boardOpen, scroll: ui.boardScroll, ...(opts.ticket ? { read: opts.ticket } : {}) } } : {}),
          },
          ...(plan
            ? {
                plan: {
                  epicId: plan.epicId,
                  selected: plan.selected,
                  ...(plan.at ? { at: plan.at } : {}),
                  ...(plan.into ? { into: plan.into } : {}),
                  ...(data?.read ? { read: data.read } : {}),
                  ...(data?.decisions ? { decisions: data.decisions } : {}),
                  ...(data?.approved ? { approved: data.approved } : {}),
                  ...(plan.started ? { started: true as const } : {}),
                  ...(data?.appChart ? { appChart: data.appChart } : {}),
                  ...(plan.open ? { open: { id: plan.open, scroll: ui.boardScroll, ...(opts.ticket ? { read: opts.ticket } : {}) } } : {}),
                },
              }
            : {}),
          ...(opts.behave ? { behave: { ...(ui.behave ? { at: ui.behave } : {}), ...(opts.behave.read ? { read: opts.behave.read } : {}), ...(ui.behaveScroll ? { scroll: ui.behaveScroll } : {}) } } : {}),
          ...(opts.layout ? { layout: opts.layout } : {}),
          ...(opts.fleet || ui.fleetKey ? { fleet: { ...opts.fleet, ...(ui.fleetKey ? { selected: ui.fleetKey } : {}) } } : {}),
          ...(opts.flashes ? { flashes: opts.flashes } : {}),
          ...(ui.watch && opts.watch ? { watch: { data: opts.watch, scroll: ui.watch.scroll } } : {}),
          ...(ui.launchLog && opts.launchLog?.name === ui.launchLog.name ? { launchLog: { data: opts.launchLog, scroll: ui.launchLog.scroll } } : {}),
          ...(opts.feed ? { feed: opts.feed } : {}),
          ...(opts.now !== undefined ? { now: opts.now } : {}),
          ...(opts.frames ? { frames: true } : {}),
          // The headings a number key reaches show its number.
          ...(numbers ? { numbers } : {}),
          // The strip under a view open in full goes by the terminal's rows, not the rows above the footer.
          screenRows: height,
        })
      : [fit(dim("Tandem  reading the board…"), width)];
  // The repos take the whole screen above the footer, over home and everything else.
  if (ui.repos && ui.mode === "browse") {
    const shared = { width, color, ...(opts.frames ? { frames: true } : {}), ...(opts.feed ? { feed: opts.feed } : {}), ...(opts.layout ? { layout: opts.layout } : {}), ...(opts.folder !== undefined ? { folder: opts.folder } : {}), ...(opts.env ? { env: opts.env } : {}) };
    if (height < 3) return renderRepos(state, ui.repos, { ...shared, height }).slice(0, height);
    const h = Math.max(0, height - footer.length);
    const body = renderRepos(state, ui.repos, { ...shared, height: h });
    while (body.length < h) body.push("");
    return [...body.slice(0, h), ...footer];
  }
  // Home takes the whole screen; its own bottom lines (and any notice) in browse mode, the prompt or question under it otherwise.
  if (ui.home && !ui.boards) {
    const home = {
      width,
      color,
      boards: ui.homeBoards ?? [],
      selected: ui.home.selected,
      info: opts.home?.info ?? { version: VERSION, host: "", server: "offline" as const, folder: "" },
      ...(state?.canvas?.code || state?.code ? { current: (state.canvas?.code || state.code)! } : {}),
      questions: state?.waitingOnYou.questions.length ?? 0,
      ...(opts.suggested ? { suggested: Math.min(opts.suggested, SUGGESTIONS_SHOWN) } : {}),
      ...(opts.home?.revealMs !== undefined ? { revealMs: opts.home.revealMs } : {}),
    };
    if (ui.mode === "browse") return renderHome({ ...home, height, ...(opts.notice ? { notice: noticeLines(opts.notice, width).map(bold) } : {}) });
    const h = Math.max(0, height - footer.length);
    return [...renderHome({ ...home, height: h, bottom: false }), ...footer].slice(-height);
  }
  // The app chart takes the whole screen above the footer.
  const chart = !ui.boards ? ui.appChart : undefined;
  if (chart) {
    const shared = {
      width,
      color,
      ...(opts.frames ? { frames: true } : {}),
      ...(opts.feed ? { feed: opts.feed } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      ...(opts.layout ? { layout: opts.layout } : {}),
      ...(opts.ticket ? { ticket: opts.ticket } : {}),
    };
    if (height < 3) return ui.mode === "browse" ? renderAppChart(state, chart, { ...shared, height }).slice(0, height) : footer.slice(-height);
    const h = height - footer.length;
    const body = renderAppChart(state, chart, { ...shared, height: h });
    while (body.length < h) body.push("");
    return [...body.slice(0, h), ...footer];
  }
  // The documents take the whole screen above the footer.
  const docs = !ui.boards ? docsViewOf(ui) : undefined;
  if (docs) {
    const framed = opts.frames ? { frames: true } : {};
    const shared = { width, color, ...framed, ...(opts.feed ? { feed: opts.feed } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}), ...(opts.layout ? { layout: opts.layout } : {}) };
    if (height < 3) return ui.mode === "browse" ? renderDocs(state, docs, { ...shared, height }).slice(0, height) : footer.slice(-height);
    const h = height - footer.length;
    const body = renderDocs(state, docs, { ...shared, height: h });
    while (body.length < h) body.push("");
    return [...body.slice(0, h), ...footer];
  }
  // The settings take the whole screen above the footer.
  const settings = !ui.boards ? ui.settings : undefined;
  if (settings) {
    const shared = { width, color, ...(opts.frames ? { frames: true } : {}), ...(opts.feed ? { feed: opts.feed } : {}), ...(opts.layout ? { layout: opts.layout } : {}) };
    if (height < 3) return ui.mode === "browse" ? renderSettings(state, settings, { ...shared, height }).slice(0, height) : footer.slice(-height);
    const h = height - footer.length;
    const body = renderSettings(state, settings, { ...shared, height: h });
    while (body.length < h) body.push("");
    return [...body.slice(0, h), ...footer];
  }
  // The board list takes the whole screen above the footer.
  const list = boardListViewOf(ui);
  if (list) {
    const framed = opts.frames ? { frames: true } : {};
    if (height < 3) return ui.mode === "browse" ? renderBoardList(state, list, { width, height, color, ...framed }).slice(0, height) : footer.slice(-height);
    const h = height - footer.length;
    const body = renderBoardList(state, list, { width, height: h, screen: height, color, ...framed, ...(opts.feed ? { feed: opts.feed } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}), ...(opts.folder !== undefined ? { folder: opts.folder } : {}) });
    while (body.length < h) body.push("");
    return [...body.slice(0, h), ...footer];
  }
  if (height < 3) return ui.mode === "browse" ? pane(height).slice(0, height) : footer.slice(-height);

  const room = height - footer.length;
  // A rule is already shown in full in its own section, and a proposed rule in Waiting's place: `i` there makes room for it in place.
  const detail = state && ui.expanded && ui.section !== "rules" && ui.section !== "board" && !selectedWaitingRule(ui) ? [fit(dim("─".repeat(width)), width), ...renderDetail(state, ui, width, opts.now)].slice(0, Math.floor(room / 2)) : [];
  const bodyHeight = room - detail.length;
  const body = pane(bodyHeight).slice(0, bodyHeight);
  while (body.length < bodyHeight) body.push("");
  return [...body, ...detail, ...footer];
}

// ── the live screen ─────────────────────────────────────────────────────────

/** What `terminalHandover` works on: the pane's stdin and stdout, its key handler and its own timers. */
export type HandoverIo = {
  stdin: {
    isTTY?: boolean;
    setRawMode(on: boolean): unknown;
    pause(): unknown;
    resume(): unknown;
    on(event: "keypress", fn: (str: string | undefined, key: PaneKey | undefined) => void): unknown;
    off(event: "keypress", fn: (str: string | undefined, key: PaneKey | undefined) => void): unknown;
  };
  write: (text: string) => void;
  onKey: (str: string | undefined, key: PaneKey | undefined) => void;
  /** Stop the screen's own timers (frames, re-reads, the splash). */
  stopTimers: () => void;
  /** The pane quit while the editor ran: resuming must not take the terminal back. */
  ended: () => boolean;
  /** Draw the whole screen again, at the terminal's size now. */
  redraw: () => void;
};

/**
 * Handing the terminal to another program and taking it back, in one place.
 * `suspend`: the screen's timers stop, the key reader lets go (listener off,
 * stdin paused, so the program reads the keys), raw mode off, then the main
 * screen with the cursor shown and autowrap on. `resume` undoes it in the
 * opposite order (raw mode, the alternate screen, stdin, the key reader) and
 * draws everything again, so a resize while away is picked up. Each terminal
 * call is guarded: a terminal that went away does not throw here. `resume`
 * after the pane ended does nothing.
 */
export function terminalHandover(io: HandoverIo): { suspend(): void; resume(): void } {
  const guard = (fn: () => unknown) => {
    try {
      fn();
    } catch {
      /* the terminal is gone */
    }
  };
  return {
    suspend() {
      io.stopTimers();
      io.stdin.off("keypress", io.onKey);
      io.stdin.pause();
      guard(() => io.stdin.isTTY && io.stdin.setRawMode(false));
      guard(() => io.write(LEAVE_SCREEN));
    },
    resume() {
      if (io.ended()) return;
      guard(() => io.stdin.isTTY && io.stdin.setRawMode(true));
      guard(() => io.write(ENTER_SCREEN));
      io.stdin.resume();
      io.stdin.on("keypress", io.onKey);
      io.redraw();
    },
  };
}

const CSI = "\x1b[";

/**
 * Each line of a frame as the bytes that put it on its row: the cursor to the
 * row's first column, the line, the style reset, and an erase of the rest of
 * the row only when the line is narrower than the screen. A line that fills
 * the row ends with the cursor on its last column, and an erase from there
 * (`CSI K` erases the cursor's own cell) would wipe that last character: a
 * box's right corner and right border, the header's last column.
 */
export function frameRows(lines: string[], width: number): string[] {
  return lines.map((l, i) => `${CSI}${i + 1};1H${l}${CSI}0m${visibleWidth(l) < width ? `${CSI}K` : ""}`);
}

const ENTER_SCREEN = `${CSI}?1049h${CSI}?25l${CSI}?7l${CSI}2J`; // alternate screen, hide cursor, no autowrap, clear
const LEAVE_SCREEN = `${CSI}0m${CSI}?7h${CSI}?25h${CSI}?1049l`; // reset style, autowrap, show cursor, main screen
const SYNC_ON = `${CSI}?2026h`; // synchronized output: ignored by terminals without it
const SYNC_OFF = `${CSI}?2026l`;

export type LiveOptions = {
  env: Env;
  cwd: string;
  code?: string;
  intervalMs: number;
  quiet: boolean;
  gateway: Gateway;
  apiUrl: string;
  /** Which board it opens on (resolvePaneStart). Absent: `code`, or the nearest `.mcp.json`'s, as before. */
  start?: PaneStart;
  /** The folder watcher and the socket. Defaults: `fs.watch`, and the runtime's WebSocket (none before Node 22). */
  watch?: WatchFactory | null;
  socket?: SocketFactory | null;
  /** Show the splash (splash.ts) until the first read is in. Default false. */
  splash?: boolean;
};

const SIGNAL_EXIT: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** How long the board must stay still before the open ticket is read again. */
const TICKET_REREAD_MS = 300;

function runLive(opts: LiveOptions): Promise<number> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  // The depth the terminal takes: truecolor, 256 or the 16 basic colours, none for NO_COLOR.
  const color: Color = colorDepth(opts.env, true);

  // The terminal check `decisions answer` makes, asked once for the footer and
  // again by applyAnswer before every write.
  const blocked = answerRefusals();
  const start = opts.start;
  /** The boards used from this folder (folders.json), newest first: marked in the board list, which `a` narrows to them. */
  let folderCodes = (start?.folderBoards ?? []).map((b) => b.code.toUpperCase());
  let ui: PaneUi = initialUi({ answerBlocked: blocked.length ? blocked.join(", and ") : undefined });
  // No board passed and none or several for this folder: the pane opens at home, which lists this folder's boards.
  const homeBoardsOf = (boards: { code: string; name: string }[]): HomeBoard[] => boards.map((b) => ({ code: b.code.toUpperCase(), name: b.name }));
  ui = start && start.kind !== "board" ? startAtHome(ui, homeBoardsOf(start.folderBoards)) : withHomeBoards(ui, homeBoardsOf(start?.folderBoards ?? []));
  /** Whether the server answered the last board list read (home's bottom line, with no board on screen). */
  let listServer: HomeInfo["server"] = start?.kind === "list" ? "live" : start?.kind === "none" && start.answered ? "not local" : "offline";
  /** Home's reveal at start (not with --no-splash): when it started, and the timer of its next step. */
  let homeReveal: { at: number; timer?: ReturnType<typeof setTimeout> } | undefined = opts.splash && ui.home ? { at: Date.now() } : undefined;
  const endHomeReveal = () => {
    if (homeReveal?.timer) clearTimeout(homeReveal.timer);
    homeReveal = undefined;
  };
  let state: PaneState | null = null;
  /**
   * The tdmcli running is behind npm's (update-check.ts): the cached answer
   * only, read when a frame is drawn; a day-old answer is asked again in the
   * background, and a changed answer draws again.
   */
  const updates = defaultUpdateCheck({ version: VERSION, env: opts.env, dataDir: defaultDataDir(opts.env), onChange: () => draw() });
  let lastFrame = "";
  /** The rows last written, to write only the rows that changed. */
  let lastRows: string[] = [];
  /** The Fleet's facts: from each board read and from the socket, with when each reached the screen. */
  const fleetLog = createFleetLog();
  /** The Board's rows marked for a moment: from each read's changes and from the socket's facts. */
  const boardFlashes = createBoardFlashes(FLEET_SETTLE_MS);
  /**
   * The screen's one frame timer: the Fleet's next animation frame (a spinner,
   * a line settling) and a Board row settling, 125 ms; else the activity
   * strip's next bucket. None while nothing moves.
   */
  let fleetTimer: ReturnType<typeof setTimeout> | undefined;
  /** When `fleetTimer` fires (ms). */
  let fleetDue = 0;
  /** The board's feed, for the header. */
  let feedWord: FeedWord = "polling";
  /** What the last answer or undo wrote, until the next key. At start: why this folder's board did not open. */
  let notice: string | undefined = start && start.kind !== "board" ? start.why : undefined;
  /** The footer that offers `R` (a rule from a correction): the offer goes when the footer changes. */
  let offerNotice: string | undefined;
  /** Rules suggested from what the repo the pane runs in already has (suggest.ts): worked out on each read of the local files. */
  let suggestions: Suggestion[] = [];
  const refreshSuggestions = (rules: PaneState["rules"] | undefined) => {
    if (!repoRoot || rules?.error) {
      suggestions = [];
      return;
    }
    suggestions = suggestRules(repoRoot, { env: opts.env, ...(rules ? { rules: rules.rules } : {}) });
  };
  const withSuggestions = (s: PaneState): PaneState => {
    refreshSuggestions(s.rules);
    return { ...s, suggestions };
  };
  /** The newest act of this run that `u` undoes: an answer that wrote a rule, a proposed rule saved or dismissed, or a suggested rule dismissed (in the repo `root`). */
  let lastAct: { answer: AnswerOutcome } | { proposal: ProposalUndo } | { suggestion: Suggestion; root: string } | undefined;
  /** What is marked "new" on screen, until the owner has seen it. */
  let marks: PaneMarks = NO_MARKS;
  let ended = false;
  /** An approval, a rejection, a move or a new task is on its way: a second one waits for it. */
  let ownerCall: keyof typeof OWNER_CALL_WORD | undefined;
  /** The ticket open on the Board and what its last read returned (absent: the first read is on its way). */
  let opened: { id: string; read?: PaneTicket | PaneTicketError } | undefined;
  /** The debounced re-read of the open ticket after a board change. */
  /** The plan open in `ui.plan` and what the screen holds for it. */
  let plan: PlanData | undefined;
  /** What Behaviour holds for the plan it shows; its reads follow the plan from `draw` (assigned once `draw` exists). */
  let behaveReads: ReturnType<typeof createBehaveReads> | undefined;
  /** The session open in `ui.watch` and its read loop: it runs only while the watch is open. */
  let watcher: { name: string; loop: Watcher } | undefined;
  /** The board's launched processes and the log open in `ui.launchLog` (`createLaunchReads`). */
  const launches = createLaunchReads(launchIo(opts.env));
  /** The board's keeper, read where the launches are (keep.ts `createKeepReads`), and the one the state on screen was given. */
  const keeps = createKeepReads(keepIo(opts.env));
  let keepHeld: PaneKeep | undefined;
  /** The launches' usage (room.ts) and the machine's room, as the state on screen was given them. */
  const usageReads = createUsageReads();
  let usageHeld: Record<string, PaneLaunchUsage> | undefined;
  let roomHeld: PaneRoom | undefined;
  /** Their words as the screen draws them, to tell a change from the same numbers read again. */
  let runtimeSaid = "";
  /** The launches the state on screen was given: `launches.refresh` returns the same array while nothing changed. */
  let launchRows: Launch[] | undefined;
  /** The open log's read loop: it runs only while the log is open. */
  let launchLogTimer: ReturnType<typeof setInterval> | undefined;
  /** The one read of the launches a moment after a stop. */
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** The debounced re-read of the open plan after a board change. */
  let planTimer: ReturnType<typeof setTimeout> | undefined;
  /** The rules the plan's decisions were last computed with: a change recomputes them. */
  let planRulesKey = "";
  /** When the plan's epic was approved from here (ms): a board read started before it does not count as the server's answer. */
  let approvedAt = 0;
  /** The board the feed reads: `--code` (or none, for the folder's) until a switch names another. */
  let boardCode = start?.kind === "board" ? start.code : opts.code;
  /** Where `boardCode` came from, for the header. */
  let boardSource: PaneCodeSource | undefined = start?.kind === "board" ? start.codeSource : undefined;
  /** The board recorded for this folder: marked in the board list. */
  const folderCode = findCanvasCode(opts.cwd)?.code;
  /** The folders whose boards are this folder's (folders.ts folderChain): the one a board opened here is recorded for (the repo's main checkout, else this folder), then those above it up to its workspace. */
  const chain = folderChain(opts.cwd);
  /** The first of them, short: This folder's heading, and what home names. */
  const boardFolder = shortFolder(chain[0]);
  /** The rest, short, nearest first: their Used from groups come right after This folder. */
  const nearby = chain.slice(1).map((d) => shortFolder(d));
  /** Counts the board list's reads: only the newest one's answer is shown. */
  let listReads = 0;
  /** The owner's editor has the terminal (`e` on a note): nothing is drawn, rung or read for the screen until it returns. */
  let suspended = false;
  /** A Ctrl-C typed in the editor may reach the pane as SIGINT just after it returns: until then it is not a quit. */
  let sigintQuietUntil = 0;
  /** The note `e` edits: the selected one in the frame on screen. */
  let shownNoteId: string | undefined;
  /** Counts the reads of the documents' list: only the newest one's answer is shown. */
  let docListReads = 0;
  /** The board on screen was deleted from the pane: nothing is read for it until another is picked. */
  let boardGone = false;
  /** Bumped by each settings read and by a switch: an answer for an older one is dropped. */
  let settingsReads = 0;
  /** Bumped when the repos view opens and when it closes: a git read for an older opening is dropped. */
  let reposOpen = 0;
  /** The debounced re-read of the selected repo after a board read, while the repos are open. */
  let reposTimer: ReturnType<typeof setTimeout> | undefined;
  /** The main checkout of the folder the pane runs in, for the held-back tickets' reasons; undefined outside a repo, or until it is known. */
  let repoRoot: string | undefined;
  /** The held-back tickets' reasons, per ticket, with the text and rules they were worked out from. */
  const heldCache: HeldCache = new Map();
  /** The debounced re-read of the open document tab after a board read. */
  let docTimer: ReturnType<typeof setTimeout> | undefined;
  /** The debounced re-read of the app chart tab after a board read, while the chart is open. */
  let appTimer: ReturnType<typeof setTimeout> | undefined;
  /** Counts the reads of the app chart tab: only the newest one's answer is shown. */
  let appReads = 0;
  /** A switch is on its way (connecting): a second one waits for it. */
  let switching = false;
  /** The splash, while it holds the screen: when it started, and the timer of its next reveal step. */
  // Not when the pane opens at home: home is the intro then.
  let splash: { at: number; timer?: ReturnType<typeof setTimeout> } | undefined = opts.splash && !ui.home ? { at: Date.now() } : undefined;
  const splashLine = splashConnecting(opts.apiUrl, start?.kind === "board" ? { kind: "board", code: start.code } : start ? { kind: start.kind } : undefined, opts.code);
  /** The splash ends: the first read is in, a key skipped it, or the pane quits. Its timer goes with it. */
  const endSplash = () => {
    if (!splash) return;
    if (splash.timer) clearTimeout(splash.timer);
    splash = undefined;
    lastFrame = "";
  };

  /** Home's bottom line: the version, the server and whether it answered, the folder. With a board on screen, its read says; else the last list read. */
  const homeInfo = (): HomeInfo => {
    const onBoard = !!(state?.canvas?.code || state?.code) && !state?.reading;
    const update = updates?.note();
    return { version: VERSION, ...(update ? { latest: update.latest } : {}), host: apiHost(opts.apiUrl), server: onBoard ? (state?.offline ? "offline" : "live") : listServer, folder: shortFolder(opts.cwd), boardFolder };
  };

  // Anything else written to stderr while the screen is up (a runtime warning,
  // say) would land on top of it: hold it, and print it after leaving.
  const realStderrWrite = process.stderr.write;
  const held: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (held.length < 200) held.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    const cb = rest.find((x) => typeof x === "function") as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof process.stderr.write;

  let restored = false;
  /** Put the terminal back. Idempotent, and safe on a terminal that is gone. */
  const restore = () => {
    if (restored) return;
    restored = true;
    try {
      if (stdin.isTTY) stdin.setRawMode(false);
    } catch {
      /* the terminal is gone */
    }
    try {
      stdout.write(LEAVE_SCREEN);
    } catch {
      /* the terminal is gone */
    }
    process.stderr.write = realStderrWrite;
    if (held.length) {
      try {
        process.stderr.write(held.join(""));
      } catch {
        /* nowhere to say it */
      }
    }
  };

  /**
   * One frame on the screen, written only when it changed, and then only the
   * rows that changed: a Fleet frame (a spinner, a line settling) rewrites the
   * card rows alone. After a reset (`lastFrame` emptied) every row is written.
   */
  const writeFrame = (lines: string[]) => {
    const rows = frameRows(lines, stdout.columns || 80);
    const frame = rows.join("");
    if (frame === lastFrame) return;
    const whole = lastFrame === "" || rows.length !== lastRows.length;
    lastFrame = frame;
    const out = whole ? frame : rows.filter((r, i) => r !== lastRows[i]).join("");
    lastRows = rows;
    stdout.write(SYNC_ON + out + SYNC_OFF);
  };

  /** The splash's frame, then the next step of its reveal; it ends the moment the first read is in. */
  const drawSplash = (): boolean => {
    if (!splash) return false;
    const width = stdout.columns || 80;
    const height = stdout.rows || 24;
    const elapsedMs = Date.now() - splash.at;
    const hold = splashHoldMs({ elapsedMs, firstRead: state !== null, lines: splashLineCount({ width, height }) });
    if (hold === 0) {
      endSplash();
      return false;
    }
    writeFrame(renderSplash({ width, height, color, version: VERSION, connecting: splashLine, elapsedMs }));
    if (splash.timer) clearTimeout(splash.timer);
    // No timer once it is all revealed: the first read (or a key) ends it.
    splash.timer = Number.isFinite(hold)
      ? setTimeout(() => {
          if (splash) splash.timer = undefined;
          draw();
        }, hold)
      : undefined;
    return true;
  };

  const draw = () => {
    if (ended || suspended) return;
    // The offer to make a rule from a correction lives as long as the footer that made it.
    if (ui.ruleOffer && notice !== offerNotice) ui = { ...ui, ruleOffer: undefined };
    if (drawSplash()) return;
    // Home's reveal: a step at a time over at most 600 ms, then no timer. Closing home ends it.
    if (homeReveal && !ui.home) endHomeReveal();
    let revealMs: number | undefined;
    if (homeReveal) {
      revealMs = Date.now() - homeReveal.at;
      const step = revealStepMs(revealMs, HOME_REVEAL_STEPS);
      if (homeReveal.timer) clearTimeout(homeReveal.timer);
      if (Number.isFinite(step))
        homeReveal.timer = setTimeout(() => {
          if (homeReveal) homeReveal.timer = undefined;
          draw();
        }, step);
      else endHomeReveal();
    }
    // Behaviour's plan follows the selection and the board: whatever changed either ends in a draw, so its reads start here.
    behaveReads ??= createBehaveReads(opts.gateway, () => draw());
    behaveReads.sync(state ? behavePlanOf(ui) : undefined, state ? sideBehaveEpic(state) : undefined);
    const behaveRead = behaveReads.data();
    const layout: PaneLayout = {};
    // The top line ends `tdmcli 0.5.4 · 0.5.5 on npm` while the tdmcli running is behind npm's.
    const update = updates?.note();
    const lines = renderFrame(state && update ? { ...state, update } : state, ui, {
      width: stdout.columns || 80,
      height: stdout.rows || 24,
      color,
      env: opts.env,
      frames: true,
      notice,
      suggested: suggestions.length,
      fresh: marks,
      feed: feedWord,
      // Relative times advance with the clock, not only with a new state.
      now: Date.now(),
      ...(opened?.read && opened.id === openTicketId(ui) ? { ticket: opened.read } : {}),
      ...(plan && plan.epicId === ui.plan?.epicId ? { plan } : {}),
      behave: behaveRead ? { read: behaveRead } : {},
      ...(watcher && ui.watch?.agent.name === watcher.name ? { watch: watcher.loop.data() } : {}),
      ...(ui.launchLog && launches.log() ? { launchLog: launches.log() } : {}),
      fleet: { events: fleetLog.events(), arrivals: fleetLog.arrivals() },
      flashes: boardFlashes.current(Date.now()),
      layout,
      ...(ui.home ? { home: { info: homeInfo(), ...(revealMs !== undefined ? { revealMs } : {}) } } : {}),
      // No board open: the board list's header names the folder the pane is in.
      ...(boardCode === undefined || boardGone ? { folder: shortFolder(opts.cwd) } : {}),
    });
    // A spinner on screen, a line or a row settling: one more frame soon, 8 a second at most. Else the
    // activity strip's next bucket, while it shows anything. Nothing moving: no timer.
    const wait = layout.fleetTick ? FLEET_FRAME_MS : layout.wakeInMs;
    if (wait !== undefined && (!fleetTimer || Date.now() + wait < fleetDue)) {
      if (fleetTimer) clearTimeout(fleetTimer);
      fleetDue = Date.now() + wait;
      fleetTimer = setTimeout(() => {
        fleetTimer = undefined;
        draw();
      }, wait);
    }
    // j past the end of an open ticket drew its last line: keep the scroll there, so k scrolls back at once.
    if (layout.ticketScrollMax !== undefined && ui.boardScroll > layout.ticketScrollMax) ui = { ...ui, boardScroll: layout.ticketScrollMax };
    // The same for Behaviour's machine while it has the focus.
    if (layout.behaveScrollMax !== undefined && (ui.behaveScroll ?? 0) > layout.behaveScrollMax) ui = { ...ui, behaveScroll: layout.behaveScrollMax || undefined };
    shownNoteId = layout.docNoteId;
    // The same for a document scrolled past its last note (G, or j at the end).
    if (ui.docs?.open && layout.docScrollMax !== undefined && ui.docs.open.scroll > layout.docScrollMax) ui = { ...ui, docs: { ...ui.docs, open: { ...ui.docs.open, scroll: layout.docScrollMax } } };
    // The same for the app chart's diagram, or a ticket opened from its legend.
    if (ui.appChart && layout.appScrollMax !== undefined) {
      const v = ui.appChart;
      if (v.open && v.open.scroll > layout.appScrollMax) ui = { ...ui, appChart: { ...v, open: { ...v.open, scroll: layout.appScrollMax } } };
      else if (!v.open && v.scroll > layout.appScrollMax) ui = { ...ui, appChart: { ...v, scroll: layout.appScrollMax } };
    }
    // The same for what a repo has now, scrolled past its end.
    if (ui.repos && layout.reposScrollMax !== undefined && ui.repos.scroll > layout.reposScrollMax) {
      const max = layout.reposScrollMax;
      ui = withRepos(ui, (v) => ({ ...v, scroll: max }));
    }
    // The same for the settings scrolled past their last line.
    if (ui.settings && layout.settingsScrollMax !== undefined && ui.settings.scroll > layout.settingsScrollMax) ui = { ...ui, settings: { ...ui.settings, scroll: layout.settingsScrollMax } };
    // A plan at a landmark: whether its block goes on below the view, so j scrolls through it first.
    if (ui.plan) ui = withPlanBlock(ui, layout.planBlock);
    // The same for a session scrolled back past its oldest line.
    if (ui.watch && layout.watchScrollMax !== undefined && ui.watch.scroll > layout.watchScrollMax) ui = { ...ui, watch: { ...ui.watch, scroll: layout.watchScrollMax } };
    // The same for a launched process's log.
    if (ui.launchLog && layout.launchLogScrollMax !== undefined && ui.launchLog.scroll > layout.launchLogScrollMax) ui = { ...ui, launchLog: { ...ui.launchLog, scroll: layout.launchLogScrollMax } };
    writeFrame(lines);
  };

  /**
   * Read the open ticket (again). A re-read that fails keeps the last good
   * read on screen; a first read that fails shows why. An answer for a ticket
   * that is no longer open is dropped.
   */
  const readTicket = (id: string) => {
    void loadTicket(opts.gateway, id).then((read) => {
      if (ended || opened?.id !== id) return;
      if (read.ok || !opened.read?.ok) opened = { id, read };
      draw();
    });
  };
  /** The open ticket read again after a board read that shows it was written (reread.ts): only while it is still the one open. */
  const ticketReread = createReread({
    read: (id) => {
      if (opened?.id === id && openTicketId(ui) === id) readTicket(id);
    },
    delayMs: TICKET_REREAD_MS,
  });

  /** The documents are read with the canvas token, as the board is: nothing to read with no board on screen. */
  const docGet = (path: string) => {
    if (!(state?.canvas?.code || state?.code)) return Promise.reject(new Error("no board is open here"));
    return opts.gateway.get(path);
  };

  /** Read the open document tab (again). A re-read that fails keeps the last good one; an answer for a tab no longer open is dropped. */
  const readDoc = (id: string) => {
    void loadDocTab(docGet, id).then((read) => {
      if (ended || ui.docs?.open?.id !== id) return;
      ui = withDocTab(ui, id, read);
      draw();
    });
  };

  /** The full git read of one repo of the repos view (repos.ts readRepoNow); its answer fills the view if it is still open. `refs`: its row's read too, from the same answer. */
  const readRepo = (root: string, refs = false) => {
    const n = reposOpen;
    const e = ui.repos?.data?.entries.find((x) => x.repo.mainRoot === root);
    if (!e) return;
    ui = withRepos(ui, (v) => withRepoReading(v, root));
    void readRepoNow(e, opts.env, runGit).then((now) => {
      if (ended || n !== reposOpen) return;
      ui = withRepos(ui, (v) => withRepoNow(v, root, now));
      if (refs && !("error" in now)) ui = withRepos(ui, (v) => withRepoRefs(v, root, now.refs));
      draw();
    });
  };

  /** Read the app chart tab (one request); its answer fills the chart if it is still open. With no board on screen, nothing is read. */
  const readAppChartTab = () => {
    const n = ++appReads;
    if (!(state?.canvas?.code || state?.code)) {
      ui = withAppChart(ui, { ok: false, why: "no board is open here; b lists the boards" }, Date.now());
      return;
    }
    void loadAppChart(opts.gateway).then((read) => {
      if (ended || n !== appReads || !ui.appChart) return;
      ui = withAppChart(ui, read, Date.now());
      draw();
    });
  };

  /** The session's read loop stops the moment its watch is gone (closed, a switch, quitting). */
  const syncWatch = () => {
    if (watcher && ui.watch?.agent.name !== watcher.name) {
      watcher.loop.stop();
      watcher = undefined;
    }
  };

  /** Start reading the session just opened: tail, then follow. New lines keep a scrolled-back view where it was. */
  const openWatcher = (agent: NonNullable<PaneUi["watch"]>["agent"]) => {
    watcher?.loop.stop();
    const name = agent.name;
    const loop = startWatch({
      agent,
      get: (path) => opts.gateway.get(path),
      onChange: (appended) => {
        if (ended || watcher?.loop !== loop) return;
        if (appended && ui.watch && ui.watch.scroll > 0) ui = { ...ui, watch: { ...ui.watch, scroll: ui.watch.scroll + appended } };
        draw();
      },
    });
    watcher = { name, loop };
  };

  /** The board whose launches are read: the one on screen, read or not (they are local files, there with the board offline too). */
  const launchCode = () => state?.canvas?.code || state?.code || undefined;

  /**
   * The launches' usage and the machine's room (room.ts), read beside the
   * launches are: nothing on a board with neither launches nor a keeper.
   * True when the words the screen draws of them changed.
   */
  const readRuntime = (code: string | undefined): boolean => {
    if (!code || (!launchRows?.length && !keepHeld)) {
      usageHeld = undefined;
      roomHeld = undefined;
    } else {
      const harnesses = readHarnesses(opts.env);
      const rows = launchRows ?? [];
      const used = rows.length ? usageReads.read(launchUsage(code, rows, opts.env), (name) => harnessLimits(harnesses, rows.find((l) => l.name === name)?.harness ?? "")) : {};
      usageHeld = Object.keys(used).length ? used : undefined;
      roomHeld = readRoom(rows, harnesses.maxProcesses);
    }
    const said = JSON.stringify([Object.entries(usageHeld ?? {}).map(([n, u]) => [n, usageWords(u), u.limit]), roomHeld ? roomTexts(roomHeld)[0] : ""]);
    const changed = said !== runtimeSaid;
    runtimeSaid = said;
    return changed;
  };

  /** `s` with the board's launched processes and its keeper as they are now, with their usage. A board with neither is `s` itself. */
  const withLaunches = (s: PaneState): PaneState => {
    const code = s.canvas?.code || s.code || undefined;
    launchRows = launches.refresh(code);
    keepHeld = keeps.refresh(code);
    readRuntime(code);
    if (!launchRows.length && !s.launches && !keepHeld && !s.keep) return s;
    const { launches: _old, keep: _kept, launchUsage: _used, room: _room, ...rest } = s;
    return {
      ...rest,
      ...(launchRows.length ? { launches: launchRows } : {}),
      ...(keepHeld ? { keep: keepHeld } : {}),
      ...(usageHeld ? { launchUsage: usageHeld } : {}),
      ...(roomHeld ? { room: roomHeld } : {}),
    };
  };

  /** Read the launches and the keeper again between states (the slow clock, an open log, after a stop). True when either changed: the state and the ui then have them. */
  const refreshLaunches = (): boolean => {
    if (!state) return false;
    const sameRows = launches.refresh(launchCode()) === launchRows;
    const sameKeep = keeps.refresh(launchCode()) === keepHeld;
    // The numbers move with no file of the launches changing: a new sample, the machine's load.
    const sameRuntime = sameRows && sameKeep ? !readRuntime(launchCode()) : false;
    if (sameRows && sameKeep && sameRuntime) return false;
    state = withLaunches(state);
    ui = withState(ui, state);
    return true;
  };

  /** The log's read loop stops the moment its log is gone (closed, a switch, its process dropped from the state). */
  const syncLaunchLog = () => {
    if (ui.launchLog) return;
    if (launchLogTimer) clearInterval(launchLogTimer);
    launchLogTimer = undefined;
    launches.closeLog();
  };

  /** Start reading the log just opened: its end now, then again each LAUNCH_LOG_MS while it is open. New lines keep a scrolled-back view where it was. */
  const openLaunchLog = (name: string) => {
    const code = launchCode();
    if (!code) return;
    launches.openLog(code, name);
    if (launchLogTimer) return;
    launchLogTimer = setInterval(() => {
      if (ended || suspended) return;
      if (!ui.launchLog) return syncLaunchLog();
      // The process too: the log's first line says how it is.
      const moved = refreshLaunches();
      if (!ui.launchLog) {
        // Its process is gone from the state: the Fleet is back.
        syncLaunchLog();
        draw();
        return;
      }
      const { changed, added } = launches.refreshLog();
      if (added && ui.launchLog.scroll > 0) ui = { ...ui, launchLog: { ...ui.launchLog, scroll: ui.launchLog.scroll + added } };
      if (moved || changed) draw();
    }, LAUNCH_LOG_MS);
  };

  /** What the rules are, for telling whether they changed: the rules the gate reads, and a file error. */
  const rulesKey = (s: PaneState | null) => JSON.stringify([s?.rules?.rules ?? [], s?.rules?.error ?? ""]);

  /** The plan's decisions, from the bodies it holds: the rules file only, no request. */
  const decide = (epicId: string) => {
    const held = plan?.epicId === epicId ? plan.read : undefined;
    if (!held) return;
    planRulesKey = rulesKey(state);
    const tickets = planTickets(ui).map((t) => {
      const r = held.tickets[t.id];
      return { id: t.id, title: r?.ok ? r.title : t.title, body: r?.ok ? r.body : "" };
    });
    const epic = held.epic.ok ? { title: held.epic.title, body: held.epic.body } : undefined;
    void planDecisions({ tickets, ...(epic ? { epic } : {}) }, opts.env).then((decisions) => {
      if (ended || plan?.epicId !== epicId || plan.read !== held) return;
      plan = { ...plan, decisions };
      draw();
    });
  };

  /**
   * Read the open plan (again): the epic and each of its tickets, one request
   * each, in parallel. A re-read keeps what was on screen until it returns; an
   * answer for a plan that is no longer open is dropped.
   */
  const readPlan = (epicId: string) => {
    const ids = planTickets(ui).map((t) => t.id);
    // The app chart too (one request), only when a ticket of the plan carries a chart: what HOW IT WILL BEHAVE draws on.
    if (planTickets(ui).some((t) => t.charts)) {
      void loadAppChart(opts.gateway).then((read) => {
        if (ended || plan?.epicId !== epicId || !read.ok) return;
        plan = { ...plan, appChart: read.chart };
        draw();
      });
    }
    void loadPlan(opts.gateway, epicId, ids).then((read) => {
      if (ended || plan?.epicId !== epicId) return;
      // A ticket that failed to read again keeps its last good read.
      const before = plan.read?.tickets ?? {};
      const tickets = Object.fromEntries(Object.entries(read.tickets).map(([id, r]) => [id, r.ok || !before[id]?.ok ? r : before[id]]));
      plan = { ...plan, read: { epic: read.epic.ok || !plan.read?.epic.ok ? read.epic : plan.read.epic, tickets } };
      draw();
      decide(epicId);
    });
  };

  /** A plan the keys or a board read opened without an intent (keys.ts withWaitingPlan): read it, once. */
  const followPlan = () => {
    if (!ui.plan || plan?.epicId === ui.plan.epicId) return;
    plan = { epicId: ui.plan.epicId };
    readPlan(ui.plan.epicId);
  };

  return new Promise<number>((resolve) => {
    const finish = (code: number) => {
      if (ended) return;
      ended = true;
      endSplash();
      endHomeReveal();
      ticketReread.stop();
      if (planTimer) clearTimeout(planTimer);
      if (docTimer) clearTimeout(docTimer);
      if (appTimer) clearTimeout(appTimer);
      if (reposTimer) clearTimeout(reposTimer);
      if (fleetTimer) clearTimeout(fleetTimer);
      fleetTimer = undefined;
      if (launchLogTimer) clearInterval(launchLogTimer);
      if (stopTimer) clearTimeout(stopTimer);
      launchLogTimer = stopTimer = undefined;
      watcher?.loop.stop();
      watcher = undefined;
      feed.stop();
      listReads++;
      docListReads++;
      stdin.off("keypress", onKey);
      stdout.off("resize", onResize);
      for (const sig of Object.keys(SIGNAL_EXIT) as NodeJS.Signals[]) process.off(sig, onSignal);
      process.off("uncaughtException", onCrash);
      process.off("unhandledRejection", onCrash);
      process.off("exit", restore);
      restore();
      stdin.pause();
      resolve(code);
    };

    /** The terminal handed to the owner's editor and back (`e` on a note): see `terminalHandover`. */
    const handover = terminalHandover({
      stdin,
      write: (text) => stdout.write(text),
      onKey,
      stopTimers: () => {
        endSplash();
        for (const t of [fleetTimer, planTimer, docTimer, appTimer, reposTimer]) if (t) clearTimeout(t);
        fleetTimer = planTimer = docTimer = appTimer = reposTimer = undefined;
        ticketReread.stop();
      },
      ended: () => ended,
      redraw: () => {
        lastFrame = "";
        draw();
      },
    });
    /** While the editor has the terminal nothing is drawn, rung or read for the screen; the board's feed keeps its state current underneath. */
    const suspendScreen = () => {
      suspended = true;
      handover.suspend();
    };
    const resumeScreen = () => {
      if (ended) return;
      sigintQuietUntil = Date.now() + 500;
      suspended = false;
      handover.resume();
    };

    /** A canvas token for another board, through a gateway of its own: the one the screen reads through stays on its board. */
    const boardToken = async (code: string) =>
      (await new Gateway({ apiUrl: opts.apiUrl, webUrl: opts.apiUrl, userToken: opts.env.TANDEM_TOKEN?.trim() || undefined, requestTimeoutMs: 5000, log: () => {} }).connectWithCode(code)).token;

    /** What approve and reject take: the terminal check, the server, the canvas and its token. */
    const ownerOptions = (code: string) => {
      const gateway = opts.gateway;
      return {
        check: answerRefusals,
        apiUrl: opts.apiUrl,
        code,
        canvasToken: async () => {
          if (!gateway.isConnected() || gateway.getSession().canvasCode.toUpperCase() !== code.toUpperCase()) await gateway.connectWithCode(code);
          return gateway.getSession().token;
        },
      };
    };
    /**
     * Switch the pane to `code`: picked in the board list, or (`fromFolder`) a
     * board just recorded for this folder while the pane had none.
     */
    const switchTo = (code: string, label: string | undefined, fromFolder = false, then?: { notice?: string; after?: () => void }) => {
      const name = label || code;
      if (ownerCall || switching) {
        notice = ownerCall ? `Not switched: ${OWNER_CALL_WORD[ownerCall]} is on its way. Switch once it has landed.` : "A switch is already on its way.";
        return;
      }
      switching = true;
      notice = `Switching to ${name}…`;
      void connectForSwitch(opts.gateway, code).then((out) => {
        switching = false;
        if (ended) return;
        if (!out.ok) {
          // Still on the board it was on: the gateway did not change, and neither did the screen.
          notice = `Not switched to ${name}: ${out.why}.`;
          draw();
          return;
        }
        // Everything tied to the old board goes; the local half stays as it is, unread.
        const of = folderCodes.includes(code.toUpperCase()) ? folderCodes.length : folderCodes.length + 1;
        const board = fromFolder ? { ...out.board, codeSource: { kind: "folder" as const, of } } : out.board;
        boardCode = board.code ?? code;
        boardSource = board.codeSource;
        boardGone = false;
        ui = switchedUi(ui);
        syncWatch();
        syncLaunchLog();
        opened = undefined;
        plan = undefined;
        approvedAt = 0;
        ticketReread.stop();
        if (planTimer) clearTimeout(planTimer);
        if (docTimer) clearTimeout(docTimer);
        if (appTimer) clearTimeout(appTimer);
        planTimer = docTimer = appTimer = undefined;
        docListReads++;
        appReads++;
        settingsReads++;
        notice = then?.notice ?? (fromFolder ? `Opened ${board.canvas?.name || name}: a board was just made for this folder.` : `Opened ${board.canvas?.name || name}.`);
        then?.after?.();
        // The new board's first read is history, as at start.
        fleetLog.reset();
        boardFlashes.reset();
        feed.switchBoard(board);
      });
    };

    /**
     * Every folder's uses (folders.json), each folder short, and this folder's
     * own boards among them, newest first, for the board list's groups. Read
     * on each list open and after a change made here: a local file, no request.
     */
    const listFolders = () => {
      const links = readFolders(opts.env).map((b) => ({ folder: shortFolder(b.root), code: b.code.toUpperCase(), lastUsed: b.lastUsed }));
      const own = links
        .filter((l) => l.folder === boardFolder)
        .sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : a.lastUsed > b.lastUsed ? -1 : 0))
        .map((l) => l.code);
      return { links, own: [...new Set(own)] };
    };

    /**
     * The ticket counts for the boards used from a folder (boards.ts
     * boardsToCount: 8 at most): two requests each (a handshake of its own,
     * then its agent tickets), all at once, once when the list is read; a
     * board already counted while the list was open is not read again. Each
     * answer fills its row; an answer for a list closed or read again since is
     * dropped. Never on a timer.
     */
    const readListStats = (n: number) => {
      const codes = ui.boards ? boardsToCount(ui.boards) : [];
      if (!codes.length) return;
      ui = withBoardStats(ui, Object.fromEntries(codes.map((c) => [c, { reading: true as const }])));
      for (const code of codes)
        void loadBoardStats(code, { apiUrl: opts.apiUrl, token: boardToken }).then((read) => {
          if (ended || n !== listReads || !ui.boards) return;
          ui = withBoardStats(ui, { [code]: read });
          draw();
        });
    };

    /** Home's list, the board list's groups and `folderCodes` as folders.json has them now (one git call): after a change made here. */
    const refreshFolderBoards = () => {
      const boards = boardsForFolder(opts.cwd, opts.env);
      folderCodes = boards.map((b) => b.code.toUpperCase());
      ui = withHomeBoards(ui, homeBoardsOf(boards));
      const { links, own } = listFolders();
      ui = withBoardFolders(ui, own, links);
    };

    /**
     * Record a board the owner opened (Enter in the board list, a board on
     * home) for this folder in folders.json: the entry an agent's connect
     * writes, `lastUsed` now. Once per open, after the switch is in; never on
     * a redraw or a board read. The follower is told first, so its own write
     * is not news. Asks nothing and says nothing; never throws.
     */
    const rememberHere = async (code: string, name: string): Promise<void> => {
      const CODE = code.toUpperCase();
      follower.know(CODE);
      if (!(await recordOpenedBoard(CODE, name, opts.cwd, opts.env)) || ended) return;
      refreshFolderBoards();
      draw();
    };

    /**
     * Forget a board for a folder (`F` in the board list, then y): drop its
     * entries for that folder (short, as the list names it) from folders.json,
     * and nothing else. Only the local note: no request. Returns the footer
     * line. Never throws.
     */
    const forgetHere = (code: string, name: string, folder: string): string => {
      const CODE = code.toUpperCase();
      const roots = folder === boardFolder ? [chain[0]] : [...new Set(readFolders(opts.env).filter((b) => shortFolder(b.root) === folder).map((b) => b.root))];
      let gone = 0;
      try {
        for (const root of roots) gone += forgetBoardInFolder(CODE, root, opts.env);
      } catch (err) {
        return `Not forgotten: ${oneLine(err instanceof Error ? err.message : String(err)).slice(0, 160)}.`;
      }
      refreshFolderBoards();
      return describeForgotten(name || CODE, folder, gone);
    };

    /**
     * The board's approval policy, for the offer under Waiting on you: read once
     * when a board is first on screen (`GET /api/canvases/<code>`, no
     * credential), and known again from the settings and from a change made
     * here. Never on a board read.
     */
    let policyOf: { code: string; policy?: ApprovalPolicy; reading?: boolean } | undefined;
    const knowPolicy = (code: string, policy: ApprovalPolicy) => {
      policyOf = { code: code.toUpperCase(), policy };
      ui = withOffer(ui, offerFor(code, policy, opts.env));
    };
    const readPolicyOnce = (s: PaneState) => {
      const code = (s.canvas?.code || "").toUpperCase();
      if (!code || s.offline || s.reading || policyOf?.code === code) return;
      policyOf = { code, reading: true };
      void readPolicy(opts.apiUrl, code).then((read) => {
        if (ended || policyOf?.code !== code || !policyOf.reading) return;
        // A read that fails offers nothing, and is tried again on the next landing on this board.
        if (!read.ok) {
          policyOf = undefined;
          return;
        }
        knowPolicy(code, read.policy);
        draw();
      });
    };

    /** Approve or reject a held-back ticket and save its rules (answer.ts `answerHeld`); `ownerCall` is already set. */
    const answerHeldIntent = (id: string, verdict: "allow" | "deny", code: string, reason?: string) => {
      const t = state ? heldTickets(state).find((x) => x.id === id) : undefined;
      if (!t) {
        ownerCall = undefined;
        notice = "Nothing sent: that ticket is no longer held back here.";
        return;
      }
      void answerHeld(t, verdict, { ...ownerOptions(code), always: true, env: opts.env, ...(reason !== undefined ? { reason } : {}) })
        .then((out) => {
          notice = describeHeld(out);
        })
        .catch(() => {
          notice = "Nothing sent: answer it on the web page.";
        })
        .finally(() => {
          ownerCall = undefined;
          draw();
          // The rules file and the board, as they are now.
          feed.reloadLocal();
          feed.reloadBoard();
        });
    };

    /** The footer's offer to make a rule from this correction (`R`): it lives as long as this footer does. */
    const offerCorrection = (source: CorrectionSource | undefined) => {
      if (!source || ui.answerBlocked) return;
      notice = `${notice}\n${CORRECTION_OFFER}`;
      offerNotice = notice;
      ui = { ...ui, ruleOffer: { source, ...(repoRoot ? { repoName: path.basename(repoRoot) } : {}) } };
    };

    const busyNotice = (what: keyof typeof OWNER_CALL_WORD) => `${OWNER_CALL_WORD[what].replace(/^a/, "A")} is already on its way.`;

    /** After a suggested rule is saved, dismissed or put back: the rules file (and so the list) as it is now, and the suggestions worked out again with it. */
    const suggestionsAgain = () => {
      refreshSuggestions(state?.rules);
      if (state) {
        state = withSuggestions(state);
        ui = withState(ui, state);
      }
      feed.reloadLocal();
    };

    /** What the screen does for an intent from the reducer. */
    const handleIntent = (intent: PaneIntent) => {
      switch (intent.type) {
        case "quit":
          finish(0);
          return;
        case "answer": {
          const out = applyAnswer(intent.ids, intent.answer, { check: answerRefusals, env: opts.env });
          if (out.ruleIds.length || out.once?.length) lastAct = { answer: out };
          notice = describeOutcome(out);
          // What the write closed leaves the screen in this frame, with the footer,
          // before any read. A refused or failed line was not closed, so it stays.
          feed.patchLocal((local) => withoutQuestions(local, out.closed));
          feed.reloadLocal();
          return;
        }
        case "undo": {
          if (!lastAct) {
            notice = "Nothing to undo since the pane opened.";
            return;
          }
          if ("proposal" in lastAct) {
            // The proposal back under Waiting and, after a save, the rule out of the rules file (putBackProposal, after the terminal check).
            const put = undoProposal(lastAct.proposal, { check: answerRefusals, env: opts.env });
            if (put.outcome.done) lastAct = undefined;
            notice = put.notice;
            feed.reloadLocal();
            return;
          }
          if ("suggestion" in lastAct) {
            // The dismissal out of suggestions.json (restoreSuggestion, after the terminal check): it is suggested again.
            const back = restoreSuggestion(lastAct.suggestion, lastAct.root, { check: answerRefusals, env: opts.env });
            if (back.done) lastAct = undefined;
            notice = describeSuggestion(back);
            suggestionsAgain();
            return;
          }
          const out = undoAnswer(lastAct.answer, { check: answerRefusals, env: opts.env });
          if (!out.refused.length) lastAct = undefined;
          notice = describeUndo(out);
          feed.reloadLocal();
          return;
        }
        case "rule": {
          // Retire or bring back; the reload keeps the selection on the same rule, now in the other list.
          notice = describeRuleChange(changeRule(intent.target, { check: answerRefusals, env: opts.env }));
          feed.reloadLocal();
          return;
        }
        case "ticket": {
          // From a plan, its read is on screen at once; the read here brings it up to date.
          const held = plan?.read?.tickets[intent.id];
          opened = { id: intent.id, ...(held?.ok ? { read: held } : {}) };
          readTicket(intent.id);
          // That read is for what the board says now: the next board read saying the same does not make a second.
          ticketReread.prime(intent.id, ticketStamp(state, intent.id));
          return;
        }
        case "plan": {
          plan = { epicId: intent.epicId };
          readPlan(intent.epicId);
          return;
        }
        case "boards": {
          // One read: the config, the dashboard page for the owner cookie, the list. Its answer fills the list if it is still open.
          const n = ++listReads;
          void loadBoardList({ apiUrl: opts.apiUrl }).then((read) => {
            if (ended || n !== listReads) return;
            listServer = read.ok ? "live" : read.onTheWeb ? "not local" : "offline";
            if (!ui.boards) return;
            const { links, own } = listFolders();
            ui = withBoardList(ui, read, { current: state?.canvas?.code || state?.code || boardCode, folder: folderCode, folderCodes: own, folderName: boardFolder, nearby, links, readAt: Date.now() });
            draw();
            readListStats(n);
          });
          return;
        }
        case "watch": {
          openWatcher(intent.agent);
          return;
        }
        case "launchLog": {
          openLaunchLog(intent.name);
          return;
        }
        case "stopLaunch": {
          // Synchronous: one `ps` and one signal. The row says `stopping` at once, and how it ended a moment later.
          notice = stopLaunchFromPane(launches, launchCode(), intent.name, answerRefusals);
          refreshLaunches();
          if (stopTimer) clearTimeout(stopTimer);
          stopTimer = setTimeout(() => {
            stopTimer = undefined;
            if (!ended && refreshLaunches()) draw();
          }, STOP_REREAD_MS);
          return;
        }
        case "stopKeeper": {
          // Synchronous: one `ps` and one signal, to the keeper's pid only. The line says `stopping` at once, and `KEEP STOPPED` once the keeper has written why.
          notice = stopKeeperFromPane(keeps, launchCode(), intent.pid, answerRefusals);
          refreshLaunches();
          if (stopTimer) clearTimeout(stopTimer);
          stopTimer = setTimeout(() => {
            stopTimer = undefined;
            if (!ended && refreshLaunches()) draw();
          }, STOP_REREAD_MS);
          return;
        }
        case "docs": {
          // One read of the tab list; its answer fills the list if it is still open.
          const n = ++docListReads;
          void loadDocList(docGet).then((read) => {
            if (ended || n !== docListReads || !ui.docs) return;
            ui = withDocList(ui, read);
            draw();
          });
          return;
        }
        case "doc": {
          readDoc(intent.id);
          return;
        }
        case "appChart": {
          readAppChartTab();
          return;
        }
        case "seedRegions": {
          // The regions in the owner's editor, pre-filled from the repo; then the tasks, asked before anything is sent.
          const why = answerRefusals();
          if (why.length) {
            notice = `Not started: ${why.join(", and ")}. Add the tasks on the web page.`;
            return;
          }
          if (ownerCall) {
            notice = busyNotice(ownerCall);
            return;
          }
          const body = regionsText(repoRegions(chain[0]));
          const note: NoteToEdit = { docId: "", docName: "app chart regions", noteId: "", index: 0, count: 1, body };
          void editNote(note, { env: opts.env, run: shellEditor(spawn), suspend: suspendScreen, resume: resumeScreen }).then((out) => {
            if (ended) return;
            if (out.kind === "failed") notice = `Not started: ${out.why}.`;
            else {
              const text = out.kind === "changed" ? out.draft.after : out.note.body;
              if (out.kind === "changed") removeEditFile(out.draft.file);
              const regions = regionsOfText(text);
              if (regions.length && ui.appChart) ui = askSeed(ui, regions);
              else notice = "No region listed: nothing added.";
            }
            draw();
          });
          return;
        }
        case "seed": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not added: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not added: no canvas is open here.";
            return;
          }
          ownerCall = "create";
          notice = "Adding…";
          const regions = intent.regions;
          void seedAppChart(regions, ownerOptions(code))
            .then((outs) => {
              notice = describeSeeded(regions, outs);
            })
            .catch(() => {
              notice = "Not added: add the tasks on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              feed.reloadBoard();
            });
          return;
        }
        case "chartHtml": {
          const read = ui.appChart?.read;
          if (!read?.ok || !state) return;
          let file: string;
          try {
            const tickets = chartTickets(everyBoardTicket(boardModel(state)), ui.appChart?.at).tickets;
            file = writeChartHtml(appView(read.chart, tickets), { board: state.canvas?.name || state.code || "", code: state.canvas?.code || state.code || "", writtenAt: new Date().toISOString().replace("T", " ").slice(0, 16) });
          } catch (err) {
            notice = `Not written: ${err instanceof Error ? err.message : String(err)}.`;
            return;
          }
          notice = `Wrote ${file}. Opening it…`;
          void openChartFile(file).then((why) => {
            if (ended) return;
            notice = why ? `Wrote ${file}, but ${why}.` : `Wrote ${file} and opened it.`;
            draw();
          });
          return;
        }
        case "createBoard": {
          if (switching) {
            notice = "Not created: the pane is switching boards.";
            return;
          }
          if (ownerCall) {
            notice = busyNotice(ownerCall);
            return;
          }
          ownerCall = "board";
          notice = "Creating…";
          void createBoardWithPolicy(intent.name, intent.policy, { check: answerRefusals, apiUrl: opts.apiUrl })
            .then((out) => {
              ownerCall = undefined;
              notice = describeCreatedBoard(out);
              const next = switchToCreated(out);
              // Made: the pane goes to it as Enter on its row would, and it is recorded for this folder once it is on screen.
              if (next)
                switchTo(next.code, next.name, false, {
                  notice: `${describeCreatedBoard(out)} The pane is on it now, and it is recorded as a board used from this folder.`,
                  after: () => void recordCreatedBoard(next.code, next.name, opts.cwd, opts.env),
                });
            })
            .catch(() => {
              notice = "Not created: make it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
            });
          return;
        }
        case "renameBoard": {
          if (switching || ownerCall) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not renamed: the pane is switching boards.";
            return;
          }
          ownerCall = "board";
          notice = "Renaming…";
          void renameBoardFromPane(intent.code, intent.from, intent.to, { check: answerRefusals, apiUrl: opts.apiUrl })
            .then((out) => {
              notice = describeRenamed(out);
            })
            .catch(() => {
              notice = "Not renamed: rename it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              // The list as the server has it now, and the header's name with the next board read.
              if (ui.boards) handleIntent({ type: "boards" });
              feed.reloadBoard();
            });
          return;
        }
        case "deleteCheck": {
          if (switching || ownerCall) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not deleted: the pane is switching boards.";
            return;
          }
          const why = answerRefusals();
          if (why.length) {
            notice = `Not deleted: ${why.join(", and ")}. Delete it on the web page.`;
            return;
          }
          notice = `Reading the contents of ${intent.name || intent.code}…`;
          void loadBoardContents(intent.code, { apiUrl: opts.apiUrl, token: boardToken }).then((read) => {
            if (ended) return;
            if (!read.ok) notice = `Not deleted: its contents could not be read: ${read.why}.`;
            else {
              const busy = executingRefusal(read);
              if (busy) notice = `Not deleted: ${busy}.`;
              else {
                notice = undefined;
                ui = askDeleteBoard(ui, intent.code, intent.name, read);
              }
            }
            draw();
          });
          return;
        }
        case "deleteMismatch": {
          notice = `Not deleted: the typed text was "${oneLine(intent.typed).slice(0, 40)}", not the code ${intent.code}. Nothing was sent.`;
          return;
        }
        case "deleteBoard": {
          if (switching || ownerCall) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not deleted: the pane is switching boards.";
            return;
          }
          ownerCall = "board";
          notice = `Deleting ${intent.name || intent.code}…`;
          void deleteBoardFromPane(intent.code, intent.name, { check: answerRefusals, apiUrl: opts.apiUrl, token: boardToken })
            .then((out) => {
              notice = describeDeletedBoard(out);
              if (!out.deleted) return;
              // Gone from folders.json too: no start, --once or --line opens it again.
              forgetDeletedBoard(out.code, opts.env);
              folderCodes = folderCodes.filter((c) => c !== out.code.toUpperCase());
              const onScreen = (state?.canvas?.code || state?.code || boardCode || "").toUpperCase() === out.code.toUpperCase();
              if (onScreen) {
                // No board on screen until one is picked: nothing is read for the one that is gone.
                boardGone = true;
                boardCode = undefined;
                boardSource = undefined;
                ui = deletedBoardUi(ui);
                syncWatch();
                opened = undefined;
                plan = undefined;
                ticketReread.stop();
                if (planTimer) clearTimeout(planTimer);
                if (docTimer) clearTimeout(docTimer);
                if (appTimer) clearTimeout(appTimer);
                planTimer = docTimer = appTimer = undefined;
                docListReads++;
                appReads++;
                settingsReads++;
                fleetLog.reset();
                boardFlashes.reset();
                feed.switchBoard(emptyPaneBoard({ code: null, codeSource: { kind: "none" }, problems: [] }));
                notice = `${describeDeletedBoard(out)} No board is on screen: Enter on one opens it, N makes one.`;
              }
            })
            .catch(() => {
              notice = "Not deleted: delete it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              // The list as the server has it now.
              if (ui.boards) handleIntent({ type: "boards" });
              draw();
            });
          return;
        }
        case "dismissOffer": {
          try {
            dismissOffer(intent.code, opts.env);
            notice = "Hidden for this board: the pane will not offer it again. s then P changes the policy at any time.";
          } catch (err) {
            notice = `Hidden for now, but not saved: ${oneLine(err instanceof Error ? err.message : String(err)).slice(0, 120)}. It shows again next start.`;
          }
          return;
        }
        case "policyMismatch": {
          notice = `Not changed: the typed text was "${oneLine(intent.typed).slice(0, 40)}", not "${intent.to}". Nothing was sent.`;
          return;
        }
        case "policy": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not changed: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not changed: no canvas is open here.";
            return;
          }
          ownerCall = "policy";
          notice = "Changing the approval policy…";
          void setPolicyFromPane(intent.from, intent.to, ownerOptions(code))
            .then((out) => {
              notice = describePolicyChange(out);
              if (out.changed) knowPolicy(code, out.to);
            })
            .catch(() => {
              notice = "Not changed: change it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              // What the server has now, in the view still open.
              if (ui.settings) handleIntent({ type: "settings" });
              draw();
            });
          return;
        }
        case "repos": {
          // Listed now (the file system and repos.json), then git: one for-each-ref per repo for its row, and the selected repo in full.
          const n = ++reposOpen;
          ui = withRepos(ui, (v) => withReposData(v, listRepos(opts.cwd, opts.env)));
          const entries = ui.repos?.data?.entries ?? [];
          for (const e of entries) {
            void readRepoRefs(e, runGit).then((refs) => {
              if (ended || n !== reposOpen) return;
              ui = withRepos(ui, (v) => withRepoRefs(v, e.repo.mainRoot, refs));
              draw();
            });
          }
          const sel = ui.repos ? selectedRepo(ui.repos) : undefined;
          if (sel) readRepo(sel.repo.mainRoot);
          return;
        }
        case "repoRead":
          readRepo(intent.root);
          return;
        case "repoBranches": {
          const n = reposOpen;
          void runGit(intent.root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).then((out) => {
            if (ended || n !== reposOpen) return;
            const branches = (out ?? "").split("\n").filter(Boolean).sort();
            ui = withRepos(ui, (v) => withRepoBranches(v, intent.root, branches));
            draw();
          });
          return;
        }
        case "repoSave": {
          // The command's own checks and save (repos.ts saveRepoSetting); then everything is read again.
          const v = ui.repos;
          const e = v?.data?.entries.find((x) => x.repo.mainRoot === intent.root);
          if (!v?.data || !e) return;
          const out = saveRepoSetting({ repo: e.repo, key: intent.key, word: intent.word, from: intent.from, cwd: v.data.root, check: answerRefusals, env: opts.env });
          notice = describeRepoSave(out);
          if (out.ok) {
            ui = withRepos(ui, (view) => withReposData(view, listRepos(opts.cwd, opts.env)));
            readRepo(intent.root, true);
          }
          return;
        }
        case "settings": {
          // Read once, now: the policy, the gate record, the webhooks. Nothing about them is read on a board read.
          const n = ++settingsReads;
          const code = state?.canvas?.code || state?.code;
          if (!code) {
            ui = withSettings(ui, { none: "No board is open here: settings belong to a board. b lists the boards." });
            return;
          }
          void loadSettings({ apiUrl: opts.apiUrl, code, get: docGet, env: opts.env }).then((read) => {
            if (ended || n !== settingsReads) return;
            if (read.policy.ok) knowPolicy(code, read.policy.policy);
            if (!ui.settings) return;
            ui = withSettings(ui, read);
            draw();
          });
          return;
        }
        case "editNote": {
          const open = ui.docs?.open;
          const read = open?.read?.ok ? open.read : undefined;
          const index = read ? Math.max(0, read.notes.findIndex((n) => n.id === shownNoteId)) : -1;
          const n = read?.notes[index];
          if (!open || !read || !n) return;
          const why = answerRefusals();
          if (why.length) {
            notice = `Not edited: ${why.join(", and ")}. Edit it on the web page.`;
            return;
          }
          if (ownerCall) {
            notice = busyNotice(ownerCall);
            return;
          }
          const note: NoteToEdit = { docId: read.id, docName: read.name, noteId: n.id, index, count: read.notes.length, body: n.body };
          void editNote(note, { env: opts.env, run: shellEditor(spawn), suspend: suspendScreen, resume: resumeScreen }).then((out) => {
            if (ended) return;
            // Saving and closing the editor is the decision: the changed note is sent, after the same check against the server.
            if (out.kind === "changed") handleIntent({ type: "saveNote", draft: out.draft });
            else notice = describeNoteEdit(out);
            draw();
            // The board may have moved on while the editor had the terminal: the tab as the server has it now.
            if (ui.docs?.open) readDoc(ui.docs.open.id);
          });
          return;
        }
        case "saveNote": {
          const code = state?.canvas?.code || state?.code;
          if (ownerCall || !code) {
            notice = ownerCall ? `${busyNotice(ownerCall)} ${keptSentence(intent.draft.file)}` : `Not saved: no canvas is open here. ${keptSentence(intent.draft.file)}`;
            return;
          }
          ownerCall = "edit";
          notice = "Saving…";
          void saveNoteFromPane(intent.draft, ownerOptions(code))
            .then((out) => {
              notice = describeSavedNote(out);
            })
            .catch(() => {
              notice = `Not saved. ${keptSentence(intent.draft.file)}`;
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              // What the server now has, in the tab still open.
              if (ui.docs?.open?.id === intent.draft.docId) readDoc(intent.draft.docId);
            });
          return;
        }
        case "switch": {
          // From home, the board already on screen: home just closes.
          const current = state?.canvas?.code || state?.code;
          if (ui.home && current && current.toUpperCase() === intent.code.toUpperCase()) {
            const { home: _closed, ...rest } = ui;
            ui = rest;
            return;
          }
          // Opened by the owner: recorded for this folder once it is on screen, with no question.
          const { code, name } = intent;
          switchTo(code, name, false, { after: () => void rememberHere(code, name) });
          return;
        }
        case "forgetBoard": {
          notice = forgetHere(intent.code, intent.name, intent.folder);
          return;
        }
        case "approve": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not approved: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not approved: no canvas is open here.";
            return;
          }
          ownerCall = "approve";
          notice = "Approving…";
          // Y on a held-back card: the approval, then an allow rule per thing that tripped.
          if (intent.always) {
            answerHeldIntent(intent.target.id, "allow", code);
            return;
          }
          void approveFromPane(intent.target, ownerOptions(code))
            .then((out) => {
              notice = describeApproval(out);
              // The plan of this epic stays open and shows what the server now says per ticket.
              if (out.approved && plan?.epicId === intent.target.id) {
                plan = { ...plan, approved: "reading" };
                approvedAt = Date.now();
              }
            })
            .catch(() => {
              notice = "Not approved: approve it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              // What the server now shows, not what the pane assumes.
              draw();
              feed.reloadBoard();
            });
          return;
        }
        case "ruleCandidates": {
          // The texts of what was rejected or sent back, one read each, then what they name (and a landing's files).
          const source = intent.source;
          void Promise.all(source.items.map((i) => loadTicket(opts.gateway, i.id)))
            .then((reads) => {
              const texts = reads.flatMap((r) => (r.ok ? [`${r.title}\n${r.body}`] : []));
              const unread = reads.filter((r) => !r.ok).length;
              return correctionCandidates(texts.length ? texts : source.items.map((i) => i.title), {
                ...(repoRoot ? { repo: repoRoot } : {}),
                ...(source.resultLine ? { resultLine: source.resultLine } : {}),
                sentBackDone: source.from === "send-back" && !!source.resultLine,
              }).then((read) => (unread ? { ...read, notes: [...read.notes, `${unread === 1 ? "One text" : `${unread} texts`} could not be read: only the titles were.`] } : read));
            })
            .catch(() => ({ candidates: [], notes: ["Its text could not be read: only a line pattern is offered."] }))
            .then((read) => {
              if (ended || ui.ruleForm?.source !== source) return;
              ui = { ...ui, ruleForm: { ...ui.ruleForm, read } };
              draw();
            });
          return;
        }
        case "ruleReview": {
          const f = intent.form;
          if (!f.match || !f.verdict) return;
          const built = correctionRule(
            { say: f.say, match: f.match, verdict: f.verdict, everyRepo: !!f.everyRepo },
            { ...(repoRoot ? { repo: repoRoot } : {}), existing: state?.rules?.rules ?? [], at: new Date().toISOString().slice(0, 10), ...(f.source.items.length === 1 && f.source.kind === "ticket" ? { ticket: f.source.items[0].ref } : {}) }
          );
          const rule = built.rule;
          const review: NonNullable<typeof f.review> = rule ? { rule, caught: exampleCheck(rule).caught, replay: { reading: true } } : { error: built.error ?? "unknown" };
          ui = { ...ui, ruleForm: { ...f, review } };
          if (!rule) return;
          void correctionReplay(rule, repoRoot).then((r) => {
            if (ended || ui.ruleForm?.review?.rule !== rule) return;
            ui = { ...ui, ruleForm: { ...ui.ruleForm, review: { ...review, replay: r.ok ? { lines: replayLines(rule, r.replay) } : { why: r.why } } } };
            draw();
          });
          return;
        }
        case "suggestion": {
          // At once, with no y: acceptSuggestion and dismissSuggestion each run the terminal check (answerRefusals) before they write.
          const out = intent.action === "accept" ? acceptSuggestion(intent.suggestion, { env: opts.env }) : repoRoot ? dismissSuggestion(intent.suggestion, repoRoot, { env: opts.env }) : undefined;
          notice = out ? describeSuggestion(out) : "Not dismissed: the pane is not running inside a repo.";
          if (out?.done && out.action === "dismiss" && repoRoot) lastAct = { suggestion: intent.suggestion, root: repoRoot };
          suggestionsAgain();
          return;
        }
        case "proposal": {
          // Saved through takeProposal (saveRule, after the terminal check) or dismissed; the reload lists the rule or drops the row.
          const done = applyProposal(intent, { check: answerRefusals, env: opts.env });
          if (done.outcome.undo) lastAct = { proposal: done.outcome.undo };
          notice = done.notice;
          feed.reloadLocal();
          return;
        }
        case "verdict": {
          // Ask or deny, at once, after the terminal check: in the proposals file or the rules file. The reload redraws the row and
          // any open view with the new verdict, the selection kept on the same rule. f again switches it back, so u does not undo it.
          notice =
            intent.of === "proposal"
              ? applyProposalSwitch(intent.id, { check: answerRefusals, env: opts.env }).notice
              : describeRuleSwitch(switchRule(intent.id, { check: answerRefusals, env: opts.env }));
          feed.reloadLocal();
          return;
        }
        case "ruleSave": {
          const rule = intent.form.review?.rule;
          notice = rule ? describeCorrection(saveCorrection(rule, { env: opts.env })) : `Not saved: ${intent.form.review?.error ?? "the rule was not built"}.`;
          feed.reloadLocal();
          return;
        }
        case "reject": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not rejected: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not rejected: no canvas is open here.";
            return;
          }
          ownerCall = "reject";
          notice = "Rejecting…";
          // N on a held-back card: the rejection, then the reason saved as a deny rule.
          if (intent.always) {
            answerHeldIntent(intent.target.id, "deny", code, intent.reason);
            return;
          }
          // The pane stays where it is: a plan, the Board row or the ticket open in full shows the new state once the board is read again.
          void rejectFromPane(intent.target, intent.reason, ownerOptions(code))
            .then((out) => {
              notice = describeRejection(out);
              offerCorrection(offerOfRejection(out));
            })
            .catch(() => {
              notice = "Not rejected: reject it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              feed.reloadBoard();
            });
          return;
        }
        case "create": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not added: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not added: no canvas is open here.";
            return;
          }
          ownerCall = "create";
          notice = "Adding…";
          void createTaskFromPane(intent.draft, intent.assignee, ownerOptions(code))
            .then((out) => {
              notice = describeCreated(out);
            })
            .catch(() => {
              notice = "Not added: add it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              feed.reloadBoard();
            });
          return;
        }
        case "batch": {
          const code = state?.canvas?.code || state?.code;
          const Not = intent.verb === "approve" ? "Not approved" : "Not rejected";
          if (switching) {
            notice = `${Not}: the pane is switching boards.`;
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : `${Not}: no canvas is open here.`;
            return;
          }
          ownerCall = "batch";
          notice = intent.verb === "approve" ? `Approving ${intent.tickets.length}…` : `Rejecting ${intent.tickets.length}…`;
          const call =
            intent.verb === "approve" ? approveBatchFromPane(intent.tickets, ownerOptions(code)) : rejectBatchFromPane(intent.tickets, intent.reason ?? "", ownerOptions(code));
          void call
            .then((out) => {
              notice = describeBatch(out);
              // Sent: the picks are spent. Refused before sending: they stay, for another try.
              if (out.sent) ui = { ...ui, marked: [] };
              offerCorrection(offerOfBatch(out));
            })
            .catch(() => {
              notice = `${Not}: ${intent.verb} them on the web page.`;
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              feed.reloadBoard();
            });
          return;
        }
        case "move": {
          const code = state?.canvas?.code || state?.code;
          if (switching) {
            notice = "Not moved: the pane is switching boards.";
            return;
          }
          if (ownerCall || !code) {
            notice = ownerCall ? busyNotice(ownerCall) : "Not moved: no canvas is open here.";
            return;
          }
          ownerCall = "move";
          notice = "Moving…";
          // The pane stays where it is. The server's own fact over the socket marks the row, as for any move on the board.
          // Finished work sent back: its result names the landing, and the move clears it. Kept from the board read now.
          const resultLine = intent.target.kind === "ticket" && intent.target.state === "done" ? state?.tickets?.epics.flatMap((e) => e.tickets).concat(state.tickets.loose).find((t) => t.id === intent.target.id)?.resultLine : undefined;
          void moveFromPane(intent.target, intent.move, intent.note, ownerOptions(code))
            .then((out) => {
              notice = describeMove(out);
              offerCorrection(offerOfMove(out, resultLine));
              // It had moved: its moves now are offered again, the refusal above them.
              if (out.now) ui = reofferMoves(ui, intent.target, out.now);
            })
            .catch(() => {
              notice = "Not moved: move it on the web page.";
            })
            .finally(() => {
              ownerCall = undefined;
              draw();
              feed.reloadBoard();
            });
          return;
        }
      }
    };

    /**
     * A fresh state arrived. `prev` is what was on screen before it (null on
     * the first read). Whatever is new in it is marked, and, unless --quiet,
     * rings: one bell, and a notification per ticket, after the frame.
     */
    const applyState = (prev: PaneState | null, fresh: PaneState) => {
      // Why each held-back ticket was held back, worked out on this read (cached per ticket text and rules).
      // The board's launched processes, read at this pace: one stat on a board with none.
      const next = withLaunches(withSuggestions(withHeldReasons(withRulesHere(fresh, repoRoot), repoRoot, heldCache)));
      const alerts = alertsFor(prev, next);
      marks = markAlerts(marks, alerts);
      // A read of this board: the Fleet's new facts arrive now (the first read is history).
      if (next.fleet) fleetLog.read(next.fleet.events, Date.now());
      // The tickets whose state changed since the last read, and a ticket newly parked on a question, are marked.
      boardFlashes.read(boardChanges(prev, next), Date.now());
      state = next;
      const before = ui;
      ui = withState(ui, next);
      // An epic arrived with a plan open on the Board: the Board now shows the arrival's plan (keys.ts yieldBoardPlan), read here, or the open one stays and a line says another is waiting.
      // An epic that started is announced by its pop-up (keys.ts startedShown); a plan open on the Board that gives way to it is marked started.
      const arrived = arrivedEpics(before, ui);
      if (arrived.length) {
        const shown = ui.plan?.from === "board" ? arrived.find((e) => e.id === ui.plan?.epicId) : undefined;
        if (shown && before.plan?.epicId !== shown.id) {
          plan = { epicId: shown.id };
          readPlan(shown.id);
          notice = ui.plan?.started ? `Started on its own: "${shown.title}". This is the epic in full. esc for the list.` : `The Board shows the new epic: "${shown.title}". esc for the list.`;
        } else {
          const waiting = arrived.find((e) => e.state === "proposed");
          const started = arrived.filter((e) => e.state === "approved").pop();
          if (waiting && ui.plan?.from === "board") notice = `Another epic is waiting: "${waiting.title}". It is under Waiting.`;
          // A start is announced by its pop-up (keys.ts startedShown); the line is for a start the pop-up does not cover.
          else if (!waiting && started && !ui.started?.includes(started.id)) notice = `Started on its own: "${started.title}". It is on the Board.`;
        }
      }
      // A plan waiting on the owner that this read put on screen by itself (keys.ts withWaitingPlan): read it.
      followPlan();
      // The process whose log was open is gone from the state: its read loop stops.
      syncLaunchLog();
      // A board just on screen: its policy, once, for the offer.
      readPolicyOnce(next);
      // The editor has the terminal: the state is kept for when it returns, and nothing else happens now.
      if (suspended) return;
      // The rules changed with a plan open: its decisions again, from the bodies held.
      if (plan?.read && plan.epicId === ui.plan?.epicId && rulesKey(next) !== planRulesKey) decide(plan.epicId);
      // A board read landed (the board half is a new object on every one, changed or not).
      const boardChanged = !prev || prev.tickets !== next.tickets;
      // The first board read after an approval from the plan: what the server says now is on screen.
      if (plan?.approved === "reading" && boardChanged && Date.parse(next.readAt) >= approvedAt) plan = { ...plan, approved: "read" };
      // The plan open changed on the board (its epic, or a ticket of it, was written): read it again, once the changes settle.
      // Not on every board read: the safety read lands every 15 s, and a plan is its epic and every ticket of it (reread.ts).
      if (plan && plan.epicId === ui.plan?.epicId && rereadWanted(planStamp(prev, plan.epicId), planStamp(next, plan.epicId))) {
        if (planTimer) clearTimeout(planTimer);
        const epicId = plan.epicId;
        planTimer = setTimeout(() => {
          planTimer = undefined;
          if (plan?.epicId === epicId && ui.plan?.epicId === epicId) readPlan(epicId);
        }, TICKET_REREAD_MS);
      }
      // A board read with a document tab open: read the tab again, once the changes settle (a note edit is a board change).
      if (ui.docs?.open) {
        if (docTimer) clearTimeout(docTimer);
        const id = ui.docs.open.id;
        docTimer = setTimeout(() => {
          docTimer = undefined;
          if (ui.docs?.open?.id === id) readDoc(id);
        }, TICKET_REREAD_MS);
      }
      // A board read with the app chart open: read its tab again, once the changes settle (a completion writes it).
      if (ui.appChart) {
        if (appTimer) clearTimeout(appTimer);
        appTimer = setTimeout(() => {
          appTimer = undefined;
          if (ui.appChart) {
            readAppChartTab();
            draw();
          }
        }, TICKET_REREAD_MS);
      }
      // A board read with the repos open: the selected repo's git again, once the changes settle (a claim or a landing changes it).
      if (ui.repos) {
        if (reposTimer) clearTimeout(reposTimer);
        reposTimer = setTimeout(() => {
          reposTimer = undefined;
          const sel = ui.repos ? selectedRepo(ui.repos) : undefined;
          if (sel) {
            readRepo(sel.repo.mainRoot, true);
            draw();
          }
        }, TICKET_REREAD_MS);
      }
      // The ticket open in full was written on the server since the last board read: read it again, once the changes
      // settle. A finished ticket, one the board no longer has, and a board that could not be read are not read again (reread.ts).
      // A read that failed for another reason than a refusal (the server was down) is tried again on the next board read that has the ticket.
      if (opened && opened.id === openTicketId(ui)) {
        const retry = opened.read !== undefined && !opened.read.ok && !opened.read.refused;
        ticketReread.refresh(opened.id, ticketStamp(next, opened.id), retry);
      }
      draw();
      // The epics this read added to the starts to announce: one bell and a notification each, with the alerts' own.
      const startedNow = (ui.started ?? []).filter((id) => !before.started?.includes(id)).map((id) => ui.board.epics.find((e) => e.id === id)?.title ?? "");
      const bytes = alertBytes(alerts, { quiet: opts.quiet, env: opts.env }) + startedBytes(startedNow.filter(Boolean), { quiet: opts.quiet, env: opts.env });
      if (bytes && !ended) stdout.write(bytes);
    };

    // A board recorded for this folder while the pane runs: followed with no board on screen, a note otherwise.
    const follower = folderFollower({ cwd: opts.cwd, env: opts.env, known: folderCodes });
    const onFolders = followFolderBoards({
      check: () => {
        const fresh = follower.check();
        folderCodes = [...fresh.map((b) => b.code.toUpperCase()), ...folderCodes];
        if (fresh.length) {
          // Home lists it at once, newest first; a pane with no board switches to it below.
          const seen = new Set(fresh.map((b) => b.code.toUpperCase()));
          ui = withHomeBoards(ui, [...homeBoardsOf(fresh), ...(ui.homeBoards ?? []).filter((b) => !seen.has(b.code))]);
        }
        return fresh;
      },
      // No board: nothing passed, nothing picked, no .mcp.json code (home at start included).
      following: () => boardCode === undefined && !state?.code,
      current: () => state?.canvas?.code || state?.code || boardCode,
      switchTo: (b) => switchTo(b.code, b.name, true),
      note: (text) => {
        notice = text;
        draw();
      },
    });
    const folders = paneFoldersTarget(opts.env);

    // The local files and the board, each reloaded on its own trigger (pane/live.ts).
    const target = paneWatchTarget(opts.env);
    const feed = createPaneFeed({
      readLocal: () => loadPaneLocal(opts.env),
      // The board on screen: --code or the folder's at first, the one switched to after a switch.
      // After the board on screen was deleted: no board, and no request, until another is picked.
      readBoard: () => (boardGone ? Promise.resolve(emptyPaneBoard({ code: null, codeSource: { kind: "none" }, problems: [] })) : loadPaneBoard({ gateway: opts.gateway, env: opts.env, cwd: opts.cwd, code: boardCode, fleet: true, ...(boardSource ? { codeSource: boardSource } : {}) })),
      onState: (next) => applyState(state, next),
      // A fact from the socket goes on its card at once; the read it also causes confirms it without a second flash.
      onActivity: (data) => {
        const event = fleetEventOfMessage(data);
        if (!event) return;
        // On its agent's card, and on its ticket's row, the moment it arrives.
        const onCard = fleetLog.live(event, Date.now());
        const onRow = boardFlashes.live(event, Date.now());
        if (onCard || onRow) draw();
      },
      onFeed: (word) => {
        feedWord = word;
        draw();
      },
      // The slow clock is also when the launched processes are looked at with no board change: one that died says so within a tick.
      onTick: () => {
        refreshLaunches();
        draw();
      },
      watchDir: target.dir,
      watchFiles: target.files,
      // folders.json shares the data dir with the decision files unless TANDEM_DECISIONS moves them: then the safety read covers it.
      ...(folders.dir === target.dir ? { foldersFile: folders.file } : {}),
      onFolders,
      watch: opts.watch === undefined ? fsWatch : opts.watch,
      socket: opts.socket === undefined ? runtimeSocket() : opts.socket,
      socketUrl: (code) => paneSocketUrl(opts.apiUrl, code),
      intervalMs: opts.intervalMs,
    });

    function onKey(_str: string | undefined, key: PaneKey | undefined) {
      if (!key) return;
      // Any key skips the splash and does nothing else, except Ctrl-C, which still quits.
      if (splash) {
        endSplash();
        if (!(key.ctrl && key.name === "c")) {
          draw();
          return;
        }
      }
      // A key shows home whole at once, and does what it does there.
      endHomeReveal();
      notice = undefined;
      // A key means the owner is here: what he could see is no longer new.
      marks = seenOnKey(marks, ui.cards[ui.card]?.taskId);
      // What Ctrl-d (half) and Ctrl-f (a page) move by: the rows the screen shows, its header and footer aside.
      const wasRepos = !!ui.repos;
      const out = reduceKey(withViewRows(ui, (stdout.rows || 24) - 4), key);
      ui = out.ui;
      // Back to the list: the read is dropped, so opening it again reads it fresh.
      if (!openTicketId(ui)) opened = undefined;
      // The plan closed: what was held for it goes too.
      if (!ui.plan) plan = undefined;
      // The session closed: its read loop stops now.
      syncWatch();
      // The same for a launched process's log.
      syncLaunchLog();
      // The document tab closed: its pending re-read goes too.
      if (docTimer && !ui.docs?.open) {
        clearTimeout(docTimer);
        docTimer = undefined;
      }
      // The repos closed: their pending re-read goes too, and any git answer on its way is dropped.
      if (!ui.repos && (reposTimer || wasRepos)) {
        if (reposTimer) clearTimeout(reposTimer);
        reposTimer = undefined;
        reposOpen++;
      }
      // The app chart closed: its pending re-read goes too, and an answer on its way is dropped.
      if (!ui.appChart) {
        if (appTimer) clearTimeout(appTimer);
        appTimer = undefined;
        appReads++;
      }
      if (out.intent) handleIntent(out.intent);
      followPlan();
      draw();
    }
    function onResize() {
      lastFrame = "";
      draw();
    }
    function onSignal(sig: NodeJS.Signals) {
      // Ctrl-C inside the owner's editor stops the editor, not the pane.
      if (sig === "SIGINT" && (suspended || Date.now() < sigintQuietUntil)) return;
      finish(SIGNAL_EXIT[sig] ?? 1);
    }
    function onCrash(err: unknown) {
      try {
        feed.stop();
      } catch {
        /* exiting anyway */
      }
      restore();
      process.stderr.write(`tandem pane: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(1);
    }

    for (const sig of Object.keys(SIGNAL_EXIT) as NodeJS.Signals[]) process.on(sig, onSignal);
    process.on("uncaughtException", onCrash);
    process.on("unhandledRejection", onCrash);
    // Last resort: whatever ends the process, the terminal is put back.
    process.on("exit", restore);
    // A terminal that went away (SIGHUP) fails its writes: end quietly rather than crash.
    stdout.on("error", () => finish(1));

    stdout.write(ENTER_SCREEN);
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("keypress", onKey);
    stdout.on("resize", onResize);
    draw();
    feed.start();
    // The repo this pane runs in, once: the held-back tickets' reasons are worked out against its main checkout.
    void findRepo(opts.cwd)
      .then((repo) => {
        if (ended || !repo?.mainRoot) return;
        repoRoot = repo.mainRoot;
        refreshSuggestions(state?.rules);
        if (!state) {
          draw();
          return;
        }
        state = withSuggestions(withHeldReasons(withRulesHere(state, repoRoot), repoRoot, heldCache));
        ui = withState(ui, state);
        draw();
      })
      .catch(() => {
        /* outside a repo: rule hits only */
      });
  });
}

// ── the command ─────────────────────────────────────────────────────────────

/**
 * The folder `--dir` names, absolute: `~` and `~/...` are the home directory,
 * anything else is relative to `cwd`. Why not, in a few words, when it does
 * not exist or is not a directory.
 */
export function paneDir(raw: string, cwd: string, home: string = os.homedir()): { ok: true; dir: string } | { ok: false; why: string } {
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  const dir = path.resolve(cwd, expanded);
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return { ok: false, why: `no such folder: ${raw}` };
  }
  return st.isDirectory() ? { ok: true, dir } : { ok: false, why: `not a folder: ${raw}` };
}

/** `tdmcli pane ...`. Returns the exit code. */
export async function runPane(argv: string[], env: Env = process.env, cwd: string = process.cwd()): Promise<number> {
  let args: PaneArgs;
  try {
    args = parsePaneArgs(argv);
  } catch (e) {
    if (!(e instanceof PaneUsageError)) throw e;
    process.stderr.write(`tandem pane: ${e.message}\n\n${paneHelp()}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(paneHelp());
    return 0;
  }
  // `--dir` (tdm PATH): everything after this runs as if started there. Checked before any screen opens.
  if (args.dir !== undefined) {
    const dir = paneDir(args.dir, cwd);
    if (!dir.ok) {
      process.stderr.write(`tandem pane: ${dir.why}\n`);
      return 1;
    }
    cwd = dir.dir;
  }
  if (args.open) {
    return runPaneOpen(args, {
      env,
      cwd,
      platform: process.platform,
      exec: spawnExec,
      self: selfCommand(),
      stderr: (line) => process.stderr.write(`${line}\n`),
      // The terminal this ran in, and the panes running now: a pane already in this tab or window is left alone.
      ...(besideKey(env) ? { beside: besideKey(env)! } : {}),
      panes: allLivePanes(env),
    });
  }

  const gateway = paneGateway(env, cwd, args.code);
  const apiUrl = paneApiUrl(env, cwd, args.code);
  // --once and --line open no list: --code, .mcp.json, else the newest board used from this folder.
  const load = (more: { decisionCounts?: boolean } = {}) => {
    const sync = resolvePaneCodeSync({ code: args.code, cwd, env });
    return loadPaneState({ gateway, env, cwd, ...(sync.code ? { code: sync.code, codeSource: sync.codeSource } : {}), ...more });
  };

  if (args.line) {
    process.stdout.write(`${renderLine(await load())}\n`);
    return 0;
  }
  const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (args.once || !terminal) {
    const width = process.stdout.columns || Number(env.COLUMNS) || 100;
    // A snapshot keeps every block of the card and leaves out the keys: none works here.
    // A proposed epic's line says how many decisions its plan has: counted from the bodies the board read holds.
    // A held-back ticket's card names what tripped: worked out against this folder's repo, as the live screen does.
    // Only when one is held back: the repo is not looked up for nothing.
    const snap = await load({ decisionCounts: true });
    const repo = snap.waitingOnYou.proposedTickets?.some((t) => t.held) ? await findRepo(cwd).catch(() => null) : null;
    process.stdout.write(`${renderPane(withHeldReasons(withRulesHere(snap, repo?.mainRoot), repo?.mainRoot), { width, color: false, keys: false }).join("\n")}\n`);
    if (!args.once) {
      process.stdout.write(
        `\nThe live screen needs a terminal: run \`tdmcli pane\` in one. ` +
          `(--once prints this snapshot, --line a one-line summary.)\n`
      );
    }
    return 0;
  }
  const start = await resolvePaneStart({ code: args.code, cwd, env, connect: (code) => gateway.connectWithCode(code), listBoards: () => loadBoardList({ apiUrl }) });
  const splash = splashWanted({ env, terminal, once: args.once, line: args.line, ...(args.noSplash ? { noSplash: true } : {}) });
  // Say a pane is showing (auto.ts), and beside which terminal when an opener started it, so that session opens no second one.
  const leave = announcePane({ folder: folderRootSync(cwd), cwd, code: start.kind === "board" ? start.code : args.code, ...(args.beside ? { beside: args.beside } : {}), env });
  process.on("exit", leave);
  try {
    return await runLive({ env, cwd, code: args.code, intervalMs: args.interval * 1000, quiet: args.quiet, gateway, apiUrl, start, splash });
  } finally {
    leave();
  }
}
