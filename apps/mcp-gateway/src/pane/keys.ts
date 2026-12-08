/**
 * The pane's keys: a pure reducer from (ui, key) to the next ui and, when a key
 * asks for something the screen must do (quit, answer, undo), an intent. There
 * is no reload key: the screen changes by itself (pane/live.ts).
 *
 * Nothing here touches the terminal. The live screen (index.ts) feeds it the
 * keys `node:readline` reports and handles the intents.
 *
 * Bindings are tables, one per `mode`, so a new mode is a new table and a new
 * key is a new row. Every list and scrolling view also takes the same nvim
 * movement keys (`motionKeys`: Home and `gg`, End and `G`, Ctrl-d/u, Ctrl-f/b,
 * PageDown/PageUp); `gg` is timed in `reduceKey`. ANY_MODE is checked first: Ctrl-C quits whatever mode the
 * pane is in. A mode may also have a FALLBACK, for the keys its table does not
 * name: the prompt types them.
 *
 * Answering is one key on a question card: `y` allows and `n` denies every line
 * on the card (or the one line a number key picked), and the screen writes that
 * `answer` intent through pane/answer.ts at once. Enter opens a one-line
 * prompt instead, for an answer in the owner's own words: its first words pick
 * the verdict (ALLOW_WORDS, DENY_WORDS), and when they name none the pane asks
 * once, y or n (`confirm` mode). Either way the typed text is the rule's
 * sentence. `u` asks the screen to undo the last answer it wrote, the last
 * proposed rule it saved or dismissed, or the last suggested rule it
 * dismissed, whichever came last. Left and
 * right flip between cards; j and k still move over the rows of the focused
 * section, and `i` shows the selected one in full. Past a section's last row
 * (or first) they go on to the next section (or the previous one), in tab
 * order, without wrapping (`handOff`); a ticket open in full, a plan and a
 * card with a picked line keep them.
 *
 * Home (`home`, home.ts) is the start screen with no single board to open,
 * and `H` opens it from the board. While it is open its own table (HOME_KEYS)
 * is the only one: up/down and Enter over its menu, `1` to `5` a board, `b`
 * the board list, `n` a new board, `r` Your rules, Esc or `H` closes it.
 *
 * "Your rules" is the fourth section: tab reaches it, j and k select a rule
 * (the active rules, then on into the retired ones: one selection over both
 * lists), and the selected rule is shown in full under the list. `/` filters
 * the list as the owner types (the prompt, purpose `filter`); Esc clears it.
 * `x` retires the selected active rule, or brings back the selected retired
 * one, at once with no `y`: it sends the `rule` intent, which the screen
 * carries out through pane/rules.ts behind the terminal check. Each undoes
 * the other (`x` again on the same rule), so `u` does not undo a retire. On a
 * suggested rule `a` saves it and `x` dismisses it, each at once: the key
 * sends the `suggestion` intent, and `u` puts the last dismissed one back.
 * `f` on an ask or deny rule in force switches it to the other at once: it
 * sends the `verdict` intent, which the screen writes through pane/rules.ts
 * `switchRule` behind the terminal check, and `f` again switches it back. An
 * allow rule has no switch. (`v` opens the repos from every section, `t` stays
 * unbound beside `T` and `r` is no reload key, so the switch is `f`, beside
 * `v`: rules.ts VERDICT_KEY.)
 * No confirm is drawn for any of these.
 *
 * A rule an agent proposed is a row under "Waiting", above the epics and
 * tickets there (render.ts `approvalRows`), not a row of "Your rules". With
 * one selected, `i` shows it in full in Waiting's place, `a` saves it and `x`
 * dismisses it, each at once with no y: the key sends the `proposal` intent
 * (proposed.ts `actOnProposal`), and `u` then puts it back. `f`, on its row or
 * in its full view, switches it between ask and deny at once (the `verdict`
 * intent, proposed.ts `switchOnProposal`); `a` then saves the verdict shown.
 *
 * Approving is `A` (capital: a stray lowercase key cannot hit it) on a proposed
 * epic or ticket row of the waiting section. One ticket is approved at once:
 * `A` sends the `approve` intent, which the screen carries out through
 * pane/approve.ts. An epic, which releases every ticket under it, is asked
 * about first (`approve` mode): `y` sends the intent; any other key cancels.
 * A held-back ticket's card asks first too: `y` (or `Y`) on it opens the same
 * confirm, so the key always changes the screen. Lowercase `a` approves
 * nothing: it only saves a proposed or suggested rule.
 *
 * "Board" is the second section: every epic and its tickets. j and k move over
 * epic headings and ticket rows as one list, the selection held by the row's
 * key (`boardKey`) so it stays on the same epic or ticket when the board
 * changes. `i` on a ticket opens it in full in place of the list (the
 * `ticket` intent asks the screen to read it); j and k then scroll it, and Esc
 * (or `i`) returns to the list on the same row. `i` on an epic heading folds or
 * unfolds it (`epicAction`). `/` filters the tickets as the owner types, the
 * same prompt as the rules filter; Esc closes an open ticket first, then clears
 * the filter. The answer keys do nothing there: the card is not on screen.
 *
 * A plan is a proposed epic read whole (`plan`). `i` on a proposed epic's
 * heading on the Board, or on its row under "Waiting on you", opens it in that
 * section (the `plan` intent asks the screen to read its tickets). j and k move
 * over its tickets, `i` opens the selected one in full and Esc comes back to
 * it on the same ticket, and Esc closes the plan, back on the same row. `A`
 * asks to approve the epic, as on its row. The answer keys do nothing while a
 * plan is open: the card is not on screen.
 *
 * Rejecting is `X` (capital, like `A`) on a proposed epic or ticket: its row
 * under "Waiting on you", its heading or row on the Board (or the ticket open
 * there in full), and in a plan the epic, or the plan's ticket open in full.
 * It opens the prompt for the reason first (purpose `reason`); an empty reason
 * submits nothing and the prompt stays open. For one ticket, Enter on the
 * reason sends the `reject` intent, which the screen carries out through
 * pane/reject.ts. For an epic, or a rejection that also saves a rule (`N` on a
 * held-back card), Enter asks first (`reject` mode), stating what will be
 * rejected, the reason and what rejecting does: `y` sends the intent; any
 * other key cancels. In "Your rules" `X` is `x`.
 *
 * `b` opens the list of the boards on the server (`boards`), over the whole
 * screen, from any section, in browse mode only; the `boards` intent asks the
 * screen to read it. While it is open its own table (BOARD_LIST_KEYS) is the
 * only one: j and k move, `/` filters by name or code (the same prompt as the
 * other filters), Enter on another board sends the `switch` intent and closes
 * the list, Enter on the board on screen just closes it, and Esc closes it,
 * leaving everything as it was. `a` shows only this folder's boards, or every
 * board again. The boards come in groups (render.ts boardListGroups): j and k
 * move over the boards and the group headings as one list, and Enter or `i` on
 * a heading folds or opens it. `F` forgets the selected board for the folder
 * it is listed under, after a `y`. Every other key does nothing there: no answer,
 * approve or reject key can act on what is not on screen. After a switch the
 * screen calls `switchedUi`, which drops everything tied to the old board.
 *
 * Moving is `M` (capital) on a ticket or an epic: a ticket's row on the Board
 * (or the ticket open there in full, or a plan's ticket open in full), a row
 * of Working, a Fleet card that holds one, an epic's heading on the Board, or
 * an open plan's epic. It lists the moves the server allows from the state,
 * numbered (`move` mode); one with none (proposed) says why, and any key
 * closes that. A number sends that move at once (the `move` intent, which the
 * screen carries out through pane/move.ts), with no note. `n` on the list asks
 * for a note first: the number then opens the prompt for it (purpose `note`),
 * and Enter sends. Three kinds of move ask before they are sent (move.ts
 * `moveAsks`: on a ticket an agent holds, on a done ticket, and every epic
 * move): the footer states what the move does and, for an executing ticket,
 * who holds it and for how long, and `y` sends it; any other key cancels.
 *
 * Several proposed tickets under "Waiting on you" are picked with space (an
 * epic row cannot be: an epic is approved alone). While any are picked, `A`
 * and `X` there act on all of them: `A` asks (`batch` mode), `X` opens the
 * prompt for one reason (purpose `batchReason`) and Enter then asks. `y` sends
 * the `batch` intent, one request for all of them; any other key cancels and
 * keeps the picks. Esc there drops every pick. The picks also go when their
 * tickets leave the list, after the request is sent, and on a board switch.
 *
 * Watching is `w` on a Fleet card: that agent's Claude Code session takes the
 * Fleet's place (`watch`; the `watch` intent asks the screen to start reading
 * it, and the screen stops the moment `ui.watch` is gone). While it is open
 * its own table (WATCH_KEYS) is the only one: k scrolls back, j forward, `G`
 * jumps to the latest and follows it again, Esc (or `w`) closes it, back on
 * the same card. A board switch closes it.
 *
 * A launched process (launch/spawn.ts) shows on its agent's Fleet card, or as
 * a row of its own under the cards, which j and k reach like a card. On
 * either, `o` opens the tail of its log in the Fleet's place (`launchLog`; the
 * `launchLog` intent asks the screen to read it): its own table
 * (LAUNCH_LOG_KEYS) is then the only one, k scrolls back, j forward, `G`
 * follows the newest line again, Esc (or `o`) closes it. `T` (capital) on a
 * live one, from the Fleet or its log, asks to stop it (`stop` mode), naming
 * the process and its ticket: `y` sends the `stopLaunch` intent, any other key
 * cancels. Both keys were unbound in browse mode in either case.
 *
 * The keeper (pane/keep.ts) is the Fleet's first pick when the board has one,
 * and each ticket it gave up on is the next. `T` on the line of a keeper that
 * is alive asks to stop it in the same `stop` mode, naming its pid and saying
 * its workers keep running: `y` sends the `stopKeeper` intent with that pid,
 * any other key cancels. `o` on a gave-up ticket's row opens the log of the
 * last worker started for it, as it does a launched process's. No key starts
 * a keeper.
 *
 * Adding a task is `N` (capital) on the Board: the prompt for its title
 * (purpose `title`; empty submits nothing), then for its body on one line
 * (purpose `body`; empty is allowed), then it asks (`compose` mode), saying
 * what will be added and where: `y` sends the `create` intent for agents, `h`
 * as the owner's own todo, any other key cancels. When the Board's selection
 * is on or inside an approved epic, the task goes under it. Esc at any step
 * cancels and nothing is sent.
 */
import type { Answer } from "../decisions-cli.js";
import { answerSentence, canSaveRules, verdictOfWords } from "./answer.js";
import type { ApproveTarget, BatchTicket } from "./approve.js";
import { TASK_BODY_MAX, TASK_TITLE_MAX, type TaskAssignee, type TaskDraft } from "./compose.js";
import { docRows, type DocList, type DocTab, type DocsView, type NoteDraft } from "./docs.js";
import { appModelOf, selectedEntry, selectedMachine, type AppChartFocus, type AppChartRead, type AppChartView, type SeedRegion } from "./appview.js";
import { fleetPicks, launchOfPickKey, type FleetPick, type FleetPickLaunch } from "./fleet.js";
import { isKeepPick, KEEPER_PICK } from "./keep.js";
import type { WatchAgent } from "./watch.js";
import { MOVE_NOTE_MAX, moveAsks, movesFor, type MoveOption, type MoveTarget } from "./move.js";
import { REJECT_REASON_MAX, type RejectTarget } from "./reject.js";
import { BOARD_NAME_MAX, type BoardContents } from "./boards.js";
import { homeItems, type HomeBoard } from "./home.js";
import { cycleFocus, emptyReposView, enterRepos, moveRepo, moveRow, reposStepKey, scrollNow, type ReposAsk, type ReposView } from "./repos.js";
import { POLICIES, typedToConfirm, type ApprovalPolicy, type PolicyOffer, type SettingsRead, type SettingsView } from "./settings.js";
import {
  approvalRows,
  behavePlan,
  boardModel,
  type BoardEpic,
  boardRowKey,
  boardRows,
  defaultBoardKey,
  EMPTY_BOARD,
  everyBoardTicket,
  PANE_SECTIONS,
  questionCards,
  heldEntries,
  PLAN_LANDMARKS,
  planDeclaresOrder,
  type PlanStop,
  recentEntries,
  waitingRows,
  type ApprovalRow,
  type BoardModel,
  type BoardRow,
  type BoardView,
  boardListAt,
  boardListItemKey,
  boardListLinesPerBoard,
  boardListItems,
  boardListRows,
  hasFolderBoards,
  type BoardListItem,
  type BoardListRow,
  type BoardListView,
  type BoardStatsRead,
  type PaneSection,
} from "./render.js";
import { filterRules, ruleList, ruleTarget, VERDICT_KEY, type RuleRow, type RuleTarget } from "./rules.js";
import { CANDIDATES_SHOWN, literalOf, type CandidateRead, type CorrectionSource, type RuleFormMatch } from "./correction.js";
import type { Rule } from "../decisions.js";
import { machineAddress, parseStatecharts } from "../statechart.js";
import type { Suggestion } from "../suggest.js";
import { actOnProposal, switchOnProposal, type PaneProposal, type ProposalIntent } from "./proposed.js";
import { switchedVerdict } from "../decisions-cli.js";
import type { PaneBoardList, PaneState, PaneTicketRow } from "./state.js";

/**
 * What the keys are doing: browsing the board, typing one line of text
 * (`prompt`), asking whether the typed answer allows or refuses (`confirm`),
 * asking whether to approve the selected epic or ticket (`approve`), asking
 * whether to reject it with the reason just typed (`reject`), or asking
 * whether to retire or bring back the selected rule (`rule`).
 */
export type PaneMode = "browse" | "prompt" | "confirm" | "approve" | "reject" | "move" | "batch" | "compose" | "policy" | "board" | "ruleForm" | "seed" | "stop";

/**
 * What a submitted prompt becomes. A new use of the prompt is a new kind here and a case in `submitPrompt`.
 * `say`: the owner's answer in his own words, for the questions in `ids`.
 * `filter`: the text the focused section ("Your rules" or "Board") is filtered by; it filters as it is typed.
 * `reason`: why the owner rejects `target`; Enter asks before anything is sent.
 * `note`: the optional note for `move` on `target`; Enter, even empty, asks before anything is sent.
 */
export type PromptPurpose =
  | { kind: "use"; ids: string[] }
  | { kind: "say"; ids: string[] }
  | { kind: "filter" }
  | { kind: "reason"; target: RejectTarget; /** N on a held-back ticket's card: the reason also becomes a deny rule. */ always?: true }
  | { kind: "batchReason"; tickets: BatchTicket[] }
  | { kind: "note"; target: MoveTarget; move: MoveOption }
  /** A new task's title, then its body (`N` on the Board); the epic it goes under, when any. */
  | { kind: "title"; epic?: TaskDraft["epic"] }
  | { kind: "body"; title: string; epic?: TaskDraft["epic"] }
  /** The approval policy's name, typed to confirm a move to `auto` or `peer`. */
  | { kind: "policyName"; from: ApprovalPolicy; to: ApprovalPolicy }
  /** A new board's name (`N` in the board list). */
  | { kind: "boardName" }
  /** A board's new name (`R` in the board list). */
  | { kind: "boardRename"; code: string; from: string }
  /** The board's code, typed to confirm deleting it (`D` in the board list), after its contents were read. */
  | { kind: "deleteCode"; code: string; name: string; contents: BoardContents }
  /** A rule from a correction (`R`, `ui.ruleForm`): its sentence, a line pattern, the paths it is kept to, a line it must catch. */
  | { kind: "ruleSay" }
  | { kind: "rulePattern" }
  | { kind: "rulePaths" }
  | { kind: "ruleExample" };

/** A one-line text prompt: printable keys type, backspace deletes, enter submits, escape cancels. */
export type PanePrompt = { label: string; text: string; purpose: PromptPurpose };

/** The longest text the prompt takes; a reason to reject or a move's note may be longer. */
export const PROMPT_MAX = 200;
const promptMax = (p: PromptPurpose) =>
  p.kind === "reason" || p.kind === "batchReason"
    ? REJECT_REASON_MAX
    : p.kind === "note"
      ? MOVE_NOTE_MAX
      : p.kind === "title"
        ? TASK_TITLE_MAX
        : p.kind === "body"
          ? TASK_BODY_MAX
          : p.kind === "boardName" || p.kind === "boardRename"
            ? BOARD_NAME_MAX
            : PROMPT_MAX;

/**
 * The rule a correction becomes (`R` after a rejection or a send-back), asked
 * step by step: the sentence (a prompt, his reason in it), what to match (a
 * numbered candidate, or `l` and a line pattern, its paths and a line it must
 * catch, each a prompt), deny or ask, this repo or every repo, then the rule
 * shown with its example check and its replay, and `y` saves it.
 */
export type PaneRuleForm = {
  source: CorrectionSource;
  /** The repo the pane runs in, by folder name, for "this repo"; absent outside one: every repo only. */
  repoName?: string;
  /** The candidates, read in the background (the ticket's text, a landing's files); absent while reading. */
  read?: CandidateRead;
  say: string;
  step: "match" | "verdict" | "scope" | "review";
  /** A typed pattern being built, before its example. */
  pattern?: string;
  paths?: string;
  match?: RuleFormMatch;
  verdict?: "deny" | "ask";
  everyRepo?: boolean;
  /** Set by the screen at the review: the rule or why there is none, its example check, its replay. */
  review?: { rule?: Rule; error?: string; caught?: boolean; replay?: { reading: true } | { lines: string[] } | { why: string } };
};

/** What `batch` mode asks: approve the picked tickets, or reject them with one reason. */
export type PaneBatch = { verb: "approve" | "reject"; tickets: BatchTicket[]; reason?: string };

/** What `move` mode is asking: which move (none chosen yet: the list), then, once chosen and noted, whether to send it. */
/** `M`'s state: the list, then (only for a move that asks, move.ts `moveAsks`) the move picked and its note. `withNote`: `n` was pressed on the list, so the number picked next opens the note prompt first. */
export type PaneMoving = { target: MoveTarget; moves: readonly MoveOption[]; chosen?: MoveOption; note?: string; withNote?: boolean };

/** Rows the selection can move over, per section. */
export type PaneRows = Record<PaneSection, number>;

/**
 * One card as the keys see it: the ticket, and its open questions' ids in card
 * order. A held-back ticket's card (`held`) has no questions: its keys approve
 * or reject the ticket.
 */
export type UiCard = {
  taskId: string;
  ids: string[];
  /** A landing card: its ticket ref (ticketless: "shop on main"), for the confirm `y` opens. */
  ref?: string;
  /**
   * A landing card: whether `Y` (allow) and `N` (deny) can save a rule, for the
   * whole card and for each line alone (`canSaveRules`). Absent: neither can.
   */
  save?: { allow: boolean; deny: boolean; lines: { allow: boolean; deny: boolean }[] };
  held?: { ref: string; title: string };
  /** The card of every held-back ticket of one epic (`taskId` is the epic's id): its keys approve the epic, which releases them. */
  heldEpic?: { title: string; refs: string[] };
};

/** An agent's session open over the Fleet (`w`): who, and how many lines back from the newest the view is (0: following the tail). */
export type PaneWatch = { agent: WatchAgent; scroll: number };

/** A launched process's log open over the Fleet (`o`): which process, by name, and how many lines back from the newest the view is (0: following the tail). */
export type PaneLaunchLog = { name: string; scroll: number };

/**
 * What `stop` mode asks to stop: the launched process, by name, and the ticket or epic it is for.
 * `keeper`: the board's keeper instead, by its pid; `ref` is then what it keeps (`the board`, or the epic's title).
 */
export type StopTarget = { name: string; ref: string; keeper?: { pid: number } };

/** A proposed epic's plan, open in the section it was opened from. */
export type PanePlan = {
  epicId: string;
  /** Where `i` opened it: it shows there, and the keys act on it there. Esc goes back to that section's row. */
  from: "waiting" | "board";
  /** Index of the selected ticket in the plan's list. */
  selected: number;
  /**
   * Where the view is, read top-down as one document: absent at the plan's top
   * (just opened); a landmark (PLAN_LANDMARKS) after j from the top; `tickets`
   * once j reaches the first ticket, where `selected` moves. k walks back.
   */
  at?: PlanStop;
  /** At a landmark whose block is taller than the view, or at the top taller than the view: how many lines j has scrolled into it. */
  into?: number;
  /** At a landmark or the top: the block's lines below the view and one j's scroll, as the screen last drew it (withPlanBlock). */
  block?: { more: number; step: number };
  /** The plan's ticket opened in full, by id; absent: the plan. Its scroll is `boardScroll`. */
  open?: string;
  /** It is the plan of an epic that started without the owner (opened from its pop-up, startedKey, or by yieldBoardPlan): its action block says STARTED. */
  started?: true;
};

