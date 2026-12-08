import type { ReactNode } from "react";
import CopyButton from "@/components/CopyButton";
import SpiralHero from "@/components/hero/SpiralHero";
import TerminalHero, { type HeroStep } from "@/components/hero/TerminalHero";
import GateDiagram from "@/components/gate/GateDiagram";
import SiteFooter from "@/components/SiteFooter";
import SiteNav from "@/components/SiteNav";
import { GLOBAL_INSTALL_CMD, PANE_CMD, REPO_URL, SETUP_CMD, TALK_URL } from "@/lib/site";

const ext = { target: "_blank", rel: "noopener noreferrer" } as const;

/* The four steps under the window. TerminalHero marks the one its recording
   is in, and choosing one moves the recording there, so the order here is the
   order of `phases` in scripts/hero-frames.mts. */
const STEPS: HeroStep[] = [
  { title: "Set the rules once", body: <>Suggested from the stack the repo already uses.</> },
  { title: "See the planned behaviour", body: <>A state machine shows the feature&apos;s behaviour. Work starts with no approval step.</> },
  { title: "A rule trips", body: <>That one ticket waits for the owner. The rest keep going.</> },
  { title: "Answer once", body: <>The answer is saved as a rule, and the ticket lands.</> },
];

type Point = { title: string; body: ReactNode };

/* The failures that come when agents write faster than anyone reads. The first,
   second and fifth are lessons from Lauren Tan's talk (TALK_URL); the third is
   from her pstack plugin (docs/PSTACK.md); the fourth is our own. Paraphrased,
   not quoted. */
const BREAKS: Point[] = [
  { title: "A workaround becomes the pattern", body: <>The next agent copies it.</> },
  { title: "Written rules get skipped", body: <>Nothing fails when an agent ignores one.</> },
  { title: "The author grades its own work", body: <>An agent passes its own review, and an advisory review blocks nothing.</> },
  { title: "Agents lie", body: <>It says it finished. The SDK you asked for was never used.</> },
  { title: "More agents multiply it", body: <>Ten copies of a faulty loop make ten times the repairs.</> },
];

const points = (list: Point[]) =>
  list.map((m, i) => (
    <li key={m.title}>
      <h3>
        <span aria-hidden="true">{i + 1}</span>
        {m.title}
      </h3>
      <p>{m.body}</p>
    </li>
  ));

export default function Page() {
  return (
    <div className="landing">
      <SiteNav />

      <main className="tty">
        <section className="hero">
          <div className="container hero-grid">
            <div className="hero-copy">
              <h1>Trust the code agents write.</h1>
              <p className="sub">
                Agents write code faster than you can read it. Tandem checks every commit by script before it lands, and
                keeps the result as proof.
              </p>
              <div className="actions">
                <div className="cmd">
                  <code>
                    <span className="prompt" aria-hidden="true">
                      $
                    </span>
                    {SETUP_CMD}
                  </code>
                  <CopyButton text={SETUP_CMD} />
                </div>
                <a className="btn-link" href="/docs">
                  Read the docs <span aria-hidden="true">→</span>
                </a>
              </div>
            </div>
          </div>
          <SpiralHero className="hero-mark" anchor={0.74} />
        </section>

        <section className="section" aria-labelledby="breaks">
          <div className="container">
            <h2 className="rule" id="breaks">
              Stop shipping slop
            </h2>
            <ol className="method breaks">{points(BREAKS)}</ol>
          </div>
        </section>

        <section className="section stage" aria-labelledby="tdm">
          <div className="container">
            <h2 className="rule" id="tdm">
              The pane
            </h2>
            <TerminalHero steps={STEPS} />
          </div>
        </section>

        <section className="section" aria-labelledby="gate">
          <div className="container">
            <h2 className="rule" id="gate">
              Two checks before a commit lands
            </h2>
            <p className="lede">
              Every commit an agent finishes goes through two deterministic checks before it lands. No model decides.
            </p>
            <GateDiagram />
            <p className="after">
              The last line is the proof, written by Tandem and not by the agent.{" "}
              <a className="tlink" href={`${REPO_URL}/blob/main/docs/DECISIONS.md`} {...ext}>
                The gate <span aria-hidden="true">→</span>
              </a>
            </p>
          </div>
        </section>

        <section className="section" aria-labelledby="stack">
          <div className="container">
            <h2 className="rule" id="stack">
              The stack
            </h2>
            <dl className="legend">
              <dt>Board</dt>
              <dd>Epics, tickets and claims in one SQLite file.</dd>
              <dt>Worktrees</dt>
              <dd>One per claimed ticket, and one commit when it lands.</dd>
              <dt>Checks</dt>
              <dd>The ticket&apos;s own command, run on the commit.</dd>
              <dt>Rules</dt>
              <dd>
                <span className="st st-failed">deny</span> <span className="st st-proposed">ask</span>{" "}
                <span className="st st-done">allow</span>
              </dd>
              <dt>Pane</dt>
              <dd>
                <code>tdm</code>: the board in your terminal.
              </dd>
              <dt>MCP</dt>
              <dd>20 tools for any MCP client: Claude Code, Codex, Cursor.</dd>
            </dl>
          </div>
        </section>

        <section className="section install" id="install" aria-labelledby="install-h">
          <div className="container">
            <h2 className="rule" id="install-h">
              Install
            </h2>
            <div className="cmd">
              <code>
                <span className="prompt" aria-hidden="true">
                  $
                </span>
                {SETUP_CMD}
              </code>
              <CopyButton text={SETUP_CMD} />
            </div>
            <p className="note">
              Adds the MCP server to Claude Code, adds a Tandem section to <code>~/.claude/CLAUDE.md</code>, downloads
              the binary into <code>~/.tandem</code>, starts it on <code>127.0.0.1:7891</code> and opens the board;
              restart Claude Code to pick it up. <code>--no-claude-md</code> skips the CLAUDE.md section. Other MCP
              clients run <code>npx -y tdmcli</code> directly.
            </p>
            <div className="cmd">
              <code>
                <span className="prompt" aria-hidden="true">
                  $
                </span>
                {PANE_CMD}
              </code>
              <CopyButton text={PANE_CMD} label="Copy the pane command" />
            </div>
            <p className="note">
              Opens the board in the terminal you are in. After <code>{GLOBAL_INSTALL_CMD}</code> the same thing is{" "}
              <code>tdm</code>.
            </p>
            <p className="stack">
              It all runs on your machine: one Go binary and one SQLite file in <code>~/.tandem</code>. No accounts.
              It contacts GitHub to download the server on first run, the npm registry once a day to check for a newer
              tdmcli, and the GitHub API to show the state of GitHub links on tickets.
            </p>
            <p className="credit">
              Several of the ideas on this page come from Lauren Tan&apos;s talk{" "}
              <a className="tlink" href={TALK_URL} {...ext}>
                All Code Is Slop (Except Mine)
              </a>
              .
            </p>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
