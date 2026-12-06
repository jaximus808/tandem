package store

import (
	"fmt"
	"time"

	"github.com/google/uuid"
)

// Quiet tickets (TDM-66). A task whose agent stopped reporting used to stay
// 'executing' for ever: the claim lease (DefaultClaimTTL) only makes it open to
// takeover, and nothing moved it. The server now fails it by a fixed rule, with
// no model involved:
//
//	executing, last report older than the lease          quiet (open to takeover)
//	quiet for the grace on top of the lease              failed
//
// With the defaults (15 minute lease, 15 minute grace) a task is failed 30
// minutes after its last report. A report or a takeover before then restamps
// claimed_at, which is the only clock the rule reads, so the task is left alone.

// DefaultStaleGrace is how long past its lease a quiet task is left before the
// server fails it. Override with TANDEM_STALE_GRACE; 0 turns the rule off.
const DefaultStaleGrace = 15 * time.Minute

// QuietActor is the audit actor on an entry the server wrote by this rule.
const QuietActor = "tandem"

// QuietHumanHolder is what claimed_by says when a person started the task on
// the board (api.humanClaimant). The rule never fails those: it is about agents
// that stopped reporting, and a person sends no reports.
const QuietHumanHolder = "human"

// QuietFailure is one task the rule failed: the row as stored after the write,
// the canvas it is on, who held it and how long it had gone without a report.
type QuietFailure struct {
	CanvasID uuid.UUID
	Action   *Action
	Holder   string
	QuietFor time.Duration
}

// QuietError is the error text a task failed by the rule carries, and the line
// its audit trail gets: "no report from <holder> for <n> min: stopped by Tandem".
// Minutes are whole and rounded down.
func QuietError(holder string, quietFor time.Duration) string {
	if holder == "" {
		holder = "agent"
	}
	return fmt.Sprintf("no report from %s for %d min: stopped by Tandem", holder, int(quietFor/time.Minute))
}