export type PaneUi = {
  mode: PaneMode;
  /** The focused section. */
  section: PaneSection;
  /** Index of the selected row in the focused section. */
  selected: number;
  /** The selected row is shown in full under the board. */
  expanded: boolean;
  /** How many rows each section has, from the newest state (`withRows`). */
  rows: PaneRows;
  /** The question cards, in the order the pane shows them (`withState`). */
  cards: UiCard[];
  /** Index of the card on screen. */
  card: number;
  /** Index of the one line on the card the answer keys act on; absent: every line. */
  picked?: number;
  /** Why the answer keys do nothing in this process; absent when they work. */
  answerBlocked?: string;
  /** The prompt being typed in `prompt` mode, and the text being confirmed in `confirm` mode. */
  prompt?: PanePrompt;
  /** The waiting section's rows below the cards, from the newest state (`withState`). */
  approvals: ApprovalRow[];
  /** What `approve` mode asks to approve. */
  approving?: ApproveTarget;
  /** `Y` on a held-back ticket's card: the approval also saves an allow rule per thing that tripped. */
  approvingAlways?: true;
  /** `y` on a landing card: `approve` mode asks to let these questions through once, saving no rule; `ref` names the ticket. */
  answeringOnce?: { ids: string[]; ref: string; check?: true };
  /** What `reject` mode asks to reject, and the reason typed for it; `always`: the reason also becomes a deny rule (N on a held-back card). */
  rejecting?: { target: RejectTarget; reason: string; always?: true };
  /** Every row of "Your rules", active then retired, from the newest state (`withState`); the filter picks from these. */
  ruleRows: RuleRow[];
  /** The filter "Your rules" is narrowed by, once Enter kept it; absent: none. */
  ruleFilter?: string;
  /** What `move` mode lists or asks about. */
  moving?: PaneMoving;
  /** The Working rows' ticket ids, in the order Working lists them (without the Fleet), from the newest state (`withState`). */
  working: string[];
  /** Proposed ticket rows under Waiting on you picked with space, by id, in the order picked: `A` and `X` act on them all. */
  marked: string[];
  /** What `batch` mode asks about. */
  batch?: PaneBatch;
  /** The Board's epics and tickets, from the newest state (`withState`). */
  board: BoardModel;
  /** The Board's selected row, by `boardRowKey`; while Board has the focus, `selected` is its index. */
  boardKey?: string;
  /** The filter the Board is narrowed by, once Enter kept it; absent: none. */
  boardFilter?: string;
  /** Epics folded (true) or unfolded (false) by hand with `i`, by epic id. */
  boardFolds: Record<string, boolean>;
  /** The ticket opened in full on the Board, by id; absent: the list. */
  boardOpen?: string;
  /** How many lines the open ticket (on the Board, or from a plan) is scrolled (the screen keeps it within the view). */
  boardScroll: number;
  /** A proposed epic's plan; absent: none open. */
  plan?: PanePlan;
  /** The epics whose plan was closed with Esc under "Waiting on you": their plan does not show there by itself again (`i` on the row still opens it). */
  planClosed?: string[];
  /**
   * The epics that started and are not yet announced, oldest first: the first
   * is the pop-up on screen (startedShown). An epic is added by the board read
   * that first shows it approved (startedEpics).
   */
  started?: string[];
  /** The epics approved from this pane: their start is the owner's own act and is not announced. */
  approvedHere?: string[];
  /** The board the last applied state was read from: an epic starts only against an earlier read of the same board. */
  seenBoard?: string;
  /**
   * Behaviour on the main view: the plan `m` was pressed on, and how many
   * times since its first machine (the screen wraps it after the last).
   * Absent: the first machine. Dropped once another plan is the one shown.
   */
  behave?: { epicId: string; machine: number };
  /** With Behaviour focused: lines of its machine scrolled off the top (the screen keeps it within the machine, index.ts). */
  behaveScroll?: number;
  /** The list of boards on the server, open over the whole screen (`b`); absent: closed. */
  boards?: BoardListView;
  /** The Fleet's cards in the order j/k move over them, from the newest state (`withState`); empty without the Fleet's read. */
  fleet: FleetPick[];
  /** The Fleet's selected card, by agent name: it stays on that agent when the cards change. */
  fleetKey?: string;
  /** An agent's session open over the Fleet; absent: none. */
  watch?: PaneWatch;
  /** A launched process's log open over the Fleet; absent: none. */
  launchLog?: PaneLaunchLog;
  /** What `stop` mode asks to stop. */
  stopping?: StopTarget;
  /** What `compose` mode asks to add. */
  composing?: TaskDraft;
  /** The board's documents, open over the whole screen (`d`): the list, or one tab; absent: closed. */
  docs?: DocsView;
  /** The board's settings, open over the whole screen (`s`); absent: closed. */
  settings?: SettingsView;
  /** The app chart, open over the whole screen (`c`); absent: closed. */
  appChart?: AppChartView;
  /** The workspace's repos, open over the whole screen (`v`), over everything else; absent: closed. */
  repos?: ReposView;
  /** What `seed` mode asks to add: one task per region, to chart what is already built (`S` on an empty app chart). */
  seeding?: { regions: SeedRegion[] };
  /** What `policy` mode lists (no `to` yet: the four policies) or asks about (`to`: a `y` sends it). */
  policyChange?: { from: ApprovalPolicy; to?: ApprovalPolicy };
  /** What `board` mode asks a `y` for, in the board list. */
  boardChange?: BoardChange;
  /** The home screen, open over everything (`H`, or at start with no single board to open): the selected row of its menu. Absent: closed. */
  home?: { selected: number };
  /** This folder's boards, newest used first, as home lists them: set by the screen at start and when one is recorded. */
  homeBoards?: HomeBoard[];
  /** The offer of approve by exception under Waiting on you (settings.ts offerFor): set by the screen once the board's policy is read. Absent: not shown. */
  offer?: PolicyOffer;
  /** The offer to turn a correction into a rule (`R`): set by the screen with the footer of a rejection or a send-back with a reason, gone with that footer. */
  ruleOffer?: { source: CorrectionSource; repoName?: string };
  /** The rule being made from a correction: kept across its steps (prompt and `ruleForm` mode). */
  ruleForm?: PaneRuleForm;
  /** The rows the screen shows (set by the screen, `withViewRows`): what Ctrl-d moves half of and Ctrl-f all of. Absent: 20. */
  viewRows?: number;
  /** When a first `g` was pressed (ms), while a second one within GG_MS goes to the top (`gg`). Absent: none pending. */
  gAt?: number;
};

/**
 * A change to a board from the board list that a `y` sends: make one, or
 * forget one for the folder it is listed under (`F`; `folder` is that folder,
 * short). A rename is not one: Enter on the new name sends it.
 */
export type BoardChange =
  | { kind: "create"; name: string }
  | { kind: "forget"; code: string; name: string; folder: string };

/** Something the screen must do, beyond drawing the new ui. */
export type PaneIntent =
  | { type: "quit" }
  /** Write this answer for every question in `ids`. */
  | { type: "answer"; ids: string[]; answer: Answer }
  /** Undo this run's last answer that wrote a rule, its last proposed rule saved or dismissed, or its last suggested rule dismissed, whichever came last. */
  | { type: "undo" }
  /** Approve this proposed epic or ticket (the owner pressed A, or y on a held-back card, then y). `always`: Y on the card, so an allow rule is saved too. */
  | { type: "approve"; target: ApproveTarget; always?: true }
  /** Reject this proposed epic or ticket with this reason (X, or n on a held-back card, the reason, Enter, then y). `always`: N on the card, so a deny rule is saved too. */
  | { type: "reject"; target: RejectTarget; reason: string; always?: true }
  /** Retire this rule, or bring it back (the owner pressed x on it, at once). */
  | { type: "rule"; target: RuleTarget }
  /** Approve, or reject with this reason, every one of these tickets in one request (the owner picked them, pressed A or X, then y). */
  | { type: "batch"; verb: "approve" | "reject"; tickets: BatchTicket[]; reason?: string }
  /** Make this move on this ticket, with this note (the owner pressed M, a number, Enter, then y). */
  | { type: "move"; target: MoveTarget; move: MoveOption; note: string }
  /** Read this ticket in full: it was just opened on the Board, or from a plan. */
  | { type: "ticket"; id: string }
  /** Read this epic and its tickets whole: its plan was just opened. */
  | { type: "plan"; epicId: string }
  /** Read the list of boards on the server: it was just opened. */
  | { type: "boards" }
  /** Switch the pane to this board (Enter on it in the board list, or a board on home): the screen records it for this folder. */
  | { type: "switch"; code: string; name: string }
  /** Drop this board's entry for this folder (short) from folders.json (`F` in the board list, then y). */
  | { type: "forgetBoard"; code: string; name: string; folder: string }
  /** Start reading this agent's session: it was just opened over the Fleet. */
  | { type: "watch"; agent: WatchAgent }
  /** Start reading this launched process's log: it was just opened over the Fleet. */
  | { type: "launchLog"; name: string }
  /** Stop this launched process (the owner pressed T, then y). */
  | { type: "stopLaunch"; name: string }
  /** Stop the board's keeper, the one with this pid (the owner pressed T on the keeper line, then y). Its workers are not stopped. */
  | { type: "stopKeeper"; pid: number }
  /** Read the board's list of documents: it was just opened (`d`). */
  | { type: "docs" }
  /** Read the app chart tab: it was just opened (`c`). */
  | { type: "appChart" }
  /** Ask for the regions to chart, in the owner's editor, pre-filled from the repo (`S` on an empty app chart). */
  | { type: "seedRegions" }
  /** Add one task per region, each asking for its built charts (the owner pressed y). */
  | { type: "seed"; regions: SeedRegion[] }
  /** Write the app chart to one HTML file and open it (`o` on the app chart). */
  | { type: "chartHtml" }
  /** Read this document tab's notes: it was just opened from the list. */
  | { type: "doc"; id: string }
  /** Open the selected note of the open tab in the owner's editor (`e`). */
  | { type: "editNote" }
  /** Save this changed note. The screen sends it itself when the owner's editor returns the note changed; no key makes it. */
  | { type: "saveNote"; draft: NoteDraft }
  /** Add this task, for agents or as the owner's todo (the owner pressed N, typed it, then y or h). */
  | { type: "create"; draft: TaskDraft; assignee: TaskAssignee }
  /** Read the board's settings: they were just opened (`s`), or the policy just changed. */
  | { type: "settings" }
  /** List the workspace's repos and read them: the view was just opened (`v`). */
  | { type: "repos" }
  /** A full read of one repo, its local branches for the base picker, or a setting saved (the owner pressed y). */
  | ReposAsk
  /** Change the approval policy from `from` to `to` (the owner pressed P, a number, then y or typed its name). */
  | { type: "policy"; from: ApprovalPolicy; to: ApprovalPolicy }
  /** The name typed to confirm was not the policy's: nothing is sent, and the footer says so. */
  | { type: "policyMismatch"; typed: string; to: ApprovalPolicy }
  /** Make a board with this name on this policy (the owner pressed N in the board list or n on home, typed it, Enter, then y for approve by exception or e for epic). */
  | { type: "createBoard"; name: string; policy: ApprovalPolicy }
  /** Hide the offer of approve by exception for this board from now on (x on it). */
  | { type: "dismissOffer"; code: string }
  /** Rename this board (R in the board list, the new name, Enter, then y). */
  | { type: "renameBoard"; code: string; from: string; to: string }
  /** Read what this board holds before asking to delete it (D in the board list). */
  | { type: "deleteCheck"; code: string; name: string }
  /** Delete this board (its code typed out, then Enter). */
  | { type: "deleteBoard"; code: string; name: string }
  /** The code typed to confirm a delete was not the board's: nothing is sent. */
  | { type: "deleteMismatch"; typed: string; code: string }
  /** Read what a rule from this correction could match: the form just opened (`R`). */
  | { type: "ruleCandidates"; source: CorrectionSource }
  /** Build the form's rule, check it against its example and replay it: the form reached its review. */
  | { type: "ruleReview"; form: PaneRuleForm }
  /** Save the form's rule (the owner pressed y at its review). */
  | { type: "ruleSave"; form: PaneRuleForm }
  /** Take a suggested rule, or dismiss it in this repo (a or x on its row in Rules, at once; u puts a dismissal back). */
  | { type: "suggestion"; action: "accept" | "dismiss"; suggestion: Suggestion }
  /** Save a proposed rule, or dismiss it (a or x on its row under Waiting, at once). */
  | ProposalIntent
  /** Switch a proposed rule, or a rule in force, between ask and deny (f on it, at once; f again switches it back). */
  | { type: "verdict"; of: "proposal" | "rule"; id: string };

/** A key as `node:readline`'s keypress event reports it. */
export type PaneKey = { name?: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };

export type KeyResult = { ui: PaneUi; intent?: PaneIntent };

type Binding = (ui: PaneUi, key: PaneKey) => KeyResult;

/** The ui a pane starts with. `answerBlocked` is the terminal check's reason, when it refuses. */
export function initialUi(opts: { answerBlocked?: string } = {}): PaneUi {
  return {
    mode: "browse",
    section: "waiting",
    selected: 0,
    expanded: false,
    rows: { waiting: 0, board: 0, behave: 0, working: 0, recent: 0, rules: 0 },
    cards: [],
    card: 0,
    approvals: [],
    ruleRows: [],
    board: EMPTY_BOARD,
    boardFolds: {},
    boardScroll: 0,
    fleet: [],
    working: [],
    marked: [],
    ...(opts.answerBlocked ? { answerBlocked: opts.answerBlocked } : {}),
  };
}

/** The rows each section of `state` has, as the renderer indexes them. */
export function rowsOf(state: PaneState): PaneRows {
  return {
    waiting: waitingRows(state),
    // Unfiltered, with nothing selected or folded by hand: the list as it first shows.
    board: boardRows(boardModel(state)).length,
    // Behaviour has no rows: j/k scroll its machine.
    behave: 0,
    // The Fleet's cards when the read has them (the live screen), else Working's rows.
    working: state.fleet ? fleetPicks(state).length : state.working.length,
    // One row per landing, as Recent groups the fires.
    recent: recentEntries(state).length,
    // The active rules, then the retired ones, as the section lists them (unfiltered).
    rules: ruleList(state.rules, state.suggestions).length,
  };
}

/** The filter prompt is open on `section` (not on the board list over it). */
const filtering = (ui: PaneUi, section: PaneSection) => ui.mode === "prompt" && ui.prompt?.purpose.kind === "filter" && !ui.boards && !ui.docs && ui.section === section;

/** The filter on "Your rules" right now: the prompt's text while it is being typed, else the one kept. */
export function ruleFilterOf(ui: PaneUi): string {
  return filtering(ui, "rules") ? ui.prompt!.text : (ui.ruleFilter ?? "");
}

/** The filter on the Board right now: the prompt's text while it is being typed, else the one kept. */
export function boardFilterOf(ui: PaneUi): string {
  return filtering(ui, "board") ? ui.prompt!.text : (ui.boardFilter ?? "");
}

/** How the Board is looked at right now: what `boardRows` and the renderer take. */
export function boardViewOf(ui: PaneUi): BoardView {
  const filter = boardFilterOf(ui);
  return { ...(filter ? { filter } : {}), folds: ui.boardFolds, ...(ui.boardKey ? { selected: ui.boardKey } : {}) };
}

/** The Board's rows as they show now: what `selected` indexes there. */
export function shownBoardRows(ui: PaneUi): BoardRow[] {
  return boardRows(ui.board, boardViewOf(ui));
}

/** The Board's selected row; none in another section. */
export function selectedBoardRow(ui: PaneUi): BoardRow | undefined {
  if (ui.section !== "board" || !ui.boardKey) return undefined;
  return shownBoardRows(ui).find((r) => boardRowKey(r) === ui.boardKey);
}

/**
 * What the selected Board row is, as an action on it needs it: an epic or a
 * ticket, its id, its state, its ref and title. With a ticket open: that
 * ticket. None outside the Board.
 */
export type BoardTarget = { kind: "epic" | "ticket"; id: string; state: string; ref?: string; title: string };

export function boardTarget(ui: PaneUi): BoardTarget | undefined {
  if (ui.section !== "board") return undefined;
  if (planOpen(ui)) return planTarget(ui);
  if (ui.boardOpen) {
    const t = everyBoardTicket(ui.board).find((x) => x.id === ui.boardOpen);
    return t ? { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title } : undefined;
  }
  const row = selectedBoardRow(ui);
  if (!row) return undefined;
  if (row.kind === "epic") return { kind: "epic", id: row.id, state: row.epic.state, title: row.epic.title };
  const t = row.ticket;
  return { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title };
}

// ── the plan ──

/** The plan, when it is open in the focused section; none when another section has the focus. */
export function planOpen(ui: PaneUi): PanePlan | undefined {
  return ui.plan && ui.plan.from === ui.section ? ui.plan : undefined;
}

/** The epic the open plan is of, as the Board has it. */
export function planEpic(ui: PaneUi): BoardEpic | undefined {
  return ui.plan ? ui.board.epics.find((e) => e.id === ui.plan!.epicId) : undefined;
}

/** The plan's tickets, in the order it lists them. */
export function planTickets(ui: PaneUi): PaneTicketRow[] {
  return planEpic(ui)?.tickets ?? [];
}

/** The plan's selected ticket. */
export function planSelectedTicket(ui: PaneUi): PaneTicketRow | undefined {
  const p = planOpen(ui);
  if (!p) return undefined;
  const list = planTickets(ui);
  return list[Math.max(0, Math.min(list.length - 1, p.selected))];
}

/** What an action on the open plan acts on: the ticket open in full, else the epic. None with no plan open here. */
export function planTarget(ui: PaneUi): BoardTarget | undefined {
  const p = planOpen(ui);
  if (!p) return undefined;
  if (p.open) {
    const t = planTickets(ui).find((x) => x.id === p.open);
    return t ? { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title } : undefined;
  }
  const e = planEpic(ui);
  return e ? { kind: "epic", id: e.id, state: e.state, title: e.title } : undefined;
}

/** The ticket shown in full, wherever: from a plan, else on the Board. At most one is open at a time. */
export function openTicketId(ui: PaneUi): string | undefined {
  return ui.appChart?.open?.id ?? ui.plan?.open ?? ui.boardOpen;
}

/** Open the plan of `epicId` in `from`, its first ticket selected, and ask the screen to read it. */
function openPlan(ui: PaneUi, epicId: string, from: PanePlan["from"]): KeyResult {
  // One ticket open at a time: a ticket open on the Board closes.
  return {
    ui: { ...ui, plan: { epicId, from, selected: 0 }, boardOpen: undefined, boardScroll: 0, expanded: false, picked: undefined },
    intent: { type: "plan", epicId },
  };
}

const withPlan = (ui: PaneUi, plan: PanePlan | undefined): PaneUi => ({ ...ui, plan });

/** The proposed epics waiting for approval, as their rows list them, that the Board has. */
function waitingPlanIds(ui: PaneUi): string[] {
  const known = new Set(ui.board.epics.map((e) => e.id));
  return ui.approvals.flatMap((r) => (r.kind === "epic" && known.has(r.id) ? [r.id] : []));
}

/**
 * A proposed epic waiting on the owner is shown as its plan without a key: what
 * he is asked to approve is its description, its machine and its tickets, not
 * a row with a title. Only with "Waiting on you" focused and nothing but
 * plans waiting there: no card to answer (a question holds work in flight and
 * comes first), no ticket row (the plan would hide it), no row shown in full,
 * no prompt, no view over the pane, no plan already open anywhere. With
 * anything else waiting the rows stay, each epic's row with the start of its
 * description under it (render.ts). The selected row's epic when it is one,
 * else the first. An epic whose plan was closed with Esc is not shown by
 * itself again. The screen reads the plan it finds open (index.ts followPlan).
 */
export function withWaitingPlan(ui: PaneUi): PaneUi {
  if (ui.mode !== "browse" || ui.section !== "waiting" || ui.plan || ui.cards.length || ui.marked.length || ui.expanded) return ui;
  if (ui.approvals.some((r) => r.kind !== "epic")) return ui;
  if (ui.repos || ui.boards || ui.home || ui.appChart || ui.docs || ui.settings || ui.watch || ui.launchLog) return ui;
  const closed = new Set(ui.planClosed ?? []);
  const ids = waitingPlanIds(ui).filter((id) => !closed.has(id));
  if (!ids.length) return ui;
  const row = ui.approvals[ui.selected];
  const epicId = row?.kind === "epic" && ids.includes(row.id) ? row.id : ids[0];
  return { ...ui, plan: { epicId, from: "waiting", selected: 0 }, selected: Math.max(0, ui.approvals.findIndex((r) => r.kind === "epic" && r.id === epicId)), picked: undefined };
}

/**
 * What the screen last drew of the plan's block at a landmark, or of its top
 * taller than the view (render.ts PaneLayout `planBlock`): kept on the plan so
 * j knows whether the block goes on below the view. At the top the scroll
 * drawn (`into`, kept within the top) is kept too. Absent (not at a landmark
 * or the top, or it all fits): cleared, and at the top no scroll.
 */
export function withPlanBlock(ui: PaneUi, block: { more: number; step: number; into?: number } | undefined): PaneUi {
  const p = ui.plan;
  if (!p) return ui;
  const top = !p.at && !p.selected && !p.open;
  const keep = block && (top || (p.at && p.at !== "tickets" && !p.open)) ? { more: block.more, step: block.step } : undefined;
  const into = top ? (keep ? (block?.into ?? 0) : 0) : (p.into ?? 0);
  if ((keep?.more === p.block?.more && keep?.step === p.block?.step) && into === (p.into ?? 0)) return ui;
  const { block: _was, into: _into, ...rest } = p;
  return withPlan(ui, { ...rest, ...(keep ? { block: keep } : {}), ...(into ? { into } : {}) });
}

