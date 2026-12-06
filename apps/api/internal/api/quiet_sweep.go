package api

import (
	"context"
	"log"
	"time"

	"github.com/agentcanvas/api/internal/store"
	"github.com/agentcanvas/api/internal/webhooks"
	"github.com/agentcanvas/api/internal/ws"
	"github.com/google/uuid"
)

// The quiet-ticket worker (TDM-66).
//
// A task whose agent stopped used to stay 'executing' for ever: the claim lease
// only makes it open to takeover, and nothing moved it. Once a minute this
// worker fails every task that is 'executing' and whose lease ran out more than
// the grace ago. The rule is fixed and in the store (FailQuietTasks); no model
// is involved. With the defaults that is 30 minutes after the last report.
//
// It lives in this package because a task failed by the rule must look, to
// everyone downstream, like any other failure: the same state broadcast, the
// same "completed" line on the fleet feed and the same task.completed webhook
// with task.state "failed" and the reason in task.error (task_events.go). Those
// are this package's seams, so the worker reuses them instead of copying them.

// quietSweepInterval is how often the worker runs.
const quietSweepInterval = time.Minute

// QuietTaskStore is what the worker needs from the store: the board read the
// state broadcast makes, and the one write. *sqlite.Store satisfies it. The
// write is deliberately not on store.Store, for the reason AppendContentionEvent
// is not: only this worker calls it, and every test double would inherit it.
type QuietTaskStore interface {
	store.Store
	FailQuietTasks(ctx context.Context, grace time.Duration, now time.Time) ([]store.QuietFailure, error)
}

// QuietSweeper fails tasks whose agent went quiet. Build it with
// NewQuietSweeper and start Run in a goroutine, beside the webhooks worker.
type QuietSweeper struct {
	store QuietTaskStore
	hub   *ws.Hub
	grace time.Duration
	// h carries the hub and the webhook emitter to emitTaskEvent and the
	// broadcast helpers, so a failure by rule leaves by the same doors as one an
	// agent reported.
	h *Handler
}

// NewQuietSweeper wires the worker. `events` is the webhook emitter the router
// was given, or nil when webhooks are off; pass a nil interface, not a nil
// *webhooks.Emitter. grace <= 0 makes Run return at once.
func NewQuietSweeper(s QuietTaskStore, hub *ws.Hub, events TaskEventEmitter, grace time.Duration) *QuietSweeper {
	return &QuietSweeper{
		store: s,
		hub:   hub,
		grace: grace,
		h:     &Handler{store: s, hub: hub, events: events},
	}
}

// Run sweeps once a minute until ctx is cancelled. It returns at once when the
// grace is 0 (the worker is off).
func (q *QuietSweeper) Run(ctx context.Context) {
	if q.grace <= 0 {
		return
	}
	ticker := time.NewTicker(quietSweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			q.Sweep(ctx, time.Now())
		}
	}
}

// Sweep runs the rule once as of `now` and tells the board and the webhooks
// about every task it failed. It returns what it failed. A store error is
// logged and the next tick tries again: nothing was written, so nothing is
// announced.
func (q *QuietSweeper) Sweep(ctx context.Context, now time.Time) []store.QuietFailure {
	failed, err := q.store.FailQuietTasks(ctx, q.grace, now)
	if err != nil {
		log.Printf("quiet tickets: sweep failed: %v", err)
		return nil
	}
	told := map[uuid.UUID]bool{}
	for _, f := range failed {
		log.Printf("quiet tickets: failed %s: %s", quietTaskRef(f.Action), store.QuietError(f.Holder, f.QuietFor))
		if !told[f.CanvasID] && q.hub != nil {
			// One full-state push per canvas, however many of its tasks failed.
			broadcastState(ctx, q.store, q.hub, f.CanvasID)
			told[f.CanvasID] = true
		}
		// The fleet feed line. The actor is Tandem, not the holder: the holder is
		// the one that said nothing.
		broadcastActionActivityAs(q.hub, f.CanvasID, activityCompleted, f.Action, store.QuietActor)
		// Terminal is terminal: task.completed with task.state "failed".
		q.h.emitTaskEvent(f.CanvasID, webhooks.EventTaskCompleted, f.Action)
	}
	return failed
}

// quietTaskRef names a task in a log line: its ticket ref when it has one.
func quietTaskRef(a *store.Action) string {
	if a.Ticket != nil {
		return store.TicketID(*a.Ticket)
	}
	return a.ID.String()
}
