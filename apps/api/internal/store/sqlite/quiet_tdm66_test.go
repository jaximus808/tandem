package sqlite

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/agentcanvas/api/internal/store"
)

// TDM-66: the server fails a task whose agent went quiet. The lease is the
// store default (15 minutes) and the grace is 15 minutes, so the rule fires 30
// minutes after the last report.

const tdm66Grace = 15 * time.Minute

// tdm66Claimed makes an approved task, claims it as `holder`, and moves its
// last report to `quiet` before `now`.
func tdm66Claimed(t *testing.T, s *Store, canvasID uuid.UUID, holder string, now time.Time, quiet time.Duration) *store.Action {
	t.Helper()
	ctx := context.Background()
	task := newTask(t, s, canvasID, "approved", `{"title":"`+holder+`'s task","body":"b"}`)
	if _, _, err := s.ClaimAction(ctx, canvasID, task.ID, holder); err != nil {
		t.Fatalf("claim as %s: %v", holder, err)
	}
	tdm66Backdate(t, s, task.ID, now.Add(-quiet))
	return task
}

func tdm66Backdate(t *testing.T, s *Store, id uuid.UUID, at time.Time) {
	t.Helper()
	if _, err := s.db.Exec(`UPDATE actions SET claimed_at = ? WHERE id = ?`, fmtTime(at), id.String()); err != nil {
		t.Fatalf("backdate claimed_at: %v", err)
	}
}

func tdm66Get(t *testing.T, s *Store, canvasID, id uuid.UUID) *store.Action {
	t.Helper()
	a, err := s.GetAction(context.Background(), canvasID, id)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	return a
}

func tdm66Audit(t *testing.T, a *store.Action) []store.ContentAudit {
	t.Helper()
	var p struct {
		Audit []store.ContentAudit `json:"audit"`
	}
	if err := json.Unmarshal(a.Payload, &p); err != nil {
		t.Fatalf("payload: %v", err)
	}
	return p.Audit
}

func TestTDM66QuietTaskIsFailed(t *testing.T) {
	s := openTest(t)
	ctx := context.Background()
	c := newCanvas(t, s)
	// The sweep runs a minute from now, so a report made in this test is a
	// minute old when it does.
	now := time.Now().UTC().Add(time.Minute)

	quiet := tdm66Claimed(t, s, c.ID, "worker-quiet", now, 31*time.Minute)
	// 20 minutes: past the lease (open to takeover), inside the grace.
	inGrace := tdm66Claimed(t, s, c.ID, "worker-slow", now, 20*time.Minute)
	// 31 minutes since the claim, then a report a minute before the sweep.
	reported := tdm66Claimed(t, s, c.ID, "worker-live", now, 31*time.Minute)
	if _, ok, err := s.TouchActionClaim(ctx, c.ID, reported.ID, "worker-live"); err != nil || !ok {
		t.Fatalf("report: ok=%v err=%v", ok, err)
	}
	// 20 minutes quiet, then another agent takes it over.
	takenOver := tdm66Claimed(t, s, c.ID, "worker-gone", now, 20*time.Minute)
	if _, out, err := s.ClaimAction(ctx, c.ID, takenOver.ID, "worker-next"); err != nil || out.ExpiredClaimBy != "worker-gone" {
		t.Fatalf("takeover: expired=%q err=%v", out.ExpiredClaimBy, err)
	}
	// A person's card: started on the board, 31 minutes ago.
	human := tdm66Claimed(t, s, c.ID, store.QuietHumanHolder, now, 31*time.Minute)
	versionBefore := tdm66CanvasVersion(t, s, c.ID)

	failed, err := s.FailQuietTasks(ctx, tdm66Grace, now)
	if err != nil {
		t.Fatalf("FailQuietTasks: %v", err)
	}
	if len(failed) != 1 || failed[0].Action.ID != quiet.ID || failed[0].CanvasID != c.ID || failed[0].Holder != "worker-quiet" {
		t.Fatalf("failed = %+v, want only worker-quiet's task", failed)
	}

	const wantLine = "no report from worker-quiet for 31 min: stopped by Tandem"
	got := tdm66Get(t, s, c.ID, quiet.ID)
	if got.State != "failed" {
		t.Fatalf("state = %q, want failed", got.State)
	}
	if got.Error == nil || *got.Error != wantLine {
		t.Fatalf("error = %v, want %q", got.Error, wantLine)
	}
	if failed[0].Action.State != "failed" || failed[0].Action.Error == nil || *failed[0].Action.Error != wantLine {
		t.Fatalf("returned action = %+v, want the stored failed row", failed[0].Action)
	}
	// The claim stays on the row, as on any other failure.
	if got.ClaimedBy == nil || *got.ClaimedBy != "worker-quiet" || got.ClaimedAt == nil {
		t.Fatalf("claim on the row = %v / %v, want worker-quiet kept", got.ClaimedBy, got.ClaimedAt)
	}
	// The trail: one state entry by Tandem carrying the same line and the claim.
	trail := tdm66Audit(t, got)
	if len(trail) != 1 {
		t.Fatalf("audit entries = %d, want 1: %+v", len(trail), trail)
	}
	e := trail[0]
	if e.Actor != store.QuietActor || e.FromState != "executing" || e.ToState != "failed" || len(e.Change) != 1 || e.Change[0] != store.StateChange {
		t.Fatalf("audit entry = %+v", e)
	}
	if e.Note != wantLine {
		t.Fatalf("audit note = %q, want %q", e.Note, wantLine)
	}
	lastReport := now.Add(-31 * time.Minute).Format(time.RFC3339)
	for _, want := range []string{"worker-quiet", "claim generation 1", "last report " + lastReport} {
		if !strings.Contains(e.Summary, want) {
			t.Fatalf("audit summary %q does not record %q", e.Summary, want)
		}
	}
	// The claim record itself is still on the payload.
	if rec := store.ReadClaimRecord(got.Payload); rec.Generation != 1 || rec.Holder != "worker-quiet" {
		t.Fatalf("claim record = %+v", rec)
	}
	if v := tdm66CanvasVersion(t, s, c.ID); v != versionBefore+1 {
		t.Fatalf("canvas version = %d, want %d (one bump)", v, versionBefore+1)
	}

	for name, id := range map[string]uuid.UUID{"20 minutes quiet": inGrace.ID, "reported a minute ago": reported.ID, "taken over": takenOver.ID, "held by a person": human.ID} {
		a := tdm66Get(t, s, c.ID, id)
		if a.State != "executing" || a.Error != nil || len(tdm66Audit(t, a)) != 0 {
			t.Fatalf("%s: state=%q error=%v audit=%d, want untouched", name, a.State, a.Error, len(tdm66Audit(t, a)))
		}
	}

	// Running the sweep again changes nothing more.
	again, err := s.FailQuietTasks(ctx, tdm66Grace, now)
	if err != nil || len(again) != 0 {
		t.Fatalf("second sweep = %+v err=%v, want nothing", again, err)
	}
	after := tdm66Get(t, s, c.ID, quiet.ID)
	if after.State != "failed" || *after.Error != wantLine || len(tdm66Audit(t, after)) != 1 || !after.UpdatedAt.Equal(got.UpdatedAt) {
		t.Fatalf("second sweep changed the failed task: %+v", after)
	}
	if v := tdm66CanvasVersion(t, s, c.ID); v != versionBefore+1 {
		t.Fatalf("second sweep bumped the canvas version to %d", v)
	}

	// failed -> ready is the existing requeue.
	requeued, _, err := s.RequeueAction(ctx, c.ID, quiet.ID)
	if err != nil || requeued.State != "approved" || requeued.Error != nil || requeued.ClaimedBy != nil {
		t.Fatalf("requeue: %+v err=%v", requeued, err)
	}
}