/**
 * `p`: open the plan of an epic in any state: the selected epic heading on the
 * Board, the epic of the selected ticket there, or the selected epic row under
 * Waiting on you. Nothing elsewhere, or with a plan already open here.
 */
const openPlanOf: Binding = (ui) => {
  if (planOpen(ui)) return { ui };
  // Behaviour focused: the plan whose machine it draws, whole, on the Board.
  if (ui.section === "behave") {
    const epic = behavePlanOf(ui);
    return epic ? openPlan(syncBoard({ ...ui, section: "board", selected: 0, behaveScroll: undefined }), epic.id, "board") : { ui };
  }
  if (ui.section === "board" && !ui.boardOpen) {
    const row = selectedBoardRow(ui);
    const epicId = row?.kind === "epic" ? row.id : row?.ticket.epicId;
    return epicId && ui.board.epics.some((e) => e.id === epicId) ? openPlan(ui, epicId, "board") : { ui };
  }
  const row = ui.section === "waiting" ? ui.approvals[ui.selected] : undefined;
  return row?.kind === "epic" ? openPlan(ui, row.id, "waiting") : { ui };
};

// ── Behaviour: the shown plan's machines, one at a time ──

/**
 * The plan whose machines the main view draws (render.ts `behavePlan`), from
 * where the selection is now: the Board's selected row or its open ticket
 * while the Board has the focus, the selected row under Waiting on you.
 */
export function behavePlanOf(ui: PaneUi): BoardEpic | undefined {
  // Behaviour itself focused: the plan it showed when the focus arrived, while that plan still carries a chart.
  if (ui.section === "behave") return behavePlan(ui.board, { section: "behave", ...(ui.behave ? { pinned: ui.behave.epicId } : {}) });
  if (ui.section === "board") {
    const boardKey = ui.boardOpen ? boardRowKey({ kind: "ticket", id: ui.boardOpen }) : ui.boardKey;
    return behavePlan(ui.board, { section: "board", ...(boardKey ? { boardKey } : {}) });
  }
  const approval = ui.section === "waiting" ? ui.approvals[ui.selected] : undefined;
  return behavePlan(ui.board, { section: ui.section, ...(approval ? { approval } : {}) });
}

/**
 * `m`: the next machine of the plan the main view draws. Only the count
 * moves here; the screen knows how many machines there are and wraps after
 * the last. Nothing with a plan open (it draws them all) or with no plan
 * that carries a chart.
 */
const stepMachine = (by: number): Binding => (ui) => {
  if (planOpen(ui)) return { ui };
  const epic = behavePlanOf(ui);
  if (!epic) return { ui };
  return { ui: { ...ui, behave: { epicId: epic.id, machine: (ui.behave?.epicId === epic.id ? ui.behave.machine : 0) + by }, behaveScroll: undefined } };
};
const nextMachine = stepMachine(1);

/**
 * Whether tab stops on Behaviour: the main view draws a machine there (a plan
 * that carries a chart, and no plan open over the section). The one line that
 * says a plan has no machine is not a stop.
 */
export function behaveStop(ui: PaneUi): boolean {
  return !ui.plan && !!behavePlanOf(ui);
}

/**
 * The cycle position belongs to the plan it was set on: once another plan is
 * the one shown (the selection moved, or the board changed), it is dropped, so
 * every plan starts at its first machine each time it comes on screen.
 */
function syncBehave(ui: PaneUi): PaneUi {
  if (ui.section === "behave") {
    // The focus is on Behaviour and the plan it kept is still drawn: nothing moves.
    if (ui.behave && !ui.plan && behavePlanOf(ui)?.id === ui.behave.epicId) return ui;
    // Its plan lost its machine, left the board, or a plan opened over it: the focus goes back to the Board.
    const { behave: _gone, behaveScroll: _scroll, ...rest } = ui;
    return syncBoard({ ...rest, section: "board", selected: 0 });
  }
  if (!ui.behave || behavePlanOf(ui)?.id === ui.behave.epicId) return ui.behaveScroll === undefined ? ui : { ...ui, behaveScroll: undefined };
  const { behave: _gone, behaveScroll: _scroll, ...rest } = ui;
  return rest;
}

/** `i` in a plan: open the selected ticket in full (and ask the screen to read it); again, back to the plan. */
function planInfo(ui: PaneUi, p: PanePlan): KeyResult {
  if (p.open) return { ui: { ...withPlan(ui, { ...p, open: undefined }), boardScroll: 0 } };
  const t = planSelectedTicket(ui);
  if (!t) return { ui };
  return { ui: { ...withPlan(ui, { ...p, open: t.id }), boardOpen: undefined, boardScroll: 0 }, intent: { type: "ticket", id: t.id } };
}

/**
 * The ui with the Board's selection made whole: `boardKey` names a row that is
 * on screen, and while Board has the focus `selected` is its index. A key that
 * is gone (the ticket left, or the filter hides it) moves to the row now at
 * `near` (the old index), else to where the Board starts.
 */
function syncBoard(ui: PaneUi, near?: number): PaneUi {
  const view = boardViewOf(ui);
  let rows = boardRows(ui.board, view);
  let key = ui.boardKey;
  let i = key ? rows.findIndex((r) => boardRowKey(r) === key) : -1;
  if (i < 0) {
    key = rows.length ? (near !== undefined && key ? boardRowKey(rows[Math.max(0, Math.min(rows.length - 1, near))]) : defaultBoardKey(ui.board, view)) : undefined;
    rows = boardRows(ui.board, { ...view, selected: key });
    i = key ? rows.findIndex((r) => boardRowKey(r) === key) : -1;
  }
  const next = { ...ui, boardKey: key };
  return ui.section === "board" ? { ...next, selected: Math.max(0, i) } : next;
}

/** The rows of "Your rules" the filter leaves, in the order the section shows them: what `selected` indexes there. */
export function shownRuleRows(ui: PaneUi): RuleRow[] {
  return filterRules(ui.ruleRows, ruleFilterOf(ui));
}

/** The rule row selected in "Your rules"; none in another section. */
export function selectedRuleRow(ui: PaneUi): RuleRow | undefined {
  return ui.section === "rules" ? shownRuleRows(ui)[ui.selected] : undefined;
}

/** The proposed rule whose row is selected under Waiting; none in another section, or with a plan open there. */
export function selectedWaitingRule(ui: PaneUi): PaneProposal | undefined {
  if (ui.section !== "waiting" || planOpen(ui)) return undefined;
  const row = ui.approvals[ui.selected];
  return row?.kind === "rule" ? row.proposal : undefined;
}

/** Rows the selection moves over in the focused section; in "Your rules", those the filter leaves. */
const rowCount = (ui: PaneUi): number =>
  ui.section === "board" ? shownBoardRows(ui).length : ui.section === "rules" && ruleFilterOf(ui).trim() ? shownRuleRows(ui).length : (ui.rows[ui.section] ?? 0);

const clampSelected = (ui: PaneUi): PaneUi => {
  const last = Math.max(0, rowCount(ui) - 1);
  const selected = Math.max(0, Math.min(last, ui.selected));
  return selected === ui.selected ? ui : { ...ui, selected };
};

/** The ui with new row counts (after a new state), the selection kept in bounds. */
export function withRows(ui: PaneUi, rows: PaneRows): PaneUi {
  return clampSelected({ ...ui, rows });
}

/**
 * The ui with new cards. The card on screen stays on screen while its ticket
 * still has open questions; when it has none left (it was just answered), the
 * card after it takes its place. A picked line stays picked only while the
 * card still holds the same lines.
 */
export function withCards(ui: PaneUi, cards: UiCard[]): PaneUi {
  const was = ui.cards[ui.card];
  const same = was ? cards.findIndex((c) => c.taskId === was.taskId) : -1;
  const card = same >= 0 ? same : Math.max(0, Math.min(ui.card, cards.length - 1));
  const keepPick = same >= 0 && ui.picked !== undefined && cards[same].ids.join("\n") === was.ids.join("\n");
  return { ...ui, cards, card, picked: keepPick ? ui.picked : undefined };
}

/**
 * `next` (a ui whose rule rows or filter changed) with the selection in "Your
 * rules" kept on the rule `ui` had selected: the same rule in the same list,
 * else the same id in the other list (it was just retired or brought back),
 * else the same place, kept in bounds.
 */
function keepRule(ui: PaneUi, next: PaneUi): PaneUi {
  const was = selectedRuleRow(ui);
  if (!was || next.section !== "rules") return next;
  const rows = shownRuleRows(next);
  let i = rows.findIndex((r) => r.id === was.id && r.kind === was.kind);
  if (i < 0) i = rows.findIndex((r) => r.id === was.id);
  return i >= 0 ? { ...next, selected: i } : next;
}

/**
 * The ui after a new state: the row counts, the question cards, the approval
 * rows, the rule rows and the Board from `state`. The Board's selection stays
 * on the same epic or ticket, else moves to the nearest row; an open ticket
 * stays open, scrolled where it was.
 */
export function withState(ui: PaneUi, state: PaneState): PaneUi {
  // One sequence: the landing questions first, then the held-back tickets.
  const cards: UiCard[] = [
    ...questionCards(state.waitingOnYou.questions).map((c) => {
      // Saving a rule needs the rules file: when it cannot be read, no Y or N.
      const rules = state.rules?.error ? undefined : (state.rules?.rules ?? []);
      const can = (qs: typeof c.questions) =>
        rules ? { allow: canSaveRules(qs, "allow", rules), deny: canSaveRules(qs, "deny", rules) } : { allow: false, deny: false };
      return {
        taskId: c.taskId,
        ids: c.questions.map((q) => q.id),
        ref: c.ref,
        save: { ...can(c.questions), lines: c.questions.map((q) => can([q])) },
      };
    }),
    ...heldEntries(state).map((e) =>
      e.kind === "epic"
        ? { taskId: e.group.epicId, ids: [], heldEpic: { title: e.group.title, refs: e.group.tickets.map((t) => t.ref) } }
        : { taskId: e.ticket.id, ids: [], held: { ref: e.ticket.ref, title: e.ticket.title } }
    ),
  ];
  const next = keepRule(ui, {
    ...withCards(ui, cards),
    approvals: approvalRows(state),
    ruleRows: ruleList(state.rules, state.suggestions),
    board: boardModel(state),
    fleet: state.fleet ? fleetPicks(state) : [],
    working: state.working.map((w) => w.taskId),
  });
  // A log stays open only while the state still has its process, or the keeper still names it as a gave-up ticket's.
  if (next.launchLog && !state.launches?.some((l) => l.name === next.launchLog?.name) && !next.fleet.some((p) => p.launch?.name === next.launchLog?.name)) next.launchLog = undefined;
  // A pick stays only while its ticket is still a proposed row here.
  const rows = new Set(next.approvals.flatMap((r) => (r.kind === "ticket" ? [r.id] : [])));
  if (ui.marked.some((id) => !rows.has(id))) next.marked = ui.marked.filter((id) => rows.has(id));
  const board = state.offline ? ui.seenBoard : (state.code ?? state.canvas?.code ?? ui.seenBoard);
  const synced = syncBehave(syncFleet(syncBoard(withRows(withStarted(ui, { ...yieldBoardPlan(ui, next), ...(board ? { seenBoard: board } : {}) }), rowsOf(state)), ui.section === "board" ? ui.selected : undefined)));
  // An epic that is no longer waiting is forgotten: proposed again later, its plan shows again.
  const waiting = new Set(waitingPlanIds(synced));
  const closed = synced.planClosed?.filter((id) => waiting.has(id));
  return withWaitingPlan(closed?.length === synced.planClosed?.length ? synced : { ...synced, planClosed: closed?.length ? closed : undefined });
}

/** The epics on `next`'s Board that `was`'s Board did not have. None on a board's first read: everything is new then. */
export function arrivedEpics(was: PaneUi, next: PaneUi): BoardEpic[] {
  if (!was.board.epics.length) return [];
  const known = new Set(was.board.epics.map((e) => e.id));
  return next.board.epics.filter((e) => !known.has(e.id));
}

/**
 * A plan left open on the Board gives way to a newer one. A plan opened there
 * stays open after its approval (the Board's list is under it), so without
 * this the next plan never shows on the Board: it is the old one, finished,
 * for as long as the pane runs. When an epic arrives and the plan open on the
 * Board is no longer one to review (approved, finished, or gone), the Board
 * shows the arrival's plan: the proposed one when there is one, else the
 * newest. A plan still proposed stays (it is being read), and so does a plan
 * with a ticket open in full. The screen reads the new plan (index.ts).
 */
function yieldBoardPlan(was: PaneUi, next: PaneUi): PaneUi {
  const p = next.plan;
  if (!p || p.from !== "board" || p.open) return next;
  const arrived = arrivedEpics(was, next);
  if (!arrived.length) return next;
  if (next.board.epics.find((e) => e.id === p.epicId)?.state === "proposed") return next;
  const to = arrived.find((e) => e.state === "proposed") ?? arrived[arrived.length - 1];
  return { ...next, plan: { epicId: to.id, from: "board", selected: 0, ...(to.state === "approved" ? { started: true as const } : {}) }, boardScroll: 0 };
}

/**
 * The epics this read shows started: approved with work still open, and not
 * approved on the read before (absent then, or still proposed). Born approved
 * under `auto`, or approved somewhere else. None on the first read of a board
 * (everything is new then), and not one approved from this pane.
 */
export function startedEpics(was: PaneUi, next: PaneUi): BoardEpic[] {
  if (!was.seenBoard || was.seenBoard !== next.seenBoard) return [];
  const before = new Map(was.board.epics.map((e) => [e.id, e.state]));
  const here = new Set(next.approvedHere ?? []);
  return next.board.epics.filter((e) => e.state === "approved" && !e.drained && before.get(e.id) !== "approved" && !here.has(e.id));
}

/**
 * An epic that started (startedEpics) has work under way that nothing put in
 * front of the owner: it joins the queue of starts to announce. The pop-up for
 * the first of them is drawn over whatever is on screen (startedShown). An
 * epic no longer on the board, or finished before its turn, leaves the queue.
 */
function withStarted(was: PaneUi, next: PaneUi): PaneUi {
  const open = new Set(next.board.epics.filter((e) => e.state === "approved" && !e.drained).map((e) => e.id));
  const queued = (next.started ?? []).filter((id) => open.has(id));
  const added = startedEpics(was, next).map((e) => e.id).filter((id) => !queued.includes(id));
  const started = [...queued, ...added];
  if (!started.length) return next.started ? { ...next, started: undefined } : next;
  return { ...next, started };
}

/** The epic whose start is announced on screen now, and how many wait behind it. Only while browsing: a prompt or a question being answered keeps its keys. */
export function startedShown(ui: PaneUi): { epicId: string; of: number } | undefined {
  return ui.mode === "browse" && ui.started?.length ? { epicId: ui.started[0], of: ui.started.length } : undefined;
}

/**
 * A key with a start announced. Enter or `i`: its plan, on the Board, marked
 * started, whatever was open over the pane closed. Any other key: the pop-up
 * closes and the key does nothing else. Either way the next start is shown.
 */
function startedKey(ui: PaneUi, name: string): KeyResult {
  const [epicId, ...rest] = ui.started ?? [];
  const closed: PaneUi = { ...ui, started: rest.length ? rest : undefined };
  if (name !== "return" && name !== "enter" && name !== "i") return { ui: closed };
  const { repos: _r, boards: _b, home: _h, appChart: _c, docs: _d, settings: _s, watch: _w, launchLog: _l, ...under } = closed;
  return {
    ui: syncBoard({ ...under, section: "board", plan: { epicId, from: "board", selected: 0, started: true }, boardScroll: 0, boardOpen: undefined, expanded: false, picked: undefined }),
    intent: { type: "plan", epicId },
  };
}

/**
 * The Fleet's selection made whole: on the card `fleetKey` names while it is
 * there, else on the card now at the selected place. A launched process's own
 * row that is gone because its agent now has a card: on that card.
 */
function syncFleet(ui: PaneUi): PaneUi {
  if (ui.section !== "working" || !ui.fleet.length) return ui;
  let i = ui.fleetKey ? ui.fleet.findIndex((c) => c.name === ui.fleetKey) : -1;
  const launched = i < 0 ? launchOfPickKey(ui.fleetKey) : undefined;
  if (launched) i = ui.fleet.findIndex((c) => c.launch?.name === launched);
  const selected = i >= 0 ? i : Math.max(0, Math.min(ui.fleet.length - 1, ui.selected));
  return { ...ui, selected, fleetKey: ui.fleet[selected].name };
}

/**
 * `i` on a Fleet card: the ticket it holds, opened in full on the Board (the
 * Board's ticket view, so Esc there goes back to the Board's list). A card that
 * holds nothing: nothing.
 */
function fleetInfo(ui: PaneUi): KeyResult {
  const taskId = ui.fleet[ui.selected]?.taskId;
  if (!taskId) return { ui };
  const onBoard = syncBoard({ ...ui, section: "board", boardKey: boardRowKey({ kind: "ticket", id: taskId }), expanded: false, ...(ui.plan?.open ? { plan: { ...ui.plan, open: undefined } } : {}) });
  return { ui: { ...onBoard, boardOpen: taskId, boardScroll: 0 }, intent: { type: "ticket", id: taskId } };
}

/** `w` on a Fleet card: open that agent's session over the Fleet, following its tail. Elsewhere, or with no card: nothing. */
const openWatch: Binding = (ui) => {
  const card = ui.section === "working" && !planOpen(ui) ? ui.fleet[ui.selected] : undefined;
  // A launched process's own row is no agent, and neither is the keeper or a ticket it gave up on: there is no session to look up.
  if (!card || card.launch?.own || isKeepPick(card.name)) return { ui };
  const agent: WatchAgent = { name: card.name, ...(card.agentId ? { id: card.agentId } : {}), ...(card.model ? { model: card.model } : {}) };
  return { ui: { ...ui, watch: { agent, scroll: 0 }, expanded: false, fleetKey: card.name }, intent: { type: "watch", agent } };
};

/** k back in time, j forward; the screen keeps it within the log (`watchScrollMax`). */
const scrollWatch = (by: number): Binding => (ui) => (ui.watch ? { ui: { ...ui, watch: { ...ui.watch, scroll: Math.max(0, ui.watch.scroll + by) } } } : { ui });

/** `G`: back to the newest line, following again. */
const watchLatest: Binding = (ui) => (ui.watch ? { ui: { ...ui, watch: { ...ui.watch, scroll: 0 } } } : { ui });

/** Esc or `w`: close the session, back on the Fleet with the same card selected. */
const closeWatch: Binding = (ui) => ({ ui: syncFleet({ ...ui, watch: undefined }) });

// ── a launched process ──

/**
 * The launched process `o` and `T` act on: the one whose log is open, else the
 * one on the Fleet's selected card or row. None outside the Fleet, on a card
 * with no launched process, or with a plan or the board list over it.
 */
export function launchTarget(ui: PaneUi): FleetPickLaunch | undefined {
  if (ui.boards || planOpen(ui)) return undefined;
  if (ui.launchLog) return ui.fleet.find((c) => c.launch?.name === ui.launchLog?.name)?.launch;
  return ui.section === "working" ? ui.fleet[ui.selected]?.launch : undefined;
}

/** `o` on a launched process: its log over the Fleet, following its tail. Elsewhere: nothing. */
const openLaunchLog: Binding = (ui) => {
  const pick = ui.section === "working" && !planOpen(ui) ? ui.fleet[ui.selected] : undefined;
  if (!pick?.launch) return { ui };
  return { ui: { ...ui, launchLog: { name: pick.launch.name, scroll: 0 }, expanded: false, fleetKey: pick.name }, intent: { type: "launchLog", name: pick.launch.name } };
};

/** k back in the log, j forward; the screen keeps it within the lines read (`launchLogScrollMax`). */
const scrollLaunchLog = (by: number): Binding => (ui) => (ui.launchLog ? { ui: { ...ui, launchLog: { ...ui.launchLog, scroll: Math.max(0, ui.launchLog.scroll + by) } } } : { ui });

/** `G`: back to the newest line, following again. */
const launchLogLatest: Binding = (ui) => (ui.launchLog ? { ui: { ...ui, launchLog: { ...ui.launchLog, scroll: 0 } } } : { ui });

/** Esc or `o`: close the log, back on the Fleet with the same card or row selected. */
const closeLaunchLog: Binding = (ui) => ({ ui: syncFleet({ ...ui, launchLog: undefined }) });

/** The keeper `T` acts on: the one on the Fleet's selected line. None outside the Fleet, on any other pick, or with a log, a plan or the board list over it. */
export function keeperTarget(ui: PaneUi): FleetPick["keeper"] {
  if (ui.boards || ui.launchLog || planOpen(ui)) return undefined;
  return ui.section === "working" ? ui.fleet[ui.selected]?.keeper : undefined;
}

/**
 * `T` on a launched process that is alive, or on the line of a keeper that is
 * alive: ask before anything is signalled. Nothing on one that has ended, and
 * nothing where answering is off (an owner's act, like approving).
 */
const askStop: Binding = (ui) => {
  if (ui.answerBlocked) return { ui };
  const keeper = keeperTarget(ui);
  if (keeper) return keeper.alive ? { ui: { ...ui, mode: "stop", stopping: { name: KEEPER_PICK, ref: keeper.scope, keeper: { pid: keeper.pid } } } } : { ui };
  const target = launchTarget(ui);
  return target?.alive ? { ui: { ...ui, mode: "stop", stopping: { name: target.name, ref: target.ref } } } : { ui };
};

