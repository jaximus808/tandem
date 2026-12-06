package api

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/agentcanvas/api/internal/store"
	"github.com/agentcanvas/api/internal/store/sqlite"
	"github.com/agentcanvas/api/internal/webhooks"
	"github.com/agentcanvas/api/internal/ws"
)

// TDM-66: a task the quiet-ticket worker failed leaves by the same doors as a
// failure an agent reported: a state broadcast, a "completed" line on the fleet
// feed and one task.completed webhook event with task.state "failed".

func tdm66QuietBoard(t *testing.T) (*sqlite.Store, *store.Canvas, *store.Action) {
	t.Helper()
	ctx := context.Background()
	s, err := sqlite.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(s.Close)
	c, err := s.CreateCanvas(ctx, "quiet", nil, "", "")
	if err != nil {
		t.Fatalf("CreateCanvas: %v", err)
	}
	ticket, err := s.ReserveTaskTickets(ctx, c.ID, 1)
	if err != nil {
		t.Fatalf("ReserveTaskTickets: %v", err)
	}
	task := &store.Action{Type: "task", State: "approved", Payload: json.RawMessage(`{"title":"quiet one"}`), ProposedBy: "tester", Ticket: &ticket}
	if _, err := s.CreateAction(ctx, c.ID, task); err != nil {
		t.Fatalf("CreateAction: %v", err)
	}
	if _, _, err := s.ClaimAction(ctx, c.ID, task.ID, "worker-quiet"); err != nil {
		t.Fatalf("ClaimAction: %v", err)
	}
	return s, c, task
}

func TestTDM66SweepAnnouncesTheFailure(t *testing.T) {
	s, c, task := tdm66QuietBoard(t)
	ctx := context.Background()
	hub := ws.NewHub() // deliberately not Run(): see DrainBroadcasts
	rec := &recordingEmitter{}
	sweeper := NewQuietSweeper(s, hub, rec, 15*time.Minute)
	claimedAt := time.Now()

	// 20 minutes after the claim: past the lease, inside the grace. Nothing.
	if failed := sweeper.Sweep(ctx, claimedAt.Add(20*time.Minute)); len(failed) != 0 {
		t.Fatalf("20 minutes quiet: failed %d, want 0", len(failed))
	}
	if got := hub.DrainBroadcasts(); len(got) != 0 || len(rec.recorded()) != 0 {
		t.Fatalf("20 minutes quiet: %d broadcasts, %d events, want none", len(got), len(rec.recorded()))
	}

	// 31 minutes after the claim: failed.
	failed := sweeper.Sweep(ctx, claimedAt.Add(31*time.Minute))
	if len(failed) != 1 || failed[0].Action.ID != task.ID {
		t.Fatalf("31 minutes quiet: failed %+v, want the task", failed)
	}
	const wantLine = "no report from worker-quiet for 31 min: stopped by Tandem"

	var sawState, sawActivity bool
	for _, raw := range hub.DrainBroadcasts() {
		// "state" means two things on the wire: the whole board on a state push,
		// the task's state on an activity line. Read the type first.
		var kind struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &kind); err != nil {
			t.Fatalf("broadcast is not JSON: %v", err)
		}
		switch kind.Type {
		case "state":
			sawState = true
		case "activity":
			sawActivity = true
			var msg activityEvent
			if err := json.Unmarshal(raw, &msg); err != nil {
				t.Fatalf("activity is not JSON: %v", err)
			}
			if msg.Action != activityCompleted || msg.Actor != store.QuietActor || msg.State != "failed" || msg.Error != wantLine {
				t.Fatalf("activity = %s", raw)
			}
		}
	}
	if !sawState || !sawActivity {
		t.Fatalf("broadcasts: state=%v activity=%v, want both", sawState, sawActivity)
	}

	events := rec.recorded()
	if len(events) != 1 || events[0].eventType != webhooks.EventTaskCompleted || events[0].canvasID != c.ID {
		t.Fatalf("events = %+v, want one task.completed", events)
	}
	evTask, _ := events[0].body["task"].(map[string]any)
	if evTask["state"] != "failed" || evTask["error"] != wantLine || evTask["claimedBy"] != "worker-quiet" {
		t.Fatalf("event task = %+v", evTask)
	}

	// A second sweep finds nothing and announces nothing.
	if again := sweeper.Sweep(ctx, claimedAt.Add(32*time.Minute)); len(again) != 0 {
		t.Fatalf("second sweep failed %d more", len(again))
	}
	if got := hub.DrainBroadcasts(); len(got) != 0 || len(rec.recorded()) != 1 {
		t.Fatalf("second sweep: %d broadcasts, %d events", len(got), len(rec.recorded()))
	}
}

// With the grace at 0 the worker is off: Run returns at once and a sweep fails
// nothing. No hub and no emitter is a valid wiring (webhooks off).
func TestTDM66SweeperOffAtGraceZero(t *testing.T) {
	s, c, task := tdm66QuietBoard(t)
	ctx := context.Background()
	sweeper := NewQuietSweeper(s, nil, nil, 0)

	done := make(chan struct{})
	go func() { sweeper.Run(ctx); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return with the grace at 0")
	}
	if failed := sweeper.Sweep(ctx, time.Now().Add(24*time.Hour)); len(failed) != 0 {
		t.Fatalf("grace 0: failed %d, want 0", len(failed))
	}
	if a, err := s.GetAction(ctx, c.ID, task.ID); err != nil || a.State != "executing" {
		t.Fatalf("grace 0: state=%v err=%v, want executing", a, err)
	}

	// The same wiring with a grace fails the task and does not need a hub.
	if failed := NewQuietSweeper(s, nil, nil, 15*time.Minute).Sweep(ctx, time.Now().Add(31*time.Minute)); len(failed) != 1 {
		t.Fatalf("no hub: failed %d, want 1", len(failed))
	}
}