func TestTDM66GraceZeroFailsNothing(t *testing.T) {
	s := openTest(t)
	ctx := context.Background()
	c := newCanvas(t, s)
	now := time.Now().UTC()
	task := tdm66Claimed(t, s, c.ID, "worker-quiet", now, 31*time.Minute)

	failed, err := s.FailQuietTasks(ctx, 0, now)
	if err != nil || len(failed) != 0 {
		t.Fatalf("grace 0: failed=%+v err=%v, want nothing", failed, err)
	}
	if a := tdm66Get(t, s, c.ID, task.ID); a.State != "executing" || a.Error != nil {
		t.Fatalf("grace 0 moved the task: state=%q error=%v", a.State, a.Error)
	}
}

// With claim expiry off no lease ever runs out, so there is nothing to fail.
func TestTDM66NoLeaseFailsNothing(t *testing.T) {
	s := openTest(t, WithClaimTTL(0))
	ctx := context.Background()
	c := newCanvas(t, s)
	now := time.Now().UTC()
	task := tdm66Claimed(t, s, c.ID, "worker-quiet", now, 31*time.Minute)

	failed, err := s.FailQuietTasks(ctx, tdm66Grace, now)
	if err != nil || len(failed) != 0 {
		t.Fatalf("no lease: failed=%+v err=%v, want nothing", failed, err)
	}
	if a := tdm66Get(t, s, c.ID, task.ID); a.State != "executing" {
		t.Fatalf("no lease moved the task to %q", a.State)
	}
}

// One sweep covers every canvas, and bumps each canvas it touched once.
func TestTDM66SweepCoversEveryCanvas(t *testing.T) {
	s := openTest(t)
	ctx := context.Background()
	now := time.Now().UTC()
	c1, c2 := newCanvas(t, s), newCanvas(t, s)
	a1 := tdm66Claimed(t, s, c1.ID, "w1", now, 31*time.Minute)
	a2 := tdm66Claimed(t, s, c1.ID, "w2", now, 45*time.Minute)
	b1 := tdm66Claimed(t, s, c2.ID, "w3", now, 31*time.Minute)
	v1, v2 := tdm66CanvasVersion(t, s, c1.ID), tdm66CanvasVersion(t, s, c2.ID)

	failed, err := s.FailQuietTasks(ctx, tdm66Grace, now)
	if err != nil || len(failed) != 3 {
		t.Fatalf("failed=%d err=%v, want 3", len(failed), err)
	}
	for id, canvasID := range map[uuid.UUID]uuid.UUID{a1.ID: c1.ID, a2.ID: c1.ID, b1.ID: c2.ID} {
		if a := tdm66Get(t, s, canvasID, id); a.State != "failed" {
			t.Fatalf("task %s state = %q, want failed", id, a.State)
		}
	}
	if got := tdm66Get(t, s, c1.ID, a2.ID); *got.Error != "no report from w2 for 45 min: stopped by Tandem" {
		t.Fatalf("error = %q", *got.Error)
	}
	if got := tdm66CanvasVersion(t, s, c1.ID); got != v1+1 {
		t.Fatalf("canvas 1 version = %d, want %d", got, v1+1)
	}
	if got := tdm66CanvasVersion(t, s, c2.ID); got != v2+1 {
		t.Fatalf("canvas 2 version = %d, want %d", got, v2+1)
	}
}

func tdm66CanvasVersion(t *testing.T, s *Store, canvasID uuid.UUID) int {
	t.Helper()
	var v int
	if err := s.db.QueryRow(`SELECT version FROM canvases WHERE id = ?`, canvasID.String()).Scan(&v); err != nil {
		t.Fatalf("canvas version: %v", err)
	}
	return v
}