const endStop = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", stopping: undefined });

/** `y` in `stop` mode: the screen stops it, the keeper by its pid and a launched process by its name. A log open under the question stays open. */
const confirmStop: Binding = (ui) => {
  const t = ui.stopping;
  if (!t) return { ui: endStop(ui) };
  return { ui: endStop(ui), intent: t.keeper ? { type: "stopKeeper", pid: t.keeper.pid } : { type: "stopLaunch", name: t.name } };
};

/** Any other key in `stop` mode, Esc included: nothing is signalled. */
const cancelStop: Binding = (ui) => ({ ui: endStop(ui) });


/**
 * The key's name in the tables: "j", "down", "tab", "shift-tab", "return",
 * "ctrl-c". A printable key with no name (punctuation) is its own sequence.
 */
export function keyName(key: PaneKey): string {
  const base = key.name ?? key.sequence ?? "";
  // Node reports Escape pressed alone with `meta: true` (readline treats the
  // ESC byte as the meta prefix), so with the modifier kept the name would be
  // "meta-escape", which no table binds: Escape did nothing in every view.
  if (base === "escape" && !key.ctrl) return "escape";
  const mods = `${key.ctrl ? "ctrl-" : ""}${key.meta ? "meta-" : ""}`;
  // Shift only matters where it changes the key: shift-tab. "J" is just "j".
  return `${mods}${key.shift && base === "tab" ? "shift-" : ""}${base}`;
}

/**
 * j/k: the next or previous row; on the Board, by row key; with a ticket open,
 * a line of its view; in a plan, its tickets. On a plain section list, past
 * its last row (or first, going up), or in a section with no rows, the focus
 * goes to the next (previous) section in tab order (`handOff`). A ticket open
 * in full, a plan, and a card with a picked line keep the keys to themselves.
 */
const move = (by: number): Binding => (ui) => {
  // Behaviour focused: j/k scroll its machine (the screen keeps the scroll within it).
  if (ui.section === "behave") return { ui: { ...ui, behaveScroll: Math.max(0, (ui.behaveScroll ?? 0) + by) } };
  const p = planOpen(ui);
  if (p?.open) return { ui: { ...ui, boardScroll: Math.max(0, ui.boardScroll + by) } };
  if (p) {
    const stops = planStops(ui);
    const here = stops.indexOf(p.at);
    // A block taller than the view (a long FLOW diagram, or the plan's top): j scrolls through it, k back, before moving on.
    const into = p.into ?? 0;
    if (p.at !== "tickets" && p.block) {
      const n = by > 0 ? Math.min(p.block.more, p.block.step) : Math.min(into, p.block.step);
      if (n > 0) return { ui: withPlan(ui, { ...p, into: into + Math.sign(by) * n, block: { ...p.block, more: p.block.more - Math.sign(by) * n } }) };
    } else if (p.at !== "tickets" && by < 0 && into > 0) {
      return { ui: withPlan(ui, { ...p, into: 0 }) };
    }
    if (p.at !== "tickets" || (by < 0 && p.selected === 0)) {
      const to = stops[Math.max(0, Math.min(stops.length - 1, here + by))];
      const { at: _was, into: _into, block: _block, ...rest } = p;
      // k from the first landmark back to the top: the top's last lines, so k walks back up through them (the screen keeps the scroll within the top).
      if (!to && p.at) return { ui: withPlan(ui, { ...rest, selected: 0, into: Number.MAX_SAFE_INTEGER }) };
      return { ui: withPlan(ui, to ? { ...rest, at: to, selected: 0 } : { ...rest, selected: 0 }) };
    }
    return { ui: withPlan(ui, { ...p, selected: Math.max(0, Math.min(planTickets(ui).length - 1, p.selected + by)) }) };
  }
  const pickedCard = ui.section === "waiting" && ui.picked !== undefined;
  const ticketOpen = ui.section === "board" && !!ui.boardOpen;
  if (!pickedCard && !ticketOpen) {
    const { at, count } = listPlace(ui);
    if (at + by < 0 || at + by >= count) return handOff(ui, by);
  }
  if (ui.section === "working" && ui.fleet.length) {
    const selected = Math.max(0, Math.min(ui.fleet.length - 1, ui.selected + by));
    return { ui: { ...ui, selected, fleetKey: ui.fleet[selected].name } };
  }
  if (ui.section !== "board") return { ui: clampSelected({ ...ui, selected: ui.selected + by }) };
  if (ui.boardOpen) return { ui: { ...ui, boardScroll: Math.max(0, ui.boardScroll + by) } };
  const rows = shownBoardRows(ui);
  const i = rows.findIndex((r) => boardRowKey(r) === ui.boardKey);
  const to = rows[Math.max(0, Math.min(rows.length - 1, (i < 0 ? 0 : i) + by))];
  return to ? { ui: syncBoard({ ...ui, boardKey: boardRowKey(to) }) } : { ui };
};

/** The plan read top-down as one document: its top, each landmark, then the tickets one by one. */
function planStops(ui: PaneUi): (PlanStop | undefined)[] {
  const marks = PLAN_LANDMARKS.filter((m) => m !== "FLOW" || planDeclaresOrder(planTickets(ui)));
  return [undefined, ...marks, ...(planTickets(ui).length ? ["tickets" as const] : [])];
}

// ── moving like nvim ──

/** How long a first `g` waits for the second (`gg`: to the top). */
export const GG_MS = 600;

/** Rows a page moves: the rows the screen shows, else 20. Half of it for Ctrl-d and Ctrl-u. */
const pageOf = (ui: PaneUi) => Math.max(2, ui.viewRows ?? 20);
const halfOf = (ui: PaneUi) => Math.max(1, Math.floor(pageOf(ui) / 2));

/** The ui with the rows the screen shows now (the live screen sets it before each key). */
export function withViewRows(ui: PaneUi, rows: number): PaneUi {
  const r = Math.max(2, Math.floor(rows));
  return ui.viewRows === r ? ui : { ...ui, viewRows: r };
}

/** A view's movement: by `n` rows or lines (negative: up), to its top, to its end. */
type Motion = { by: (n: number) => Binding; top: Binding; bottom: Binding };

/**
 * The movement keys, the same in every list and every scrolling view: Home
 * to the top (and `gg`, which reduceKey turns into Home), End and `G` to the
 * end, Ctrl-d and Ctrl-u half a page, Ctrl-f and Ctrl-b and PageDown and
 * PageUp a page. A view that binds one of these itself keeps its own.
 */
function motionKeys(m: Motion): Record<string, Binding> {
  const by = (sign: number, size: (ui: PaneUi) => number): Binding => (ui, key) => m.by(sign * size(ui))(ui, key);
  return {
    home: m.top,
    end: m.bottom,
    G: m.bottom,
    "ctrl-d": by(1, halfOf),
    "ctrl-u": by(-1, halfOf),
    "ctrl-f": by(1, pageOf),
    "ctrl-b": by(-1, pageOf),
    pagedown: by(1, pageOf),
    pageup: by(-1, pageOf),
  };
}

/** A view whose `by` already stops at both ends: its top and end are a move as far as it goes. */
const clampedMotion = (by: (n: number) => Binding): Motion => ({ by, top: by(-Number.MAX_SAFE_INTEGER), bottom: by(Number.MAX_SAFE_INTEGER) });

/** A ticket open in full (on the Board, or from a plan) takes the movement keys: they scroll it. */
const ticketScrolls = (ui: PaneUi) => !!planOpen(ui)?.open || (ui.section === "board" && !!ui.boardOpen && !planOpen(ui));

/**
 * The main screen's movement. With a ticket open: its scroll (the screen keeps
 * it within the ticket). In a plan: that many j or k. In a section's list: as
 * far as its edge; at the edge, on into the next section (or the previous
 * one), as the arrows go.
 */
const BROWSE_MOTION: Motion = {
  by: (n) => (ui, key) => {
    if (!n) return { ui };
    if (ticketScrolls(ui)) return { ui: { ...ui, boardScroll: Math.max(0, ui.boardScroll + n) } };
    if (planOpen(ui)) {
      let out: KeyResult = { ui };
      for (let i = 0; i < Math.min(Math.abs(n), 500); i++) out = move(Math.sign(n))(out.ui, key);
      return out;
    }
    const { at, count } = listPlace(ui);
    const to = Math.max(0, Math.min(count - 1, at + n));
    return count && to !== at ? move(to - at)(ui, key) : move(Math.sign(n))(ui, key);
  },
  top: (ui, key) => {
    if (ticketScrolls(ui)) return { ui: { ...ui, boardScroll: 0 } };
    const p = planOpen(ui);
    if (p) {
      const { at: _at, into: _into, block: _block, ...rest } = p;
      return { ui: withPlan(ui, { ...rest, selected: 0 }) };
    }
    const { at, count } = listPlace(ui);
    return count && at > 0 ? move(-at)(ui, key) : { ui };
  },
  bottom: (ui, key) => {
    if (ticketScrolls(ui)) return { ui: { ...ui, boardScroll: Number.MAX_SAFE_INTEGER } };
    const p = planOpen(ui);
    if (p) {
      const last = planStops(ui).at(-1);
      const { at: _at, into: _into, block: _block, ...rest } = p;
      if (last === "tickets") return { ui: withPlan(ui, { ...rest, at: "tickets", selected: planTickets(ui).length - 1 }) };
      return { ui: withPlan(ui, last ? { ...rest, at: last, selected: 0 } : { ...rest, selected: 0 }) };
    }
    const { at, count } = listPlace(ui);
    return count && at < count - 1 ? move(count - 1 - at)(ui, key) : { ui };
  },
};

/** Where the selection is in the focused section's list, and how many rows the list has. */
function listPlace(ui: PaneUi): { at: number; count: number } {
  if (ui.section === "working" && ui.fleet.length) return { at: ui.selected, count: ui.fleet.length };
  if (ui.section === "board") {
    const rows = shownBoardRows(ui);
    return { at: Math.max(0, rows.findIndex((r) => boardRowKey(r) === ui.boardKey)), count: rows.length };
  }
  return { at: ui.selected, count: rowCount(ui) };
}

/**
 * Down past the last row, or up past the first: the focus goes to the next
 * (previous) section in tab order, on its first row going down and its last
 * row going up. At the first and the last section it stops: no wrap. What
 * tab keeps between visits is kept the same way: the Board's open ticket or
 * plan, a plan open under Waiting on you, the card and its picked line, the
 * picks. Nothing is answered, picked or changed.
 */
function handOff(ui: PaneUi, by: number): KeyResult {
  // Behaviour has no rows to arrow onto: it is reached with tab, and the arrows pass it by.
  const order: PaneSection[] = PANE_SECTIONS.filter((s) => s !== "behave");
  const i = order.indexOf(ui.section) + by;
  if (i < 0 || i >= order.length) return { ui };
  const section = order[i];
  const next: PaneUi = { ...ui, section, selected: 0 };
  // A plan or an open ticket there takes the screen as tab would show it: where the selection lands does not matter.
  if (next.plan?.from === section || (section === "board" && next.boardOpen)) return { ui: section === "board" ? syncBoard(next) : next };
  if (section === "board") {
    const rows = shownBoardRows({ ...next, boardKey: undefined });
    const to = by > 0 ? rows[0] : rows[rows.length - 1];
    return { ui: syncBoard({ ...next, boardKey: to ? boardRowKey(to) : undefined }) };
  }
  if (section === "working" && next.fleet.length) {
    const selected = by > 0 ? 0 : next.fleet.length - 1;
    return { ui: { ...next, selected, fleetKey: next.fleet[selected].name } };
  }
  return { ui: by > 0 ? next : { ...next, selected: Math.max(0, rowCount(next) - 1) } };
}

/**
 * The focus on `section`, on its first row, as tab moves it. `shown`: the plan
 * Behaviour draws (behaveStop), which it keeps while it has the focus.
 */
function focusSection(ui: PaneUi, section: PaneSection, shown: BoardEpic | undefined): PaneUi {
  if (section === "behave" && shown) {
    return { ...ui, section, selected: 0, behave: { epicId: shown.id, machine: ui.behave?.epicId === shown.id ? ui.behave.machine : 0 }, behaveScroll: undefined };
  }
  const next = { ...ui, section, selected: 0, ...(ui.section === "behave" ? { behaveScroll: undefined } : {}) };
  return section === "board" ? syncBoard(next) : syncFleet(next);
}

/** Tab and shift-tab. The Board keeps its selected row (and an open ticket) between visits. */
const switchSection = (by: number): Binding => (ui) => {
  // Behaviour is a stop only while a machine is drawn there; the plan it shows then is kept while it has the focus.
  const shown = behaveStop(ui) ? behavePlanOf(ui) : undefined;
  const order = PANE_SECTIONS.filter((s) => s !== "behave" || !!shown);
  const i = order.indexOf(ui.section);
  return { ui: focusSection(ui, order[(i + by + order.length) % order.length], shown) };
};

/**
 * Number key `n` on the main screen: section n (PANE_SECTIONS order: 1
 * Waiting, 2 Board, 3 Behaviour, 4 Fleet, 5 Recent, 6 Rules), as tab reaches
 * it. A section not on screen (Behaviour with no machine drawn) is skipped:
 * its key does nothing, and the others keep their numbers. The section that
 * has the focus already stays as it is.
 */
const jumpSection = (n: number): Binding => (ui) => {
  const section = PANE_SECTIONS[n - 1];
  if (!section || section === ui.section) return { ui };
  const shown = behaveStop(ui) ? behavePlanOf(ui) : undefined;
  if (section === "behave" && !shown) return { ui };
  return { ui: focusSection(ui, section, shown) };
};

/**
 * Number key `n` in a plan open in full: its n-th block in the order drawn
 * (planStops: DECISIONS, TOUCHES, FLOW when the plan declares an order, then
 * TICKETS on the first ticket). It lands as j lands on a landmark: the
 * block's head at the top of the view.
 */
const jumpPlanBlock = (n: number): Binding => (ui) => {
  const p = planOpen(ui);
  const to = p && !p.open ? planBlocks(ui)[n - 1] : undefined;
  if (!p || !to) return { ui };
  const { at: _at, into: _into, block: _block, ...rest } = p;
  return { ui: withPlan(ui, { ...rest, at: to, selected: 0 }) };
};

/** The plan's blocks a number key jumps to, in the order drawn: its stops after the top. */
export function planBlocks(ui: PaneUi): PlanStop[] {
  return planStops(ui).filter((s): s is PlanStop => s !== undefined);
}

/** A question card with several lines is on screen with its keys: a number picks one of its lines (`pick`). */
const cardLines = (ui: PaneUi) => ui.section === "waiting" && !planOpen(ui) && (ui.cards[ui.card]?.ids.length ?? 0) > 1;

/**
 * The number keys' meaning on the main screen now, and so which headings show
 * their number: `plan`, a block of the plan open in full; `sections`, a
 * section. Undefined while a number keeps another meaning (a question card
 * with several lines, the policy list, a move's list, home's board list, any
 * view over the screen, a prompt) or does nothing (a ticket open from a plan).
 */
export function numberKeys(ui: PaneUi): "sections" | "plan" | undefined {
  if (ui.mode !== "browse" || startedShown(ui)) return undefined;
  if (ui.repos || ui.boards || ui.home || ui.appChart || ui.docs || ui.settings || ui.watch || ui.launchLog) return undefined;
  const p = planOpen(ui);
  if (p) return p.open ? undefined : "plan";
  return cardLines(ui) ? undefined : "sections";
}

/** Number key `n` in browse mode: a card's line, a plan's block, or a section (numberKeys). */
const numberKey = (n: number): Binding => (ui, key) => {
  if (cardLines(ui)) return pick(n)(ui, key);
  if (planOpen(ui)) return jumpPlanBlock(n)(ui, key);
  return jumpSection(n)(ui, key);
};

const quit: Binding = (ui) => ({ ui, intent: { type: "quit" } });

/**
 * `i` on an epic heading: what it does lives here, in one place. For now it
 * folds an open epic and unfolds a folded one, the selection staying on it.
 */
export function epicAction(ui: PaneUi, row: Extract<BoardRow, { kind: "epic" }>): KeyResult {
  // A proposed epic is a plan to review: `i` opens it whole.
  if (row.epic.state === "proposed") return openPlan(ui, row.id, "board");
  return { ui: syncBoard({ ...ui, boardFolds: { ...ui.boardFolds, [row.id]: !row.folded } }) };
}

/** Close the open ticket: back to the list, on the same row. */
const closeTicket = (ui: PaneUi): PaneUi => ({ ...ui, boardOpen: undefined, boardScroll: 0 });

/** `i` on the Board: open the selected ticket in full (and ask the screen to read it), or act on the epic heading. Again: back to the list. */
const boardInfo: Binding = (ui) => {
  if (ui.boardOpen) return { ui: closeTicket(ui) };
  const row = selectedBoardRow(ui);
  if (!row) return { ui };
  if (row.kind === "epic") return epicAction(ui, row);
  // One ticket open at a time: one open from a plan closes.
  return { ui: { ...ui, boardOpen: row.id, boardScroll: 0, ...(ui.plan?.open ? { plan: { ...ui.plan, open: undefined } } : {}) }, intent: { type: "ticket", id: row.id } };
};

/**
 * `i`: in an open plan, planInfo; on the Board, boardInfo; on a proposed
 * epic's row under "Waiting on you", its plan; elsewhere, show the selected row
 * in full, or hide it.
 */
const toggleExpanded: Binding = (ui, key) => {
  const p = planOpen(ui);
  if (p) return planInfo(ui, p);
  if (ui.section === "board") return boardInfo(ui, key);
  if (ui.section === "working" && ui.fleet.length) return fleetInfo(ui);
  const row = ui.section === "waiting" ? ui.approvals[ui.selected] : undefined;
  if (row?.kind === "epic") return openPlan(ui, row.id, "waiting");
  // A proposed rule: its full view in Waiting's place (render.ts waitingRuleSection), or back to the rows.
  if (row?.kind === "rule") return { ui: { ...ui, expanded: !ui.expanded } };
  // The card of an epic's held-back tickets: its plan, where one ticket is approved or rejected by itself.
  const held = heldEpicOnScreen(ui);
  if (held && ui.board.epics.some((e) => e.id === held.id)) return openPlan(ui, held.id, "waiting");
  return { ui: { ...ui, expanded: !ui.expanded } };
};
/**
 * Escape: un-pick the picked line and hide the details, whichever are showing.
 * When neither is, in "Your rules": clear the filter, the selection staying on
 * the same rule. So with `i` on and a filter kept, the first Esc closes `i` and
 * the second brings every rule back.
 */
const back: Binding = (ui) => {
  // In a plan: close the ticket open from it, else the plan, back on the row it was opened from.
  const p = planOpen(ui);
  if (p?.open) return { ui: { ...withPlan(ui, { ...p, open: undefined }), boardScroll: 0 } };
  // Closed under "Waiting on you": the rows are back, and this plan does not show by itself again.
  if (p) return { ui: { ...withPlan(ui, undefined), ...(p.from === "waiting" ? { planClosed: [...new Set([...(ui.planClosed ?? []), p.epicId])] } : {}) } };
  // Under Waiting on you: drop every pick first.
  if (ui.section === "waiting" && ui.marked.length) return { ui: { ...ui, marked: [] } };
  // On the Board: close the open ticket, else clear the filter.
  if (ui.section === "board" && ui.boardOpen) return { ui: closeTicket(ui) };
  if (ui.section === "board" && ui.boardFilter) return { ui: syncBoard({ ...ui, boardFilter: undefined }) };
  if (ui.expanded || ui.picked !== undefined) return { ui: { ...ui, expanded: false, picked: undefined } };
  if (ui.section === "rules" && ui.ruleFilter) return { ui: keepRule(ui, { ...ui, ruleFilter: undefined }) };
  return { ui };
};

// ── the cards ──

/** Show the card `by` away, wrapping at both ends. Only in "Waiting on you": the card's keys belong to it. */
const flip = (by: number): Binding => (ui) => {
  // Behaviour focused: the machine before or after this one, wrapping.
  if (ui.section === "behave") return stepMachine(by)(ui, { name: by > 0 ? "l" : "h" } as PaneKey);
  const n = ui.cards.length;
  // A plan open under "Waiting on you" (not a ticket of it): the next waiting plan, wrapping at both ends.
  const p = planOpen(ui);
  if (p && p.from === "waiting" && !p.open) {
    const ids = waitingPlanIds(ui);
    const at = ids.indexOf(p.epicId);
    if (ids.length < 2 || at < 0) return { ui };
    const to = ids[(at + by + ids.length) % ids.length];
    const out = openPlan(ui, to, "waiting");
    return { ...out, ui: { ...out.ui, selected: Math.max(0, ui.approvals.findIndex((r) => r.kind === "epic" && r.id === to)) } };
  }
  if (ui.section !== "waiting" || planOpen(ui) || n < 2) return { ui };
  return { ui: { ...ui, card: (ui.card + by + n) % n, picked: undefined } };
};

/** Number key `n`: the answer keys act on line n alone; again, on the whole card. Only on a card with several lines, in "Waiting on you". */
const pick = (n: number): Binding => (ui) => {
  if (ui.section !== "waiting" || planOpen(ui)) return { ui };
  const card = ui.cards[ui.card];
  if (!card || card.ids.length < 2 || n > card.ids.length) return { ui };
  return { ui: { ...ui, picked: ui.picked === n - 1 ? undefined : n - 1 } };
};

