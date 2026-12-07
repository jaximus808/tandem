"use client";

/* GateDiagram — what happens to a commit between an agent and the repo.

   Four boxes in a row: the agent in its worktree, the owner's rules, the
   ticket's check, and the branch the commit lands on. One ticket is sent
   through three times: refused by a deny rule, refused by its check, then
   landed. Each attempt lights the boxes it reaches, and the line under the
   diagram prints what Tandem said, ending on the landing line, which is the
   proof. The wording of the refusals and the landing line is the gateway's own
   (docs/VCS.md, docs/DECISIONS.md); the ticket, hash and counts are made up.

   A timer steps through FRAMES only while the diagram is on screen and the tab
   is visible. Reduced motion shows the last frame and does not move. */

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./GateDiagram.module.css";

type NodeId = "agent" | "rules" | "check" | "lands";
type Tone = "idle" | "on" | "pass" | "fail";
type LogTone = "plain" | "fail" | "pass";

interface Frame {
  /** How long this frame holds (ms). */
  ms: number;
  attempt: 1 | 2 | 3;
  nodes: Partial<Record<NodeId, Tone>>;
  /** How many of the three arrows the commit has crossed. */
  crossed: number;
  /** A refusal on its way back to the worktree, and which gate sent it. */
  back?: "rules" | "check";
  tone: LogTone;
  log: ReactNode;
}

const FRAMES: Frame[] = [
  { ms: 1100, attempt: 1, nodes: { agent: "on" }, crossed: 0, tone: "plain", log: <>worker-hooks completes TDM-13 from its worktree.</> },
  { ms: 1000, attempt: 1, nodes: { agent: "pass", rules: "on" }, crossed: 1, tone: "plain", log: <>The owner&apos;s rules are read over the commit by a script.</> },
  {
    ms: 2400,
    attempt: 1,
    nodes: { agent: "pass", rules: "fail" },
    crossed: 1,
    tone: "fail",
    log: (
      <>
        <b>deny</b> &quot;No second database. Everything goes in the SQLite store.&quot; The commit adds <code>pg</code>.
      </>
    ),
  },
  { ms: 1500, attempt: 1, nodes: { agent: "on", rules: "fail" }, crossed: 0, back: "rules", tone: "fail", log: <>Refused. Nothing landed. The agent is shown the rule&apos;s sentence and fixes the commit.</> },

  { ms: 1000, attempt: 2, nodes: { agent: "on" }, crossed: 0, tone: "plain", log: <>worker-hooks completes TDM-13 again.</> },
  { ms: 900, attempt: 2, nodes: { agent: "pass", rules: "pass", check: "on" }, crossed: 2, tone: "plain", log: <>No rule is broken. The ticket&apos;s check runs on the exact commit that would land.</> },
  {
    ms: 2400,
    attempt: 2,
    nodes: { agent: "pass", rules: "pass", check: "fail" },
    crossed: 2,
    tone: "fail",
    log: (
      <>
        <code>pnpm test webhooks</code> exited 1. The check failed on the tree that would land.
      </>
    ),
  },
  { ms: 1500, attempt: 2, nodes: { agent: "on", rules: "pass", check: "fail" }, crossed: 0, back: "check", tone: "fail", log: <>Refused. Nothing landed. The agent fixes it in its worktree.</> },

  { ms: 1000, attempt: 3, nodes: { agent: "on" }, crossed: 0, tone: "plain", log: <>worker-hooks completes TDM-13 a third time.</> },
  { ms: 900, attempt: 3, nodes: { agent: "pass", rules: "pass", check: "on" }, crossed: 2, tone: "plain", log: <>No rule is broken. The check runs.</> },
  {
    ms: 4200,
    attempt: 3,
    nodes: { agent: "pass", rules: "pass", check: "pass", lands: "pass" },
    crossed: 3,
    tone: "pass",
    log: <>Landed 7b21d4c on tandem/refunds (3 file(s), +84 -6; check `pnpm test webhooks` passed).</>,
  },
];
const LAST = FRAMES.length - 1;