/**
 * The questions the answer keys act on: the picked line, else the whole card.
 * None when answering is off here, or when another section than "Waiting on
 * you" has the focus: in "Your rules" and on the Board no card is on screen, and
 * a `y` there (a second one after a retire) must not allow what is not shown.
 * A plan open in "Waiting on you" hides the card the same way.
 */
export function answerIds(ui: PaneUi): string[] {
  if (ui.answerBlocked || ui.boards || ui.section !== "waiting" || planOpen(ui)) return [];
  const card = ui.cards[ui.card];
  if (!card) return [];
  if (ui.picked !== undefined) return card.ids[ui.picked] ? [card.ids[ui.picked]] : [];
  return [...card.ids];
}

/** Whether `Y` (allow) or `N` (deny) can save a rule for what the answer keys act on: the picked line, else the whole card. */
export function canSaveHere(ui: PaneUi, verdict: Answer["verdict"]): boolean {
  if (!answerIds(ui).length) return false;
  const save = ui.cards[ui.card]?.save;
  if (!save) return false;
  return ui.picked !== undefined ? !!save.lines[ui.picked]?.[verdict] : save[verdict];
}

/**
 * `y` and `n` on a card. A landing card: `y` asks to let this landing through
 * once and a second `y` sends it; `n` refuses this landing at once. Neither
 * saves a rule.
 */
const answerCard = (answer: Answer): Binding => (ui, key) => {
  // A held-back ticket's card: y asks to approve the ticket, and a second y sends it; n opens the prompt for its reason.
  if (heldOnScreen(ui)) return answer.verdict === "allow" ? approveHeld(false)(ui, key) : rejectHeld(false)(ui, key);
  // The card of an epic's held-back tickets: y asks to approve the epic. There is no n: one ticket is rejected in the plan.
  const epic = heldEpicOnScreen(ui);
  if (epic) return answer.verdict === "allow" ? { ui: { ...ui, mode: "approve", approving: epic } } : { ui };
  const ids = answerIds(ui);
  if (!ids.length) return { ui };
  if (answer.verdict === "deny") return { ui: { ...ui, picked: undefined }, intent: { type: "answer", ids, answer: { verdict: "deny", once: true } } };
  const card = ui.cards[ui.card];
  const check = card?.taskId.startsWith("check:") ? { check: true as const } : {};
  return { ui: { ...ui, mode: "approve", answeringOnce: { ids, ref: card?.ref ?? "", ...check } } };
};

/** `Y` and `N` on a landing card: the answer that saves a rule, only where one can be saved (`canSaveHere`). */
const saveAnswer = (verdict: Answer["verdict"]): Binding => (ui) => {
  const ids = answerIds(ui);
  return ids.length && canSaveHere(ui, verdict) ? { ui: { ...ui, picked: undefined }, intent: { type: "answer", ids, answer: { verdict } } } : { ui };
};

/** `Y` or `N`: a held-back card's own, else a landing card's rule-saving answer, else what the key is elsewhere. */
const heldOrSave = (held: Binding, verdict: Answer["verdict"], otherwise: Binding): Binding => (ui, key) =>
  heldOnScreen(ui) ? held(ui, key) : answerIds(ui).length ? saveAnswer(verdict)(ui, key) : otherwise(ui, key);

// ── a held-back ticket's card ──

/**
 * The held-back ticket whose card is on screen, as approve and reject take it:
 * only where the card's keys work (Waiting on you focused, no plan open there,
 * answering not off here, no board list over it).
 */
export function heldOnScreen(ui: PaneUi): ApproveTarget | undefined {
  if (ui.answerBlocked || ui.boards || ui.section !== "waiting" || planOpen(ui)) return undefined;
  const card = ui.cards[ui.card];
  return card?.held ? { kind: "ticket", id: card.taskId, ref: card.held.ref, title: card.held.title } : undefined;
}

/**
 * The epic whose held-back tickets are the one card on screen, as approve
 * takes it: the epic, with the tickets its approval releases. Only where the
 * card's keys work, as `heldOnScreen`.
 */
export function heldEpicOnScreen(ui: PaneUi): ApproveTarget | undefined {
  if (ui.answerBlocked || ui.boards || ui.section !== "waiting" || planOpen(ui)) return undefined;
  const card = ui.cards[ui.card];
  return card?.heldEpic ? { kind: "epic", id: card.taskId, title: card.heldEpic.title, proposed: card.heldEpic.refs.length, refs: card.heldEpic.refs } : undefined;
}

/**
 * `y` on a held-back card: the confirm for approving the ticket, in the
 * footer, and a second `y` sends it. `Y` (`always`) saves rules too: its
 * confirm counts them. Either way the first key changes the screen, the card
 * giving up rows to the confirm.
 */
const approveHeld = (always: boolean): Binding => (ui) => {
  const target = heldOnScreen(ui);
  if (!target) return { ui };
  return { ui: { ...ui, mode: "approve", approving: target, ...(always ? { approvingAlways: true as const } : {}) } };
};

/** `n` (or `N`, `always`) on a held-back card: the prompt for the reason, as `X` opens it; with `N` it becomes the deny rule's sentence. */
const rejectHeld = (always: boolean): Binding => (ui) => {
  const target = heldOnScreen(ui);
  return target ? { ui: openPrompt(ui, always ? "Reason, saved as the rule's sentence" : "Reason", { kind: "reason", target, ...(always ? { always: true as const } : {}) }) } : { ui };
};


/** Enter on a card: the prompt for an answer in the owner's own words. Nothing when there is nothing to answer. */
const answerInWords: Binding = (ui) => {
  const ids = answerIds(ui);
  // The typed words become a rule's sentence: nothing to type when no rule can be saved here.
  if (!ids.length || (!canSaveHere(ui, "allow") && !canSaveHere(ui, "deny"))) return { ui };
  return { ui: openPrompt(ui, ids.length === 1 ? "Answer" : `Answer, for all ${ids.length}`, { kind: "say", ids }) };
};

const undo: Binding = (ui) => (ui.answerBlocked ? { ui } : { ui, intent: { type: "undo" } });

// ── approving ──

/**
 * What `A` would approve: with a plan open here, its epic while it is still
 * proposed, or approved with tickets still proposed under it; with one of its
 * tickets open in full, that ticket when it is proposed under an epic that no
 * longer is. On the Board, the selected ticket (or the one open in full) on
 * the same condition, the owner's todos included. Else the selected row in the
 * focused waiting section, when it is an epic or a ticket; with no such row,
 * the epic whose held-back tickets are the card on screen.
 */
export function approveTarget(ui: PaneUi): ApproveTarget | undefined {
  if (ui.answerBlocked || ui.boards) return undefined;
  const p = planOpen(ui);
  if (p) {
    const e = planEpic(ui);
    if (!e) return undefined;
    // A ticket of the plan open in full: that ticket alone, while it is proposed and its epic no longer is
    // (under a proposed epic the epic is what is approved).
    if (p.open) {
      const t = e.tickets.find((x) => x.id === p.open);
      return t && t.state === "proposed" && e.state !== "proposed"
        ? { kind: "ticket", id: t.id, ref: (t.ticketId ?? t.id.slice(0, 8)).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim(), title: t.title.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim() }
        : undefined;
    }
    const waiting = e.tickets.filter((t) => t.state === "proposed");
    // Still proposed, or approved with tickets left proposed under it (held back): approving it again releases them.
    if (e.state !== "proposed" && !(e.state === "approved" && waiting.length)) return undefined;
    const title = e.title.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
    return { kind: "epic", id: e.id, title, proposed: waiting.length, ...(e.state === "approved" ? { refs: waiting.map((t) => t.ticketId ?? t.id.slice(0, 8)) } : {}) };
  }
  // On the Board: the selected ticket, or the one open in full, while it is proposed and its epic is not
  // (a ticket under a proposed epic is approved with that epic). The owner's todos are tickets here too.
  if (ui.section === "board") {
    const t = boardTarget(ui);
    if (t?.kind !== "ticket" || t.state !== "proposed") return undefined;
    const row = everyBoardTicket(ui.board).find((x) => x.id === t.id);
    const epic = row?.epicId ? ui.board.epics.find((e) => e.id === row.epicId) : undefined;
    if (epic?.state === "proposed") return undefined;
    return { kind: "ticket", id: t.id, ref: oneLine(t.ref ?? "") || t.id.slice(0, 8), title: oneLine(t.title) };
  }
  if (ui.section !== "waiting") return undefined;
  const row = ui.approvals[ui.selected];
  if (row?.kind === "epic" || row?.kind === "ticket") return row;
  // No row to approve: the card of an epic's held-back tickets, when that is what is on screen.
  return heldEpicOnScreen(ui);
}

/**
 * The picked tickets, in the order they are listed under Waiting on you, while
 * `A` and `X` act on them: Waiting on you focused, no plan open there, and
 * answering not off. Empty otherwise.
 */
export function batchTickets(ui: PaneUi): BatchTicket[] {
  if (ui.answerBlocked || ui.boards || ui.section !== "waiting" || planOpen(ui) || !ui.marked.length) return [];
  const picked = new Set(ui.marked);
  return ui.approvals.flatMap((r) => (r.kind === "ticket" && picked.has(r.id) ? [{ id: r.id, ref: oneLine(r.ref), title: oneLine(r.title) }] : []));
}

/** Space under Waiting on you: pick the selected proposed ticket row, or un-pick it. An epic row, or anywhere else: nothing. */
const toggleMark: Binding = (ui) => {
  if (ui.answerBlocked || ui.boards || ui.section !== "waiting" || planOpen(ui)) return { ui };
  const row = ui.approvals[ui.selected];
  if (row?.kind !== "ticket") return { ui };
  return { ui: { ...ui, marked: ui.marked.includes(row.id) ? ui.marked.filter((id) => id !== row.id) : [...ui.marked, row.id] } };
};

/**
 * `A`: one ticket is approved at once (sending it back to proposed is one
 * move, `M`). An epic, which releases every ticket under it, and several
 * picked tickets are asked about first. Nothing when there is none to approve
 * here.
 */
const askApprove: Binding = (ui) => {
  const tickets = batchTickets(ui);
  if (tickets.length) return { ui: { ...ui, mode: "batch", batch: { verb: "approve", tickets } } };
  const target = approveTarget(ui);
  if (!target) return { ui };
  return target.kind === "ticket" ? { ui, intent: { type: "approve", target } } : { ui: { ...ui, mode: "approve", approving: target } };
};

const endApprove = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", approving: undefined, approvingAlways: undefined, answeringOnce: undefined });

/** `y` in `approve` mode: the approve intent for what was asked about, or the once-answer a landing card's `y` asked about. */
const confirmApprove: Binding = (ui) => {
  const once = ui.answeringOnce;
  if (once) return { ui: { ...endApprove(ui), picked: undefined }, intent: { type: "answer", ids: once.ids, answer: { verdict: "allow", once: true } } };
  if (!ui.approving) return { ui: endApprove(ui) };
  const target = ui.approving;
  // An epic approved here starts by the owner's own key: no pop-up tells him so.
  const here = target.kind === "epic" ? { approvedHere: [...(ui.approvedHere ?? []).filter((id) => id !== target.id), target.id].slice(-50) } : {};
  return { ui: { ...endApprove(ui), ...here }, intent: { type: "approve", target, ...(ui.approvingAlways ? { always: true as const } : {}) } };
};

/** Any other key in `approve` mode: nothing is approved. */
const cancelApprove: Binding = (ui) => ({ ui: endApprove(ui) });

// ── rejecting ──

const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** A Board or plan target as `X` acts on it: an epic with its proposed tickets counted, or a ticket with its ref. */
function asRejectTarget(ui: PaneUi, t: BoardTarget | undefined): RejectTarget | undefined {
  if (!t || t.state !== "proposed") return undefined;
  if (t.kind === "ticket") return { kind: "ticket", id: t.id, ref: oneLine(t.ref ?? "") || t.id.slice(0, 8), title: oneLine(t.title) };
  const e = ui.board.epics.find((x) => x.id === t.id);
  return { kind: "epic", id: t.id, title: oneLine(t.title), proposed: (e?.tickets ?? []).filter((x) => x.state === "proposed").length };
}

/**
 * What `X` would reject, only while it is still proposed: in an open plan, its
 * ticket open in full, else its epic; on the Board, the open ticket or the
 * selected row; under "Waiting on you", the selected epic or ticket row. None
 * when answering is off here, and none in any other section.
 */
export function rejectTarget(ui: PaneUi): RejectTarget | undefined {
  if (ui.answerBlocked || ui.boards) return undefined;
  if (planOpen(ui)) return asRejectTarget(ui, planTarget(ui));
  if (ui.section === "board") return asRejectTarget(ui, boardTarget(ui));
  if (ui.section !== "waiting") return undefined;
  const row = ui.approvals[ui.selected];
  return row?.kind === "epic" || row?.kind === "ticket" ? row : undefined;
}

/** `X`: the prompt for the reason. In "Your rules", `x` (as before `X` was bound). Nothing where there is none to reject. */
const askReject: Binding = (ui, key) => {
  if (ui.section === "rules") return changeRuleNow(ui, key);
  const tickets = batchTickets(ui);
  if (tickets.length) return { ui: openPrompt(ui, "Reason", { kind: "batchReason", tickets }) };
  const target = rejectTarget(ui);
  return target ? { ui: openPrompt(ui, "Reason", { kind: "reason", target }) } : { ui };
};

const endReject = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", rejecting: undefined });

/** `y` in `reject` mode: the reject intent for what was asked about, with its reason. */
const confirmReject: Binding = (ui) =>
  ui.rejecting
    ? { ui: endReject(ui), intent: { type: "reject", target: ui.rejecting.target, reason: ui.rejecting.reason, ...(ui.rejecting.always ? { always: true as const } : {}) } }
    : { ui: endReject(ui) };

/** Any other key in `reject` mode: nothing is rejected. */
const cancelReject: Binding = (ui) => ({ ui: endReject(ui) });

// ── several at once ──

const endBatch = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", batch: undefined });

/** `y` in `batch` mode: the batch intent. The picks stay until the screen has sent it. */
const confirmBatch: Binding = (ui) => {
  const b = ui.batch;
  return b ? { ui: endBatch(ui), intent: { type: "batch", verb: b.verb, tickets: b.tickets, ...(b.reason ? { reason: b.reason } : {}) } } : { ui: endBatch(ui) };
};

/** Any other key in `batch` mode: nothing is sent, and the picks stay. */
const cancelBatch: Binding = (ui) => ({ ui: endBatch(ui) });

// ── moving a ticket ──

/** The ticket `id` as the Board has it, wherever it is filed. */
const boardTicket = (ui: PaneUi, id: string | undefined): PaneTicketRow | undefined =>
  id ? everyBoardTicket(ui.board).find((t) => t.id === id) : undefined;

/**
 * What `M` would move: in an open plan, its ticket open in full, else its
 * epic; on the Board, the open ticket, the selected ticket row or the selected
 * epic heading; in Working, the selected row, or the ticket the selected Fleet
 * card holds. As the last board read has it, with its holder while executing,
 * and for an epic how many of its tickets are approved. None when answering is
 * off here, and none in any other section.
 */
export function moveTarget(ui: PaneUi): MoveTarget | undefined {
  if (ui.answerBlocked || ui.boards) return undefined;
  let id: string | undefined;
  if (ui.appChart) {
    // On the app chart: the legend's ticket (or the one open from it), nothing else.
    id = appChartTicket(ui)?.id;
    if (!id) return undefined;
  } else if (planOpen(ui) || ui.section === "board") {
    const t = planOpen(ui) ? planTarget(ui) : boardTarget(ui);
    if (t?.kind === "epic") {
      const e = ui.board.epics.find((x) => x.id === t.id);
      return { kind: "epic", id: t.id, title: oneLine(t.title), state: t.state, approved: (e?.tickets ?? []).filter((x) => x.state === "approved").length };
    }
    id = t?.kind === "ticket" ? t.id : undefined;
  } else if (ui.section === "working") {
    id = ui.fleet.length ? ui.fleet[ui.selected]?.taskId : ui.working[ui.selected];
  }
  const t = boardTicket(ui, id);
  if (!t) return undefined;
  return {
    kind: "ticket",
    id: t.id,
    ref: oneLine(t.ticketId ?? "") || t.id.slice(0, 8),
    title: oneLine(t.title),
    state: t.state,
    ...(t.state === "executing" && t.holder ? { holder: oneLine(t.holder) } : {}),
    ...(t.state === "executing" && typeof t.minutesHeld === "number" ? { minutesHeld: t.minutesHeld } : {}),
    ...(t.state === "executing" && t.holder ? { lease: t.stalled ? ("stalled" as const) : ("live" as const) } : {}),
  };
}

/**
 * The move list offered again for `target`, now in `now.state` (a move was
 * refused because it had moved): only from browse mode, and only when that
 * state has moves. The holder the server named replaces the one the board had;
 * how long and whether live is not known then, so it is not said.
 */
export function reofferMoves(ui: PaneUi, target: MoveTarget, now: { state: string; holder?: string }): PaneUi {
  if (ui.mode !== "browse" || ui.boards) return ui;
  const { holder: _h, minutesHeld: _m, lease: _l, ...rest } = target;
  const next: MoveTarget = { ...rest, state: now.state, ...(now.state === "executing" && now.holder ? { holder: oneLine(now.holder) } : {}) };
  const moves = movesFor(next);
  return moves.length ? { ...ui, mode: "move", moving: { target: next, moves } } : ui;
}

/** `M`: list the moves the server allows from the ticket's state (or say why there are none). Nothing where there is no ticket. */
const askMove: Binding = (ui) => {
  const target = moveTarget(ui);
  return target ? { ui: { ...ui, mode: "move", moving: { target, moves: movesFor(target) } } } : { ui };
};

const endMove = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", moving: undefined });

/** A move picked, with its note ("" for none): asked about first where `moveAsks` says so, else sent now. `ui` is in browse mode. */
const moveOrAsk = (ui: PaneUi, target: MoveTarget, move: MoveOption, note: string): KeyResult =>
  moveAsks(target, move)
    ? { ui: { ...ui, mode: "move", moving: { target, moves: movesFor(target), chosen: move, note } } }
    : { ui, intent: { type: "move", target, move, note } };

/** A number in `move` mode, while the list shows: that move, sent or asked about; after `n`, the prompt for its note first. Any other number cancels. */
const pickMove = (n: number): Binding => (ui) => {
  const m = ui.moving;
  const move = m && !m.chosen ? m.moves[n - 1] : undefined;
  if (!m || !move) return { ui: endMove(ui) };
  if (m.withNote) return { ui: openPrompt(endMove(ui), move.notePrompt, { kind: "note", target: m.target, move }) };
  return moveOrAsk(endMove(ui), m.target, move, "");
};

/** `n` in `move` mode, while the list shows: the next number asks for a note first; `n` again, not. At the question it cancels, as any other key. */
const noteFirst: Binding = (ui) => {
  const m = ui.moving;
  if (!m || m.chosen || !m.moves.length) return { ui: endMove(ui) };
  return { ui: { ...ui, moving: { ...m, withNote: !m.withNote } } };
};

/** `y` in `move` mode, at the question a move that asks puts: the move intent. On the list it cancels. */
const confirmMove: Binding = (ui) => {
  const m = ui.moving;
  if (!m?.chosen) return { ui: endMove(ui) };
  return { ui: endMove(ui), intent: { type: "move", target: m.target, move: m.chosen, note: m.note ?? "" } };
};

/** Any other key in `move` mode: nothing is moved. */
const cancelMove: Binding = (ui) => ({ ui: endMove(ui) });

// ── a new task ──

/**
 * The approved epic a new task goes under: the one the Board's selection is on
 * or inside (the ticket open in full counts). None for a loose ticket, or an
 * epic in any other state.
 */
export function composeEpic(ui: PaneUi): TaskDraft["epic"] {
  if (ui.section !== "board" || planOpen(ui)) return undefined;
  const row = ui.boardOpen ? undefined : selectedBoardRow(ui);
  const open = ui.boardOpen ? everyBoardTicket(ui.board).find((t) => t.id === ui.boardOpen) : undefined;
  const id = open ? open.epicId : row?.kind === "epic" ? row.id : row?.epicId;
  const epic = id ? ui.board.epics.find((e) => e.id === id) : undefined;
  return epic && epic.state === "approved" ? { id: epic.id, title: epic.title } : undefined;
}

/** `N` on the Board: the prompt for the new task's title. Elsewhere, or with a plan open: nothing. */
const askCompose: Binding = (ui) => {
  if (ui.section !== "board" || planOpen(ui)) return { ui };
  const epic = composeEpic(ui);
  return { ui: openPrompt(ui, "Title", { kind: "title", ...(epic ? { epic } : {}) }) };
};

const endCompose = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", composing: undefined });

/** `y` or `h` in `compose` mode: the create intent, for agents or as the owner's todo. */
const confirmCompose = (assignee: TaskAssignee): Binding => (ui) =>
  ui.composing ? { ui: endCompose(ui), intent: { type: "create", draft: ui.composing, assignee } } : { ui: endCompose(ui) };

/** Any other key in `compose` mode: nothing is added. */
const cancelCompose: Binding = (ui) => ({ ui: endCompose(ui) });

// ── your rules ──

/**
 * `x` in "Rules", at once with no `y`: retire the selected active rule, bring
 * back the selected retired one, or dismiss the selected suggested one. The
 * screen runs the terminal check before it writes. Nothing when this process
 * may not write, or on a retired rule that cannot come back.
 */
const changeRuleNow: Binding = (ui) => {
  if (ui.answerBlocked) return { ui };
  const row = selectedRuleRow(ui);
  if (row?.kind === "suggested") return { ui, intent: { type: "suggestion", action: "dismiss", suggestion: row.suggestion } };
  const target = row ? ruleTarget(row) : undefined;
  return target ? { ui, intent: { type: "rule", target } } : { ui };
};

/** `x`: on a proposed rule under Waiting, dismiss it at once; else the offer's `x`, else the one in the Rules section. */
const askDismiss: Binding = (ui, key) => {
  const proposal = selectedWaitingRule(ui);
  return proposal ? actOnProposal(ui, proposal, "pass") : hideOfferOr(changeRuleNow)(ui, key);
};

/** `a` on a proposed rule under Waiting, or on a suggested rule in the Rules section: saves it at once, with no `y`. Nothing on any other row. */
const acceptRuleNow: Binding = (ui) => {
  const proposal = selectedWaitingRule(ui);
  if (proposal) return actOnProposal(ui, proposal, "take");
  const row = selectedRuleRow(ui);
  if (ui.answerBlocked || row?.kind !== "suggested") return { ui };
  return { ui, intent: { type: "suggestion", action: "accept", suggestion: row.suggestion } };
};

/**
 * `f`, at once with no `y`: switch the selected proposed rule under Waiting
 * (its row, or its full view) or the selected rule in force in Rules between
 * ask and deny; `f` again switches it back. The screen runs the terminal check
 * before it writes. Nothing on an allow rule, a retired or suggested one, any
 * other row, or when this process may not write.
 */
const switchVerdictNow: Binding = (ui) => {
  const proposal = selectedWaitingRule(ui);
  if (proposal) return switchOnProposal(ui, proposal);
  const row = selectedRuleRow(ui);
  if (ui.answerBlocked || row?.kind !== "active" || !switchedVerdict(row.rule.verdict)) return { ui };
  return { ui, intent: { type: "verdict", of: "rule", id: row.id } };
};

/** `/` in "Your rules" or on the Board: the prompt for the filter, holding the one kept so far (an open ticket closes). Nothing in another section. */
const openFilter: Binding = (ui) => {
  if ((ui.section !== "rules" && ui.section !== "board") || planOpen(ui)) return { ui };
  const from = ui.section === "board" ? closeTicket(ui) : ui;
  const open = openPrompt(from, "Filter", { kind: "filter" });
  return { ui: { ...open, prompt: { ...open.prompt!, text: (ui.section === "board" ? ui.boardFilter : ui.ruleFilter) ?? "" } } };
};

// ── the board list ──

/** The board list's filter right now: the prompt's text while it is being typed, else the one kept. */
export function boardListFilterOf(ui: PaneUi): string {
  return ui.boards && ui.mode === "prompt" && ui.prompt?.purpose.kind === "filter" ? ui.prompt.text : (ui.boards?.filter ?? "");
}

/** The board list as it shows now: the read, its marks and order, and the filter as typed. */
export function boardListViewOf(ui: PaneUi): BoardListView | undefined {
  if (!ui.boards) return undefined;
  const filter = boardListFilterOf(ui);
  const { filter: _kept, ...rest } = ui.boards;
  return { ...rest, ...(filter ? { filter } : {}) };
}

/** The board list's boards as they show now, in every group (folded ones too). */
export function shownBoardListRows(ui: PaneUi): BoardListRow[] {
  const view = boardListViewOf(ui);
  return view ? boardListRows(view) : [];
}

/** The rows the selection moves over now: group headings and the boards of open groups. */
export function shownBoardListItems(ui: PaneUi): BoardListItem[] {
  const view = boardListViewOf(ui);
  return view ? boardListItems(view) : [];
}

/** The selected row of the board list: a board or a group heading. */
export function selectedBoardListItem(ui: PaneUi): BoardListItem | undefined {
  const view = boardListViewOf(ui);
  if (!view) return undefined;
  const items = boardListItems(view);
  return items[boardListAt(view, items)];
}

/** The board list's selected board; none on a group heading. */
export function selectedBoardListRow(ui: PaneUi): BoardListRow | undefined {
  const it = selectedBoardListItem(ui);
  return it?.kind === "board" ? it.row : undefined;
}

/** The list's selection on a row that is shown: the same one, else (boardListAt) the board on screen or the first board. */
function syncBoardList(ui: PaneUi): PaneUi {
  if (!ui.boards) return ui;
  const it = selectedBoardListItem(ui);
  return { ...ui, boards: { ...ui.boards, selected: it ? boardListItemKey(it) : undefined } };
}

/** `b`: open the board list over the screen, and ask the screen to read it. What was open under it stays as it was. */
const openBoards: Binding = (ui) => ({ ui: { ...ui, boards: {} }, intent: { type: "boards" } });

/**
 * The board list with what reading it returned. `current` is the board on
 * screen, `folder` the one `.mcp.json` names for this folder: the list marks
 * both and puts the current one first. The selection starts on it.
 */
export function withBoardList(
  ui: PaneUi,
  read: PaneBoardList,
  marks: { current?: string; folder?: string; folderCodes?: string[]; scope?: "folder" | "all"; folderName?: string; nearby?: string[]; links?: BoardListView["links"]; readAt?: number } = {}
): PaneUi {
  if (!ui.boards) return ui;
  const boards: BoardListView = {
    ...ui.boards,
    read,
    readAt: marks.readAt ?? ui.boards.readAt ?? Date.now(),
    ...(marks.current ? { current: marks.current } : {}),
    ...(marks.folder ? { folder: marks.folder } : {}),
    ...(marks.folderName ? { folderName: marks.folderName } : {}),
    ...(marks.nearby?.length ? { nearby: marks.nearby } : {}),
    ...(marks.links ? { links: marks.links } : {}),
    ...(marks.folderCodes?.length ? { folderCodes: marks.folderCodes } : {}),
    ...(marks.scope ? { scope: marks.scope } : {}),
  };
  return syncBoardList({ ...ui, boards });
}

/**
 * The board list open over the screen, already read (as resolvePaneStart read
 * it), with no `boards` intent. The live pane starts at home instead
 * (`startAtHome`).
 */
export function startInBoardList(ui: PaneUi, read: PaneBoardList, marks: { folderCodes?: string[]; scope?: "folder" | "all"; readAt?: number }): PaneUi {
  return withBoardList({ ...ui, boards: {} }, read, marks);
}

/** `a` in the board list: this folder's boards (and those of the folders above it) only, or every board. Only when there are some. */
const toggleScope: Binding = (ui, key) => {
  if (!ui.boards?.read?.ok || !hasFolderBoards(ui.boards) || key.sequence === "A") return { ui };
  const scope = ui.boards.scope === "folder" ? ("all" as const) : ("folder" as const);
  return { ui: syncBoardList({ ...ui, boards: { ...ui.boards, scope } }) };
};

/** j/k in the board list: over the group headings and the boards of open groups as one list. */
const moveInList = (by: number): Binding => (ui) => {
  const view = boardListViewOf(ui);
  const items = view ? boardListItems(view) : [];
  if (!ui.boards || !view || !items.length) return { ui };
  const to = items[Math.max(0, Math.min(items.length - 1, boardListAt(view, items) + by))];
  return { ui: { ...ui, boards: { ...ui.boards, selected: boardListItemKey(to) } } };
};

/**
 * The board list's movement keys move by boards: Ctrl-d half the boards the
 * screen shows, Ctrl-f and the page keys all of them (rows over the rows a
 * board takes, render.ts boardListLinesPerBoard), counting boards and not the
 * headings passed on the way; gg and G to the first and last row.
 */
const BOARD_LIST_MOTION: Motion = {
  by: (rows) => (ui) => {
    const view = boardListViewOf(ui);
    const items = view ? boardListItems(view) : [];
    if (!ui.boards || !view || !items.length || !rows) return { ui };
    // The screen's rows: the rows it shows plus its header and footer (index.ts withViewRows).
    const per = boardListLinesPerBoard(ui.viewRows === undefined ? undefined : ui.viewRows + 4);
    const boards = Math.abs(rows) >= Number.MAX_SAFE_INTEGER / 2 ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.floor(Math.abs(rows) / per));
    const step = Math.sign(rows);
    let at = boardListAt(view, items);
    for (let passed = 0; passed < boards && at + step >= 0 && at + step < items.length; ) {
      at += step;
      if (items[at].kind === "board") passed++;
    }
    return { ui: { ...ui, boards: { ...ui.boards, selected: boardListItemKey(items[at]) } } };
  },
  top: (ui, key) => BOARD_LIST_MOTION.by(-Number.MAX_SAFE_INTEGER)(ui, key),
  bottom: (ui, key) => BOARD_LIST_MOTION.by(Number.MAX_SAFE_INTEGER)(ui, key),
};

/** Enter or `i` on a group heading: fold it, or open it, the selection staying on it. */
function toggleGroup(ui: PaneUi, it: Extract<BoardListItem, { kind: "group" }>): KeyResult {
  if (!ui.boards) return { ui };
  const folds = { ...ui.boards.folds, [it.group.key]: !it.group.folded };
  return { ui: { ...ui, boards: { ...ui.boards, folds, selected: boardListItemKey(it) } } };
}

/** `i` in the board list: on a group heading, fold or open it. On a board, nothing. */
const listInfo: Binding = (ui) => {
  const it = selectedBoardListItem(ui);
  return it?.kind === "group" ? toggleGroup(ui, it) : { ui };
};

/** The board list with the counts read for one board (or `reading` for several), while it is open. */
export function withBoardStats(ui: PaneUi, stats: Record<string, BoardStatsRead>): PaneUi {
  if (!ui.boards) return ui;
  return { ...ui, boards: { ...ui.boards, stats: { ...ui.boards.stats, ...Object.fromEntries(Object.entries(stats).map(([c, s]) => [c.toUpperCase(), s])) } } };
}

/** Esc (or `b` again): close the list. Nothing under it changed. */
const closeBoards: Binding = (ui) => ({ ui: withoutBoards(ui) });

/** The ui with the board list closed: exactly the ui it was opened over. */
function withoutBoards(ui: PaneUi): PaneUi {
  const { boards: _closed, ...rest } = ui;
  return rest;
}

/** `N` in the board list: the prompt for a new board's name. Only where the list was read (local mode). */
const askNewBoard: Binding = (ui) => (ui.boards?.read?.ok ? { ui: openPrompt(ui, "New board name", { kind: "boardName" }) } : { ui });

const endBoardChange = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", boardChange: undefined });

/** `y` in `board` mode: the intent for what was asked about; a new board on approve by exception. The list stays open until the answer is in. */
const confirmBoardChange: Binding = (ui) => {
  const c = ui.boardChange;
  if (!c) return { ui: endBoardChange(ui) };
  if (c.kind === "forget") return { ui: endBoardChange(ui), intent: { type: "forgetBoard", code: c.code, name: c.name, folder: c.folder } };
  return { ui: endBoardChange(ui), intent: { type: "createBoard", name: c.name, policy: "auto" } };
};

/** `e` in `board` mode, asked about a new board: make it on epic, the server's default. On a forget it cancels. */
const createOnEpic: Binding = (ui) => {
  const c = ui.boardChange;
  return c?.kind === "create" ? { ui: endBoardChange(ui), intent: { type: "createBoard", name: c.name, policy: "epic" } } : { ui: endBoardChange(ui) };
};

/** `R` in the board list: the prompt for the selected board's new name, holding the name it has. */
const askRename: Binding = (ui) => {
  const row = ui.boards?.read?.ok ? selectedBoardListRow(ui) : undefined;
  if (!row) return { ui };
  const open = openPrompt(ui, "New name", { kind: "boardRename", code: row.entry.code, from: row.entry.name });
  return { ui: { ...open, prompt: { ...open.prompt!, text: row.entry.name.slice(0, BOARD_NAME_MAX) } } };
};

/** `D` in the board list: ask the screen to read what the selected board holds; it asks for the code once that is in. */
const askDelete: Binding = (ui) => {
  const row = ui.boards?.read?.ok ? selectedBoardListRow(ui) : undefined;
  return row ? { ui, intent: { type: "deleteCheck", code: row.entry.code, name: row.entry.name } } : { ui };
};

/** The prompt for the board's code, once what it holds was read and nothing on it is executing. Only with the list still open. */
export function askDeleteBoard(ui: PaneUi, code: string, name: string, contents: BoardContents): PaneUi {
  if (!ui.boards || ui.mode !== "browse") return ui;
  return openPrompt(ui, `Type ${code} to delete it`, { kind: "deleteCode", code, name, contents });
}

/** Any other key in `board` mode: nothing is sent. */
const cancelBoardChange: Binding = (ui) => ({ ui: endBoardChange(ui) });

/**
 * Enter: switch to the selected board (the list closes); the screen records
 * it for this folder, asking nothing. On the board already on screen, only
 * close. On a group heading, fold or open it.
 */
const switchToSelected: Binding = (ui) => {
  const it = selectedBoardListItem(ui);
  if (it?.kind === "group") return toggleGroup(ui, it);
  const row = it?.row;
  if (!row) return { ui };
  const closed = withoutBoards(ui);
  if (row.here) return { ui: closed };
  return { ui: closed, intent: { type: "switch", code: row.entry.code, name: row.entry.name } };
};

/**
 * `F` in the board list: ask to forget the selected board for the folder it
 * is listed under (This folder, or a Used from group). Nothing on a board
 * listed by age (used from no folder), or one This folder holds only through
 * `.mcp.json`.
 */
const askForget: Binding = (ui) => {
  const it = ui.boards?.read?.ok ? selectedBoardListItem(ui) : undefined;
  if (it?.kind !== "board" || !it.group.folder) return { ui };
  const code = it.row.entry.code.toUpperCase();
  const view = ui.boards!;
  const used =
    it.group.kind === "here"
      ? (view.folderCodes ?? []).some((c) => c.toUpperCase() === code)
      : (view.links ?? []).some((l) => l.folder === it.group.folder && l.code.toUpperCase() === code);
  if (!used) return { ui };
  return { ui: { ...ui, mode: "board", boardChange: { kind: "forget", code: it.row.entry.code, name: it.row.entry.name, folder: it.group.folder } } };
};

/**
 * The board list with this folder's boards as folders.json has them now
 * (after `F`, or a board opened here): which boards are this folder's, and
 * every folder's uses (the Used from groups). With none left here or above,
 * the list shows every board.
 */
export function withBoardFolders(ui: PaneUi, folderCodes: string[], links?: BoardListView["links"]): PaneUi {
  if (!ui.boards) return ui;
  const { folderCodes: _was, links: _links, ...rest } = ui.boards;
  const boards: BoardListView = {
    ...rest,
    ...(folderCodes.length ? { folderCodes } : {}),
    ...(links ?? _links ? { links: links ?? _links } : {}),
  };
  return syncBoardList({ ...ui, boards: !hasFolderBoards(boards) && boards.scope === "folder" ? { ...boards, scope: "all" } : boards });
}

/** `/` in the board list: the filter prompt, holding the one kept so far. Nothing while the list is being read or offers nothing. */
const filterBoards: Binding = (ui) => {
  if (!ui.boards?.read?.ok) return { ui };
  const open = openPrompt(ui, "Filter", { kind: "filter" });
  return { ui: { ...open, prompt: { ...open.prompt!, text: ui.boards.filter ?? "" } } };
};

// ── the offer of approve by exception ──

/** The offer is on screen and its keys act: Waiting on you has the focus and no plan is open in it. */
const offerHere = (ui: PaneUi): PolicyOffer | undefined => (ui.offer && ui.section === "waiting" && !planOpen(ui) ? ui.offer : undefined);

/** The ui with the offer the screen worked out for this board (undefined: none shown). */
export function withOffer(ui: PaneUi, offer: PolicyOffer | undefined): PaneUi {
  if (ui.offer?.code === offer?.code && ui.offer?.from === offer?.from) return ui;
  return { ...ui, offer };
}

/** `P` under Waiting on you with the offer on screen: the policy change to auto, confirmed by typing its name, as from the settings. */
const takeOffer: Binding = (ui) => {
  const o = offerHere(ui);
  return o ? { ui: openPrompt(ui, "Type auto to confirm", { kind: "policyName", from: o.from, to: "auto" }) } : { ui };
};

/** `x` under Waiting on you with the offer on screen: hide it for this board. Elsewhere: what `x` does there. */
const hideOfferOr =
  (otherwise: Binding): Binding =>
  (ui, key) => {
    const o = offerHere(ui);
    return o ? { ui: { ...ui, offer: undefined }, intent: { type: "dismissOffer", code: o.code } } : otherwise(ui, key);
  };

// ── the settings ──

/** `s`: open the board's settings over the screen, and ask the screen to read them. What was open under them stays as it was. */
const openSettings: Binding = (ui) => ({ ui: { ...ui, settings: { scroll: 0 } }, intent: { type: "settings" } });

/** Esc or `s` in the settings: close them. Nothing under them changed. */
const closeSettings: Binding = (ui) => {
  const { settings: _closed, ...rest } = ui;
  return { ui: rest };
};

/** j/k, g and G in the settings: the screen keeps the scroll within the view (layout.settingsScrollMax). */
const scrollSettings = (to: (scroll: number) => number): Binding => (ui) =>
  ui.settings ? { ui: { ...ui, settings: { ...ui.settings, scroll: Math.max(0, to(ui.settings.scroll)) } } } : { ui };

/** The settings with what reading them returned (or why nothing was read), if they are still open. */
export function withSettings(ui: PaneUi, read: SettingsRead | { none: string }): PaneUi {
  if (!ui.settings) return ui;
  return { ...ui, settings: "none" in read ? { ...ui.settings, none: read.none } : { ...ui.settings, read } };
}

/** `P` in the settings, once the policy is read: list the four policies to change it to. */
const askPolicy: Binding = (ui) => {
  const p = ui.settings?.read?.policy;
  return p?.ok ? { ui: { ...ui, mode: "policy", policyChange: { from: p.policy } } } : { ui };
};

const endPolicy = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", policyChange: undefined });

/** A number in `policy` mode, on the list: pick that policy. The one in force cancels. `auto` and `peer` ask for the name typed out; the others for a `y`. */
const pickPolicy = (n: number): Binding => (ui) => {
  const c = ui.policyChange;
  const to = POLICIES[n - 1];
  if (!c || c.to || !to || to === c.from) return { ui: endPolicy(ui) };
  if (typedToConfirm(to)) return { ui: openPrompt(endPolicy(ui), `Type ${to} to confirm`, { kind: "policyName", from: c.from, to }) };
  return { ui: { ...ui, policyChange: { ...c, to } } };
};

/** `y` in `policy` mode, once a policy that a `y` confirms is picked: the policy intent. On the list it cancels. */
const confirmPolicy: Binding = (ui) => {
  const c = ui.policyChange;
  if (!c?.to || typedToConfirm(c.to)) return { ui: endPolicy(ui) };
  return { ui: endPolicy(ui), intent: { type: "policy", from: c.from, to: c.to } };
};

/** Any other key in `policy` mode: nothing changes. */
const cancelPolicy: Binding = (ui) => ({ ui: endPolicy(ui) });

/** The settings' keys: while they are open in browse mode, the only ones. */
export const SETTINGS_KEYS: Record<string, Binding> = {
  ...motionKeys({ by: (n) => scrollSettings((s) => s + n), top: scrollSettings(() => 0), bottom: scrollSettings(() => Number.MAX_SAFE_INTEGER) }),
  P: askPolicy,
  j: scrollSettings((s) => s + 1),
  down: scrollSettings((s) => s + 1),
  k: scrollSettings((s) => s - 1),
  up: scrollSettings((s) => s - 1),
  g: scrollSettings(() => 0),
  home: scrollSettings(() => 0),
  G: scrollSettings(() => Number.MAX_SAFE_INTEGER),
  end: scrollSettings(() => Number.MAX_SAFE_INTEGER),
  escape: closeSettings,
  s: closeSettings,
  q: quit,
};

// ── the repos ──

/** `v`: open the workspace's repos over the screen, and ask the screen to list and read them. What was open under it stays as it was. */
const openRepos: Binding = (ui) => ({ ui: { ...ui, repos: emptyReposView() }, intent: { type: "repos" } });

/** Esc or `v` in the repos: close them. Nothing under them changed. */
const closeRepos: Binding = (ui) => {
  const { repos: _closed, ...rest } = ui;
  return { ui: rest };
};

/** A change to the repos view, and what it asks the screen for. */
const onRepos =
  (f: (v: ReposView) => { view: ReposView; ask?: ReposAsk } | ReposView): Binding =>
  (ui) => {
    if (!ui.repos) return { ui };
    const out = f(ui.repos);
    const r = "view" in out ? out : { view: out };
    return { ui: { ...ui, repos: r.view }, ...(r.ask ? { intent: r.ask } : {}) };
  };

/** j/k by the focus: the repo, the setting row, or the scroll of what the repo has now. */
const reposBy = (n: number): Binding =>
  onRepos((v) => (v.focus === "repos" ? moveRepo(v, n) : v.focus === "settings" ? moveRow(v, n) : scrollNow(v, n)));