const MARK: Record<Tone, string> = { idle: "○", on: "●", pass: "●", fail: "●" };

function Node({ tone, title, children }: { tone: Tone; title: string; children: ReactNode }) {
  return (
    <div className={styles.node} data-tone={tone}>
      <p className={styles.nodeTitle}>
        <span className={styles.nodeMark} aria-hidden="true">
          {MARK[tone]}
        </span>
        {title}
      </p>
      {children}
    </div>
  );
}

export default function GateDiagram() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [i, setI] = useState(LAST);
  const [moving, setMoving] = useState(false);

  // Start from the first frame once we know motion is welcome; until then (and for reduced motion) the landed frame shows.
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    setI(0);
    setMoving(true);
  }, []);

  useEffect(() => {
    if (!moving) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onScreen = false;
    let tabVisible = !document.hidden;
    const sync = () => {
      clearTimeout(timer);
      if (onScreen && tabVisible) timer = setTimeout(() => setI((n) => (n + 1) % FRAMES.length), FRAMES[i].ms);
    };
    const io = new IntersectionObserver(
      ([entry]) => {
        onScreen = entry.isIntersecting;
        sync();
      },
      { threshold: 0.25 },
    );
    if (rootRef.current) io.observe(rootRef.current);
    const onVis = () => {
      tabVisible = !document.hidden;
      sync();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(timer);
      io.disconnect();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [i, moving]);

  const f = FRAMES[i];
  const tone = (id: NodeId): Tone => f.nodes[id] ?? "idle";

  return (
    <div
      ref={rootRef}
      className={styles.root}
      role="img"
      aria-label="A diagram of a commit's path. An agent completes a ticket from its own git worktree. A script reads the owner's rules over the commit: a deny rule refuses it and sends it back to the agent, an ask rule parks it with a question. If no rule is broken, the ticket's check command runs on the exact commit that would land; if it fails, the commit is refused and goes back. If it passes, the commit lands as one commit on the epic's branch, and Tandem records the commit, its size, the command and its result."
    >
      <p className={styles.head} aria-hidden="true">
        <span className={styles.ticket}>TDM-13</span> Refund webhook marks the order
        <span className={styles.attempt}>attempt {f.attempt} of 3</span>
      </p>

      <div className={styles.flow} aria-hidden="true">
        <Node tone={tone("agent")} title="agent">
          <p className={styles.main}>worker-hooks</p>
          <p className={styles.sub}>in its own git worktree</p>
        </Node>
        <span className={styles.wire} data-on={f.crossed >= 1} />
        <Node tone={tone("rules")} title="rules">
          <p className={styles.main}>
            <span className={styles.deny}>deny</span> <span className={styles.ask}>ask</span> <span className={styles.allow}>allow</span>
          </p>
          <p className={styles.sub}>a script reads the commit</p>
        </Node>
        <span className={styles.wire} data-on={f.crossed >= 2} />
        <Node tone={tone("check")} title="the check">
          <p className={styles.main}>pnpm test webhooks</p>
          <p className={styles.sub}>the ticket&apos;s own command</p>
        </Node>
        <span className={styles.wire} data-on={f.crossed >= 3} />
        <Node tone={tone("lands")} title="lands">
          <p className={styles.main}>tandem/refunds</p>
          <p className={styles.sub}>one commit per ticket</p>
        </Node>

        {/* The way back: from a gate that refused, under the row, up into the agent. */}
        <span className={`${styles.back} ${styles.backCheck}`} data-on={f.back === "check"} />
        <span className={`${styles.back} ${styles.backRules}`} data-on={f.back === "rules"} />
        <span className={styles.backLabel} data-on={f.back !== undefined}>
          refused: back to the worktree
        </span>
      </div>

      <p className={styles.log} data-tone={f.tone} aria-hidden="true">
        <span className={styles.prompt}>›</span>
        <span>{f.log}</span>
      </p>
    </div>
  );
}