/** The ui with the repos view changed by `f`, if it is still open. */
export function withRepos(ui: PaneUi, f: (v: ReposView) => ReposView): PaneUi {
  return ui.repos ? { ...ui, repos: f(ui.repos) } : ui;
}

/** The repos' keys: while they are open in browse mode with no choice open, the only ones. */
export const REPOS_KEYS: Record<string, Binding> = {
  ...motionKeys(clampedMotion(reposBy)),
  j: reposBy(1),
  down: reposBy(1),
  k: reposBy(-1),
  up: reposBy(-1),
  tab: onRepos((v) => cycleFocus(v, 1)),
  "shift-tab": onRepos((v) => cycleFocus(v, -1)),
  return: onRepos(enterRepos),
  enter: onRepos(enterRepos),
  escape: closeRepos,
  v: closeRepos,
  q: quit,
};

/** A key while a choice, a prompt or the confirmation is open in the repos: the only key that acts. */
const reposStep = (ui: PaneUi, key: PaneKey): KeyResult => {
  const text = key.sequence && !key.ctrl && !key.meta ? key.sequence : undefined;
  return onRepos((v) => reposStepKey(v, keyName(key), text))(ui, key);
};

// ── the documents ──

/** The documents' list filter right now: the prompt's text while it is being typed, else the one kept. */
export function docsFilterOf(ui: PaneUi): string {
  return ui.docs && !ui.docs.open && ui.mode === "prompt" && ui.prompt?.purpose.kind === "filter" ? ui.prompt.text : (ui.docs?.filter ?? "");
}

/** The documents as they show now: the read, the open tab, and the filter as typed. */
export function docsViewOf(ui: PaneUi): DocsView | undefined {
  if (!ui.docs) return undefined;
  const filter = docsFilterOf(ui);
  const { filter: _kept, ...rest } = ui.docs;
  return { ...rest, ...(filter ? { filter } : {}) };
}

/** The list's selection on a tab that is shown: the same one, else the first. */
function syncDocs(ui: PaneUi): PaneUi {
  if (!ui.docs) return ui;
  const rows = docRows(docsViewOf(ui)!);
  const selected = rows.some((d) => d.id === ui.docs!.selected) ? ui.docs.selected : rows[0]?.id;
  return { ...ui, docs: { ...ui.docs, selected } };
}

/** The list of documents with what reading it returned. The selection stays on the same tab, else the first. */
export function withDocList(ui: PaneUi, read: DocList): PaneUi {
  return ui.docs ? syncDocs({ ...ui, docs: { ...ui.docs, read } }) : ui;
}

/**
 * The open tab with what reading it returned, if it is still the one open. A
 * read that fails after a good one keeps the good one on screen.
 */
export function withDocTab(ui: PaneUi, id: string, read: DocTab): PaneUi {
  const open = ui.docs?.open;
  if (!open || open.id !== id) return ui;
  if (!read.ok && open.read?.ok) return ui;
  return { ...ui, docs: { ...ui.docs!, open: { ...open, read } } };
}

/** `d`: open the list of documents over the screen, and ask the screen to read it. What was open under it stays as it was. */
const openDocs: Binding = (ui) => ({ ui: { ...ui, docs: {} }, intent: { type: "docs" } });

/** Esc in the list, or `d` anywhere in the documents: close them. Nothing under them changed. */
const closeDocs: Binding = (ui) => {
  const { docs: _closed, ...rest } = ui;
  return { ui: rest };
};

/** j/k in the list. */
const moveInDocs = (by: number): Binding => (ui) => {
  const rows = ui.docs ? docRows(docsViewOf(ui)!) : [];
  if (!ui.docs || !rows.length) return { ui };
  const i = Math.max(0, rows.findIndex((d) => d.id === ui.docs!.selected));
  const to = rows[Math.max(0, Math.min(rows.length - 1, i + by))];
  return { ui: { ...ui, docs: { ...ui.docs, selected: to.id } } };
};

/** Enter in the list: open the selected tab at its top, and ask the screen to read it. */
const openDoc: Binding = (ui) => {
  const rows = ui.docs ? docRows(docsViewOf(ui)!) : [];
  const d = rows.find((r) => r.id === ui.docs?.selected) ?? rows[0];
  if (!ui.docs || !d) return { ui };
  return { ui: { ...ui, docs: { ...ui.docs, selected: d.id, open: { id: d.id, name: d.name, scroll: 0 } } }, intent: { type: "doc", id: d.id } };
};

/** `/` in the list: the filter prompt, holding the one kept so far. Nothing while it is being read or failed. */
const filterDocs: Binding = (ui) => {
  if (!ui.docs?.read?.ok) return { ui };
  const open = openPrompt(ui, "Filter", { kind: "filter" });
  return { ui: { ...open, prompt: { ...open.prompt!, text: ui.docs.filter ?? "" } } };
};

/** j/k, g and G in an open tab: the screen keeps the scroll within the tab (layout.docScrollMax). */
const scrollDoc = (to: (scroll: number) => number): Binding => (ui) => {
  const open = ui.docs?.open;
  return open ? { ui: { ...ui, docs: { ...ui.docs!, open: { ...open, scroll: Math.max(0, to(open.scroll)) } } } } : { ui };
};

/** `e` in an open tab with notes: ask the screen to open the selected note in the owner's editor. */
const editNoteKey: Binding = (ui) => (ui.docs?.open?.read?.ok && ui.docs.open.read.notes.length ? { ui, intent: { type: "editNote" } } : { ui });

/** Esc in an open tab: back to the list, on the same tab. */
const closeDoc: Binding = (ui) => {
  if (!ui.docs?.open) return { ui };
  const { open: _closed, ...rest } = ui.docs;
  return { ui: syncDocs({ ...ui, docs: rest }) };
};

/** The list of documents' keys: while it is open in browse mode, the only ones. */
export const DOC_LIST_KEYS: Record<string, Binding> = {
  ...motionKeys(clampedMotion(moveInDocs)),
  j: moveInDocs(1),
  down: moveInDocs(1),
  k: moveInDocs(-1),
  up: moveInDocs(-1),
  return: openDoc,
  enter: openDoc,
  "/": filterDocs,
  escape: closeDocs,
  d: closeDocs,
  q: quit,
};

/** An open tab's keys: the only ones while it is open. */
export const DOC_KEYS: Record<string, Binding> = {
  ...motionKeys({ by: (n) => scrollDoc((s) => s + n), top: scrollDoc(() => 0), bottom: scrollDoc(() => Number.MAX_SAFE_INTEGER) }),
  j: scrollDoc((s) => s + 1),
  down: scrollDoc((s) => s + 1),
  k: scrollDoc((s) => s - 1),
  up: scrollDoc((s) => s - 1),
  g: scrollDoc(() => 0),
  home: scrollDoc(() => 0),
  G: scrollDoc(() => Number.MAX_SAFE_INTEGER),
  end: scrollDoc(() => Number.MAX_SAFE_INTEGER),
  e: editNoteKey,
  escape: closeDoc,
  d: closeDocs,
  q: quit,
};

// ── the app chart ──

/**
 * `c`: open the app chart over the screen, the machines list focused, and ask
 * the screen to read it. From a plan, on the first machine its tickets change.
 * What was open under it stays.
 */
const openAppChart: Binding = (ui) => {
  const machine = planOpen(ui) ? planMachines(planTickets(ui))[0] : undefined;
  return { ui: { ...ui, appChart: { focus: "machines", scroll: 0, ...(machine ? { machine } : {}) } }, intent: { type: "appChart" } };
};

/** The machines a plan's tickets' charts address, by key, in plan order. */
export function planMachines(tickets: PaneTicketRow[]): string[] {
  const body = (t: PaneTicketRow) => t.chartText?.body;
  return [...new Set(tickets.flatMap((t) => (body(t) && /state[\s-]?chart/i.test(body(t)!) ? parseStatecharts(body(t)).map((c) => machineAddress(c.name).key) : [])))];
}

/** Esc on the chart, or `c` anywhere in it: close it. Nothing under it changed. */
const closeAppChart: Binding = (ui) => {
  const { appChart: _closed, ...rest } = ui;
  return { ui: rest };
};

/**
 * The chart with what reading the tab returned, if it is still open, and when
 * (ms). A read that fails after a good one keeps the good one on screen.
 */
export function withAppChart(ui: PaneUi, read: AppChartRead, at: number): PaneUi {
  const v = ui.appChart;
  if (!v) return ui;
  if (!read.ok && v.read?.ok) return ui;
  return { ...ui, appChart: { ...v, read, at } };
}

const appModelOfUi = (ui: PaneUi) => (ui.appChart ? appModelOf(ui.appChart.read, ui.board, ui.appChart.at) : undefined);
const withAppView = (ui: PaneUi, v: Partial<AppChartView>): PaneUi => (ui.appChart ? { ...ui, appChart: { ...ui.appChart, ...v } } : ui);

/** h/l, and j/k with the machines focused: the next machine, stopping at both ends. Its diagram starts at its top, its first ticket selected. */
const moveMachine = (by: number): Binding => (ui) => {
  const model = appModelOfUi(ui);
  const m = selectedMachine(model, ui.appChart ?? {});
  if (!model || !m) return { ui };
  const to = model.machines[Math.max(0, Math.min(model.machines.length - 1, model.machines.indexOf(m) + by))];
  return to === m ? { ui } : { ui: withAppView(ui, { machine: to.view.key, ticket: undefined, scroll: 0, flip: false }) };
};

/** j/k with the legend focused: the next ticket of the machine's legend, stopping at both ends. */
const moveAppTicket = (by: number): Binding => (ui) => {
  const m = selectedMachine(appModelOfUi(ui), ui.appChart ?? {});
  const e = selectedEntry(m, ui.appChart ?? {});
  if (!m || !e) return { ui };
  const to = m.legend[Math.max(0, Math.min(m.legend.length - 1, m.legend.indexOf(e) + by))];
  return to === e ? { ui } : { ui: withAppView(ui, { ticket: to.ref, flip: false }) };
};

/** j/k with the diagram focused: its scroll (the screen keeps it within the diagram, layout.appScrollMax). */
const scrollDiagram = (by: number): Binding => (ui) => (ui.appChart ? { ui: withAppView(ui, { scroll: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, ui.appChart.scroll + by)) }) } : { ui });

/** What j/k (and the movement keys) do on the chart: by what has the focus. */
const appChartBy = (n: number): Binding => (ui, key) => {
  const focus = ui.appChart?.focus;
  return (focus === "legend" ? moveAppTicket(n) : focus === "diagram" ? scrollDiagram(n) : moveMachine(n))(ui, key);
};

const APP_FOCUS: AppChartFocus[] = ["machines", "legend", "diagram"];

/** tab and shift-tab: the focus round the machines, the legend and the diagram. */
const cycleAppFocus = (by: number): Binding => (ui) => {
  const v = ui.appChart;
  if (!v?.read?.ok) return { ui };
  return { ui: withAppView(ui, { focus: APP_FOCUS[(APP_FOCUS.indexOf(v.focus) + by + APP_FOCUS.length) % APP_FOCUS.length] }) };
};

/** Enter: on the machines, on to the legend; on a legend ticket, open it in full and ask the screen to read it. */
const appChartEnter: Binding = (ui) => {
  const v = ui.appChart;
  if (!v?.read?.ok) return { ui };
  if (v.focus !== "legend") return { ui: withAppView(ui, { focus: "legend" }) };
  const e = selectedEntry(selectedMachine(appModelOfUi(ui), v), v);
  if (!e?.id) return { ui };
  return { ui: withAppView(ui, { ticket: e.ref, open: { id: e.id, scroll: 0 } }), intent: { type: "ticket", id: e.id } };
};

/** The legend ticket the keys act on: the one open in full, else the selected one while the legend has the focus. */
export function appChartTicket(ui: PaneUi): { id: string; ref: string; verdict?: string } | undefined {
  const v = ui.appChart;
  if (!v || (!v.open && v.focus !== "legend")) return undefined;
  const e = selectedEntry(selectedMachine(appModelOfUi(ui), v), v);
  if (v.open) return { id: v.open.id, ref: e?.id === v.open.id ? e.ref : "" };
  return e?.id ? { id: e.id, ref: e.ref, ...(e.verdict ? { verdict: e.verdict } : {}) } : undefined;
}

/** `S` on an app chart with no tab yet: ask the screen for the regions, then the tasks to add. Elsewhere nothing. */
const seedKey: Binding = (ui) => {
  const v = ui.appChart;
  if (!v?.read?.ok || v.read.chart.exists || ui.answerBlocked) return { ui };
  return { ui, intent: { type: "seedRegions" } };
};

/** The ui asking whether to add one task per region (`seed` mode). No region: nothing to ask. */
export function askSeed(ui: PaneUi, regions: SeedRegion[]): PaneUi {
  return regions.length ? { ...ui, mode: "seed", seeding: { regions } } : ui;
}

const endSeed = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", seeding: undefined });

/** `y` in `seed` mode: add them. */
const confirmSeed: Binding = (ui) => (ui.seeding ? { ui: endSeed(ui), intent: { type: "seed", regions: ui.seeding.regions } } : { ui: endSeed(ui) });

/** Any other key in `seed` mode: nothing is added. */
const cancelSeed: Binding = (ui) => ({ ui: endSeed(ui) });

/** `o` on the app chart once it is read: write it to one HTML file and open it. */
const chartHtmlKey: Binding = (ui) => (ui.appChart?.read?.ok ? { ui, intent: { type: "chartHtml" } } : { ui });

/** `f` on a legend ticket that built differently: draw what it planned, or (again) what it built. */
const flipAppTicket: Binding = (ui) => (appChartTicket(ui)?.verdict === "differs" && !ui.appChart?.open ? { ui: withAppView(ui, { flip: !ui.appChart?.flip }) } : { ui });

/** Esc in a ticket opened from the legend: back to the chart, on the same ticket. */
const closeAppTicket: Binding = (ui) => {
  if (!ui.appChart?.open) return { ui };
  const { open: _closed, ...rest } = ui.appChart;
  return { ui: { ...ui, appChart: rest } };
};

/** j/k in a ticket opened from the legend: its scroll (the screen keeps it within the ticket). */
const scrollAppTicket = (by: number): Binding => (ui) => {
  const o = ui.appChart?.open;
  return o ? { ui: withAppView(ui, { open: { ...o, scroll: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, o.scroll + by)) } }) } : { ui };
};

/** The app chart's keys: while it is open in browse mode, the only ones. */
export const APP_CHART_KEYS: Record<string, Binding> = {
  ...motionKeys(clampedMotion(appChartBy)),
  j: appChartBy(1),
  down: appChartBy(1),
  k: appChartBy(-1),
  up: appChartBy(-1),
  h: moveMachine(-1),
  left: moveMachine(-1),
  l: moveMachine(1),
  right: moveMachine(1),
  tab: cycleAppFocus(1),
  "shift-tab": cycleAppFocus(-1),
  return: appChartEnter,
  enter: appChartEnter,
  f: flipAppTicket,
  M: askMove,
  S: seedKey,
  o: chartHtmlKey,
  escape: closeAppChart,
  c: closeAppChart,
  q: quit,
};

/** A ticket opened from the chart's legend: the only keys while it is open. */
export const APP_TICKET_KEYS: Record<string, Binding> = {
  ...motionKeys(clampedMotion(scrollAppTicket)),
  j: scrollAppTicket(1),
  down: scrollAppTicket(1),
  k: scrollAppTicket(-1),
  up: scrollAppTicket(-1),
  M: askMove,
  escape: closeAppTicket,
  c: closeAppChart,
  q: quit,
};

/** The keys while a session is open over the Fleet: the only ones (no answer, approve, reject or move key acts on what is not on screen). */
export const WATCH_KEYS: Record<string, Binding> = {
  // Forward in time is down: Ctrl-d toward the newest line, Home and gg back to the oldest.
  ...motionKeys({ by: (n) => scrollWatch(-n), top: scrollWatch(Number.MAX_SAFE_INTEGER), bottom: watchLatest }),
  k: scrollWatch(1),
  up: scrollWatch(1),
  j: scrollWatch(-1),
  down: scrollWatch(-1),
  G: watchLatest,
  end: watchLatest,
  escape: closeWatch,
  w: closeWatch,
  q: quit,
};

/** The keys while a launched process's log is open over the Fleet: the only ones, with `T` to stop the process it is the log of. */
export const LAUNCH_LOG_KEYS: Record<string, Binding> = {
  // As for a session: forward in time is down.
  ...motionKeys({ by: (n) => scrollLaunchLog(-n), top: scrollLaunchLog(Number.MAX_SAFE_INTEGER), bottom: launchLogLatest }),
  k: scrollLaunchLog(1),
  up: scrollLaunchLog(1),
  j: scrollLaunchLog(-1),
  down: scrollLaunchLog(-1),
  G: launchLogLatest,
  end: launchLogLatest,
  escape: closeLaunchLog,
  o: closeLaunchLog,
  T: askStop,
  q: quit,
};

/** The board list's keys: while it is open in browse mode, the only ones. Any key not here does nothing. */
export const BOARD_LIST_KEYS: Record<string, Binding> = {
  ...motionKeys(BOARD_LIST_MOTION),
  j: moveInList(1),
  down: moveInList(1),
  k: moveInList(-1),
  up: moveInList(-1),
  return: switchToSelected,
  enter: switchToSelected,
  "/": filterBoards,
  i: listInfo,
  a: toggleScope,
  N: askNewBoard,
  R: askRename,
  D: askDelete,
  F: askForget,
  escape: closeBoards,
  b: closeBoards,
  q: quit,
};

/**
 * The ui once the pane is on another board: everything tied to the old board
 * goes (the Board's selection, folds and filter, a ticket open in full, a
 * plan, an approval or rejection being asked about, the Board's row counts);
 * the local half (the cards, the picked line, Your rules and its filter) stays.
 */
export function switchedUi(ui: PaneUi): PaneUi {
  const p = ui.prompt?.purpose.kind;
  // Asking about the old board, or typing for it (a reason, the Board's filter, the board list's filter).
  const asking =
    ui.mode === "approve" ||
    ui.mode === "reject" ||
    ui.mode === "move" ||
    ui.mode === "batch" ||
    ui.mode === "compose" ||
    ui.mode === "policy" ||
    ui.mode === "board" ||
    ui.mode === "seed" ||
    ui.mode === "stop" ||
    (ui.mode === "prompt" && (p === "reason" || p === "note" || p === "batchReason" || p === "title" || p === "body" || p === "policyName" || p === "boardName" || p === "boardRename" || p === "deleteCode" || (p === "filter" && (ui.section === "board" || !!ui.boards || !!ui.docs))));
  // The rows of Waiting on you below the card, the Board and Working are the old board's: back to the top there.
  const local = ui.section === "rules" || ui.section === "recent";
  return {
    ...ui,
    ...(asking ? { mode: "browse" as const, prompt: undefined } : {}),
    boards: undefined,
    docs: undefined,
    settings: undefined,
    appChart: undefined,
    seeding: undefined,
    approving: undefined,
    answeringOnce: undefined,
    rejecting: undefined,
    moving: undefined,
    batch: undefined,
    composing: undefined,
    policyChange: undefined,
    boardChange: undefined,
    offer: undefined,
    marked: [],
    approvals: [],
    working: [],
    board: EMPTY_BOARD,
    boardKey: undefined,
    boardFilter: undefined,
    boardFolds: {},
    boardOpen: undefined,
    boardScroll: 0,
    plan: undefined,
    fleet: [],
    fleetKey: undefined,
    watch: undefined,
    launchLog: undefined,
    stopping: undefined,
    home: undefined,
    ...(local ? {} : { selected: 0, expanded: false }),
  };
}

/**
 * The ui once the board on screen was deleted from the pane: everything tied to
 * it goes (as for a switch), and the board list opens, to be read again, with
 * no board on screen until one is picked.
 */
export function deletedBoardUi(ui: PaneUi): PaneUi {
  return { ...switchedUi(ui), boards: {} };
}

// ── home ──

/** `H`: open home over the screen, its first row selected. Everything under it stays as it was. */
const openHome: Binding = (ui) => ({ ui: { ...ui, home: { selected: 0 }, expanded: false } });

/** The ui with home open, as the pane starts with no single board to open. */
export function startAtHome(ui: PaneUi, boards: HomeBoard[]): PaneUi {
  return { ...ui, home: { selected: 0 }, homeBoards: boards };
}

/** The ui with this folder's boards as home lists them now. The selection stays on the same row, kept in bounds. */
export function withHomeBoards(ui: PaneUi, boards: HomeBoard[]): PaneUi {
  if (!ui.home) return { ...ui, homeBoards: boards };
  const was = homeItems(ui.homeBoards ?? [])[ui.home.selected];
  const items = homeItems(boards);
  const kept = !was ? -1 : was.kind === "board" ? items.findIndex((it) => it.kind === "board" && it.code === was.code) : items.findIndex((it) => it.kind === was.kind);
  return { ...ui, homeBoards: boards, home: { selected: kept >= 0 ? kept : Math.min(ui.home.selected, items.length - 1) } };
}

/** Esc or `H` on home: close it, back to what is under it (the board, or the screen with no board). */
const closeHome: Binding = (ui) => {
  const { home: _closed, ...rest } = ui;
  return { ui: rest };
};

/** Up and down on home: the selected row, stopping at both ends. */
const moveHome = (by: number): Binding => (ui) => {
  if (!ui.home) return { ui };
  const last = homeItems(ui.homeBoards ?? []).length - 1;
  return { ui: { ...ui, home: { selected: Math.max(0, Math.min(last, ui.home.selected + by)) } } };
};

/**
 * What a row of home does, by its key or Enter on it. A board: switch to it
 * (home stays until the switch is in, so a refusal shows on it); the board
 * already on screen just closes home. `b` the board list over home, `n` the
 * name of a new board (the board list's create), `r` the pane with Your rules
 * focused, `q` quit.
 */
const homeAction = (ui: PaneUi, index: number): KeyResult => {
  const item = homeItems(ui.homeBoards ?? [])[index];
  if (!ui.home || !item) return { ui };
  const here = { ...ui, home: { selected: index } };
  switch (item.kind) {
    case "board":
      return { ui: here, intent: { type: "switch", code: item.code, name: item.name } };
    case "boards":
      return openBoards(here, {});
    case "new":
      return { ui: openPrompt(here, "New board name", { kind: "boardName" }) };
    case "repos":
      return openRepos(here, {});
    case "rules": {
      const { home: _closed, ...rest } = here;
      return { ui: { ...rest, section: "rules", selected: 0, expanded: false } };
    }
    case "quit":
      return quit(here, {});
  }
};

/** A key on home that names a row: that row's action. */
const homeKey = (key: string): Binding => (ui) => homeAction(ui, homeItems(ui.homeBoards ?? []).findIndex((it) => it.key === key));

/** Home's keys: while it is open in browse mode, the only ones. No answer, approve, reject or move key acts from it. */
export const HOME_KEYS: Record<string, Binding> = {
  ...motionKeys(clampedMotion(moveHome)),
  j: moveHome(1),
  down: moveHome(1),
  k: moveHome(-1),
  up: moveHome(-1),
  return: (ui) => homeAction(ui, ui.home?.selected ?? -1),
  enter: (ui) => homeAction(ui, ui.home?.selected ?? -1),
  ...Object.fromEntries(["1", "2", "3", "4", "5", "b", "n", "r", "v", "q"].map((k) => [k, homeKey(k)])),
  w: (ui) => {
    // The questions line's key: the pane with Waiting on you focused, where the cards are.
    const { home: _closed, ...rest } = ui;
    return { ui: { ...rest, section: "waiting", selected: 0, expanded: false } };
  },
  escape: closeHome,
  H: closeHome,
};

// ── a rule from a correction ──

/**
 * `R` while a rejection's or a send-back's footer offers it: the form, its
 * first step the sentence (his reason, to edit), and the read of what it could
 * match. Nothing without the offer, or where answering is off.
 */
const openRuleForm: Binding = (ui) => {
  const o = ui.ruleOffer;
  if (!o || ui.answerBlocked) return { ui };
  const form: PaneRuleForm = { source: o.source, ...(o.repoName ? { repoName: o.repoName } : {}), say: o.source.reason, step: "match" };
  const next: PaneUi = { ...ui, ruleOffer: undefined, ruleForm: form, mode: "prompt", prompt: { label: "Rule", text: o.source.reason, purpose: { kind: "ruleSay" } } };
  return { ui: next, intent: { type: "ruleCandidates", source: o.source } };
};

const endRuleForm = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", ruleForm: undefined });

/** Esc, or any key a step does not take: the form closes and nothing is written. */
const cancelRuleForm: Binding = (ui) => ({ ui: endRuleForm(ui) });

/** A number at the match step: that candidate. A number past the list (or while it is read) does nothing. */
const ruleFormPick = (n: number): Binding => (ui) => {
  const f = ui.ruleForm;
  if (f?.step !== "match") return { ui: endRuleForm(ui) };
  const c = f.read?.candidates.slice(0, CANDIDATES_SHOWN)[n - 1];
  return c ? { ui: { ...ui, ruleForm: { ...f, match: { kind: "candidate", candidate: c }, step: "verdict" } } } : { ui };
};

/** `l` at the match step: a line pattern he types, then the paths it is kept to, then a line it must catch. */
const ruleFormPattern: Binding = (ui) => {
  const f = ui.ruleForm;
  if (f?.step !== "match") return { ui: endRuleForm(ui) };
  return { ui: openPrompt(ui, "Pattern", { kind: "rulePattern" }) };
};

/** `d` or `a` at the verdict step. Outside a repo the rule is for every repo: on to the review. */
const ruleFormVerdict = (verdict: "deny" | "ask"): Binding => (ui) => {
  const f = ui.ruleForm;
  if (f?.step !== "verdict") return { ui: endRuleForm(ui) };
  if (!f.repoName) return toReview(ui, { ...f, verdict, everyRepo: true });
  return { ui: { ...ui, ruleForm: { ...f, verdict, step: "scope" } } };
};

/** `h` (this repo) or `e` (every repo) at the scope step: on to the review. */
const ruleFormScope = (everyRepo: boolean): Binding => (ui) => {
  const f = ui.ruleForm;
  if (f?.step !== "scope") return { ui: endRuleForm(ui) };
  return toReview(ui, { ...f, everyRepo });
};

const toReview = (ui: PaneUi, f: PaneRuleForm): KeyResult => {
  const form: PaneRuleForm = { ...f, step: "review" };
  return { ui: { ...ui, ruleForm: form }, intent: { type: "ruleReview", form } };
};

/** `y` at the review: save it (the screen refuses one that does not catch its example, and says why). */
const ruleFormSave: Binding = (ui) => {
  const f = ui.ruleForm;
  if (f?.step !== "review") return { ui: endRuleForm(ui) };
  return { ui: endRuleForm(ui), intent: { type: "ruleSave", form: f } };
};

// ── the prompt ──

const toBrowse = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", prompt: undefined });

/** Open the one-line prompt; what it submits to is `purpose`. */
export function openPrompt(ui: PaneUi, label: string, purpose: PromptPurpose): PaneUi {
  return { ...ui, mode: "prompt", prompt: { label, text: "", purpose } };
}

/** The answer intent for the owner's typed sentence; back to browsing, the pick dropped as `y`/`n` drop it. */
const sayIntent = (ui: PaneUi, ids: string[], verdict: Answer["verdict"], say: string): KeyResult => ({
  ui: { ...toBrowse(ui), picked: undefined },
  intent: { type: "answer", ids, answer: { verdict, say } },
});

/**
 * Where a submitted prompt's text goes. Empty text submits nothing. A `say`
 * answer whose first words give a verdict is answered at once; one whose words
 * give none keeps its text and asks, y or n.
 */
function submitPrompt(ui: PaneUi): KeyResult {
  const p = ui.prompt;
  const text = p?.text.trim() ?? "";
  // Enter keeps the filter typed so far; an empty one is no filter.
  if (p?.purpose.kind === "filter" && ui.boards) return { ui: syncBoardList({ ...toBrowse(ui), boards: { ...ui.boards, filter: text || undefined } }) };
  if (p?.purpose.kind === "filter" && ui.docs) return { ui: syncDocs({ ...toBrowse(ui), docs: { ...ui.docs, filter: text || undefined } }) };
  if (p?.purpose.kind === "filter" && ui.section === "board") return { ui: syncBoard({ ...toBrowse(ui), boardFilter: text || undefined }) };
  if (p?.purpose.kind === "filter") return { ui: { ...toBrowse(ui), ruleFilter: text || undefined } };
  // A move's note is optional: Enter with none goes on. Enter sends the move, unless it is one that asks first (moveAsks).
  if (p?.purpose.kind === "note") {
    const { target, move } = p.purpose;
    return moveOrAsk(toBrowse(ui), target, move, text);
  }
  // The paths a typed pattern is kept to may be empty (every file): Enter goes on to the line it must catch.
  if (p?.purpose.kind === "rulePaths" && ui.ruleForm) {
    const form = { ...ui.ruleForm, paths: text || undefined };
    return { ui: { ...toBrowse(ui), ruleForm: form, mode: "prompt", prompt: { label: "Example", text: literalOf(form.pattern ?? ""), purpose: { kind: "ruleExample" } } } };
  }
  // A new task's body may be empty: Enter with none goes on. Nothing is sent yet: the footer asks, y or h.
  if (p?.purpose.kind === "body") {
    const { title, epic } = p.purpose;
    return { ui: { ...toBrowse(ui), mode: "compose", composing: { title, body: text, ...(epic ? { epic } : {}) } } };
  }
  if (!p || !text) return { ui };
  switch (p.purpose.kind) {
    case "use":
      return { ui: toBrowse(ui), intent: { type: "answer", ids: p.purpose.ids, answer: { verdict: "deny", use: text } } };
    case "say": {
      const say = answerSentence(p.text);
      const verdict = verdictOfWords(say);
      return verdict ? sayIntent(ui, p.purpose.ids, verdict, say) : { ui: { ...ui, mode: "confirm" } };
    }
    case "reason":
      // One ticket, saving no rule: Enter on its reason rejects it (re-proposing it is one move, `M`).
      if (p.purpose.target.kind === "ticket" && !p.purpose.always) return { ui: toBrowse(ui), intent: { type: "reject", target: p.purpose.target, reason: text } };
      // An epic, or a rejection that saves a rule: the footer states what will be rejected, the reason and what it does, and waits for y.
      return { ui: { ...toBrowse(ui), mode: "reject", rejecting: { target: p.purpose.target, reason: text, ...(p.purpose.always ? { always: true as const } : {}) } } };
    case "batchReason":
      // The same, for every picked ticket, with the one reason.
      return { ui: { ...toBrowse(ui), mode: "batch", batch: { verb: "reject", tickets: p.purpose.tickets, reason: text } } };
    case "title": {
      const epic = p.purpose.epic;
      return { ui: openPrompt(toBrowse(ui), "Body", { kind: "body", title: text, ...(epic ? { epic } : {}) }) };
    }
    case "boardName":
      // Nothing is sent yet: the footer says what will be made and waits for y.
      return { ui: { ...toBrowse(ui), mode: "board", boardChange: { kind: "create", name: text } } };
    case "boardRename": {
      const { code, from } = p.purpose;
      // The same name: nothing to send. Else Enter renames it: the old name is one more rename away.
      if (text === from.trim()) return { ui: toBrowse(ui) };
      return { ui: toBrowse(ui), intent: { type: "renameBoard", code, from, to: text } };
    }
    case "deleteCode": {
      // The board's code, exactly (case aside), or nothing is sent.
      const { code, name } = p.purpose;
      return text.toUpperCase() === code.toUpperCase()
        ? { ui: toBrowse(ui), intent: { type: "deleteBoard", code, name } }
        : { ui: toBrowse(ui), intent: { type: "deleteMismatch", typed: text, code } };
    }
    case "ruleSay":
      return ui.ruleForm ? { ui: { ...toBrowse(ui), mode: "ruleForm", ruleForm: { ...ui.ruleForm, say: text, step: "match" } } } : { ui: toBrowse(ui) };
    case "rulePattern":
      return ui.ruleForm ? { ui: openPrompt({ ...toBrowse(ui), ruleForm: { ...ui.ruleForm, pattern: text } }, "Only in", { kind: "rulePaths" }) } : { ui: toBrowse(ui) };
    case "ruleExample": {
      const f = ui.ruleForm;
      if (!f?.pattern) return { ui: toBrowse(ui) };
      const match: RuleFormMatch = { kind: "lines", pattern: f.pattern, ...(f.paths ? { paths: f.paths } : {}), example: text };
      return { ui: { ...toBrowse(ui), mode: "ruleForm", ruleForm: { ...f, match, step: "verdict" } } };
    }
    case "policyName": {
      // The policy's name, exactly (case aside), or nothing is sent.
      const { from, to } = p.purpose;
      return text.toLowerCase() === to ? { ui: toBrowse(ui), intent: { type: "policy", from, to } } : { ui: toBrowse(ui), intent: { type: "policyMismatch", typed: text, to } };
    }
  }
  return { ui };
}

/** `y` or `n` in `confirm` mode: the typed sentence, with the verdict the owner just gave it. */
const confirmAs = (verdict: Answer["verdict"]): Binding => (ui) => {
  const p = ui.prompt;
  if (!p || p.purpose.kind !== "say") return { ui: toBrowse(ui) };
  return sayIntent(ui, p.purpose.ids, verdict, answerSentence(p.text));
};

/** Escape: drop the prompt (and in `confirm`, the typed text with it). Nothing is written. In the filter prompt: no filter. */
const cancel: Binding = (ui) => {
  if (ui.prompt?.purpose.kind.startsWith("rule")) return { ui: { ...toBrowse(ui), ruleForm: undefined } };
  if (ui.prompt?.purpose.kind !== "filter") return { ui: toBrowse(ui) };
  if (ui.boards) return { ui: syncBoardList({ ...toBrowse(ui), boards: { ...ui.boards, filter: undefined } }) };
  if (ui.docs) return { ui: syncDocs({ ...toBrowse(ui), docs: { ...ui.docs, filter: undefined } }) };
  if (ui.section === "board") return { ui: syncBoard({ ...toBrowse(ui), boardFilter: undefined }) };
  return { ui: keepRule(ui, { ...toBrowse(ui), ruleFilter: undefined }) };
};

/** The ui after the prompt's text changed: in the filter prompt, the selection kept on the same rule (or Board row), else the first. */
const retyped = (ui: PaneUi, next: PaneUi): PaneUi => {
  if (next.prompt?.purpose.kind !== "filter") return next;
  if (next.boards) return syncBoardList(next);
  if (next.docs) return syncDocs(next);
  if (next.section === "board") return syncBoard(next);
  const kept = keepRule(ui, { ...next, selected: -1 });
  return kept.selected < 0 ? { ...kept, selected: 0 } : kept;
};

/** A key that types text: one or more printable characters, no ctrl or meta. */
const printable = (key: PaneKey): string | undefined =>
  !key.ctrl && !key.meta && key.sequence && !/[\x00-\x1f\x7f-\x9f]/.test(key.sequence) ? key.sequence : undefined;

const typeText: Binding = (ui, key) => {
  const text = printable(key);
  if (!ui.prompt || !text) return { ui };
  return { ui: retyped(ui, { ...ui, prompt: { ...ui.prompt, text: (ui.prompt.text + text).slice(0, promptMax(ui.prompt.purpose)) } }) };
};

const backspace: Binding = (ui) =>
  ui.prompt?.text ? { ui: retyped(ui, { ...ui, prompt: { ...ui.prompt, text: [...ui.prompt.text].slice(0, -1).join("") } }) } : { ui };

/** Checked before the mode's own table. */
const ANY_MODE: Record<string, Binding> = {
  "ctrl-c": quit,
};

const NUMBER_KEYS = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), numberKey(n)]));

export const KEYMAPS: Record<PaneMode, Record<string, Binding>> = {
  browse: {
    ...motionKeys(BROWSE_MOTION),
    j: move(1),
    down: move(1),
    k: move(-1),
    up: move(-1),
    tab: switchSection(1),
    "shift-tab": switchSection(-1),
    return: answerInWords,
    enter: answerInWords,
    i: toggleExpanded,
    escape: back,
    q: quit,
    left: flip(-1),
    h: flip(-1),
    right: flip(1),
    l: flip(1),
    y: answerCard({ verdict: "allow" }),
    n: answerCard({ verdict: "deny" }),
    u: undo,
    A: askApprove,
    X: askReject,
    x: askDismiss,
    P: takeOffer,
    M: askMove,
    space: toggleMark,
    "/": openFilter,
    p: openPlanOf,
    b: openBoards,
    w: openWatch,
    d: openDocs,
    s: openSettings,
    c: openAppChart,
    v: openRepos,
    m: nextMachine,
    // A launched process, on its Fleet card or row: its log, and (capital, like A and X) stop it. T on the keeper line stops the keeper.
    o: openLaunchLog,
    T: askStop,
    // On a landing card Y and N save a rule, where one can be saved; y and n answer once.
    N: heldOrSave(rejectHeld(true), "deny", askCompose),
    Y: heldOrSave(approveHeld(true), "allow", (ui) => ({ ui })),
    H: openHome,
    R: openRuleForm,
    a: acceptRuleNow,
    // Ask or deny, on a proposed rule under Waiting or a rule in force in Rules (rules.ts VERDICT_KEY).
    [VERDICT_KEY]: switchVerdictNow,
    ...NUMBER_KEYS,
  },
  prompt: {
    return: submitPrompt,
    enter: submitPrompt,
    escape: cancel,
    backspace,
  },
  confirm: {
    y: confirmAs("allow"),
    n: confirmAs("deny"),
    escape: cancel,
  },
  approve: {
    y: confirmApprove,
  },
  reject: {
    y: confirmReject,
  },
  batch: {
    y: confirmBatch,
  },
  compose: {
    y: confirmCompose("agent"),
    h: confirmCompose("human"),
  },
  board: {
    y: confirmBoardChange,
    e: createOnEpic,
  },
  ruleForm: {
    l: ruleFormPattern,
    d: ruleFormVerdict("deny"),
    a: ruleFormVerdict("ask"),
    h: ruleFormScope(false),
    e: ruleFormScope(true),
    y: ruleFormSave,
    escape: cancelRuleForm,
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), ruleFormPick(n)])),
  },
  policy: {
    y: confirmPolicy,
    ...Object.fromEntries([1, 2, 3, 4].map((n) => [String(n), pickPolicy(n)])),
  },
  move: {
    y: confirmMove,
    n: noteFirst,
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), pickMove(n)])),
  },
  seed: {
    y: confirmSeed,
  },
  stop: {
    y: confirmStop,
  },
};

/** For the keys a mode's table does not name. A mode without one ignores them. */
const FALLBACK: Partial<Record<PaneMode, Binding>> = {
  prompt: typeText,
  approve: cancelApprove,
  reject: cancelReject,
  move: cancelMove,
  batch: cancelBatch,
  compose: cancelCompose,
  policy: cancelPolicy,
  board: cancelBoardChange,
  ruleForm: cancelRuleForm,
  seed: cancelSeed,
  stop: cancelStop,
};

/** "A" for a shifted letter key: looked up before the lowercase name, so `A` and `a` can differ. */
const shiftedLetter = (key: PaneKey): string | undefined =>
  !key.ctrl && !key.meta && key.sequence && /^[A-Z]$/.test(key.sequence) ? key.sequence : undefined;

/**
 * The next ui for one key. An unbound key changes nothing. `now` (ms) times
 * `gg`: in browse mode, where the view does not bind `g` itself, a first `g`
 * waits GG_MS for a second, which does what Home does there (to the top); a
 * lone `g` does nothing else, and any other key drops the wait. Where a view
 * binds `g` (an open document, the settings), one press is its own, and the
 * second is the same again.
 */
export function reduceKey(ui: PaneUi, key: PaneKey, now: number = Date.now()): KeyResult {
  const out = keyResult(ui, key, now);
  // Whatever the key did, a machine position set on a plan that is no longer the one shown goes.
  // And a plan waiting on the owner shows by itself once "Waiting on you" has the focus and nothing else is there.
  const synced = withWaitingPlan(syncBehave(out.ui));
  return synced === out.ui ? out : { ...out, ui: synced };
}

function keyResult(ui: PaneUi, key: PaneKey, now: number): KeyResult {
  const name = keyName(key);
  const upper = shiftedLetter(key);
  // A start announced takes every key but Ctrl-C.
  if (startedShown(ui)) return ANY_MODE[name] ? ANY_MODE[name](ui, key) : startedKey(ui, name);
  // The repos sit over everything; a choice open there takes every key but Ctrl-C, typed text included.
  if (ui.mode === "browse" && ui.repos) {
    if (ui.repos.said) ui = { ...ui, repos: { ...ui.repos, said: undefined } };
    if (ui.repos?.step) return ANY_MODE[name] ? ANY_MODE[name](ui, key) : reposStep(ui, key);
  }
  // The repos, the board list, home, the documents, the settings, or a session or a log open over the Fleet, has its own table and no fallback.
  const over =
    ui.mode === "browse"
      ? ui.repos
        ? REPOS_KEYS
        : ui.boards
        ? BOARD_LIST_KEYS
        : ui.home
          ? HOME_KEYS
          : ui.appChart
            ? ui.appChart.open
              ? APP_TICKET_KEYS
              : APP_CHART_KEYS
            : ui.docs
              ? ui.docs.open
                ? DOC_KEYS
                : DOC_LIST_KEYS
              : ui.settings
                ? SETTINGS_KEYS
                : ui.watch
                  ? WATCH_KEYS
                  : ui.launchLog
                    ? LAUNCH_LOG_KEYS
                    : undefined
      : undefined;
  const table = over ?? KEYMAPS[ui.mode];
  const fallback = over ? undefined : FALLBACK[ui.mode];
  if (ui.gAt !== undefined) {
    const { gAt, ...rest } = ui;
    ui = rest;
    if (name === "g" && !upper && ui.mode === "browse" && !table.g && now >= gAt && now - gAt <= GG_MS) return table.home ? table.home(ui, key) : { ui };
  }
  if (name === "g" && !upper && ui.mode === "browse" && !table.g) return { ui: { ...ui, gAt: now } };
  const binding = ANY_MODE[name] ?? (upper ? table[upper] : undefined) ?? table[name] ?? fallback;
  return binding ? binding(ui, key) : { ui };
}
