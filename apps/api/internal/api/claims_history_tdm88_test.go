package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/agentcanvas/api/internal/store"
	"github.com/agentcanvas/api/internal/store/sqlite"
	"github.com/agentcanvas/api/internal/ws"
)

// TDM-88 — every claim leaves an entry in payload.claims, so a holder that came
// before the current one is still on record for `tdmcli trace`. Runs on the real
// SQLite store: the history is written by the claim's own UPDATE, not by a fake.
func TestClaimsHistoryKeepsEveryClaim(t *testing.T) {
	ctx := context.Background()
	s, err := sqlite.Open(":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(s.Close)
	c, err := s.CreateCanvas(ctx, "tdm-88", nil, "", "")
	if err != nil {
		t.Fatalf("CreateCanvas: %v", err)
	}
	first, err := s.ReserveTaskTickets(ctx, c.ID, 1)
	if err != nil {
		t.Fatalf("ReserveTaskTickets: %v", err)
	}
	task := &store.Action{Type: "task", State: "approved", ProposedBy: "tester", Ticket: &first,
		Payload: json.RawMessage(`{"title":"record every claim","assignee":"agent"}`)}
	if _, err := s.CreateAction(ctx, c.ID, task); err != nil {
		t.Fatalf("CreateAction: %v", err)
	}
	// A real store has real state to broadcast, so the handler needs a running hub.
	hub := ws.NewHub()
	go hub.Run()
	h := NewHandler(s, hub)

	// First claim, then the worker fails it.
	if gen := claimVia(t, h, c.ID, task.ID, "worker-a"); gen != 1 {
		t.Fatalf("first claim generation = %d, want 1", gen)
	}
	w := patchTask(t, h, c.ID, task.ID, map[string]any{
		"state": "failed", "agentName": "worker-a", "error": "check failed",
		// A forged history on a write must not land: claims are server-owned.
		"payload": map[string]any{"title": "record every claim", "assignee": "agent", "claims": []any{}},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("fail: status %d, body %s", w.Code, w.Body)
	}

	// A human requeues it; a second worker claims it.
	r := canvasRequest(t, "POST", "/api/canvas/actions/"+task.ID.String()+"/requeue", map[string]any{}, c.ID, task.ID.String())
	rw := httptest.NewRecorder()
	h.RequeueAction(rw, r)
	if rw.Code != http.StatusOK {
		t.Fatalf("requeue: status %d, body %s", rw.Code, rw.Body)
	}
	if gen := claimVia(t, h, c.ID, task.ID, "worker-b"); gen != 2 {
		t.Fatalf("second claim generation = %d, want 2", gen)
	}

	got, err := s.GetAction(ctx, c.ID, task.ID)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	claims := store.ReadClaims(got.Payload)
	if len(claims) != 2 {
		t.Fatalf("payload.claims has %d entries, want 2: %s", len(claims), got.Payload)
	}
	for i, want := range []struct {
		agent string
		gen   int
	}{{"worker-a", 1}, {"worker-b", 2}} {
		if claims[i].Agent != want.agent || claims[i].Generation != want.gen || claims[i].At == "" {
			t.Errorf("claims[%d] = %+v, want agent %q generation %d with a time", i, claims[i], want.agent, want.gen)
		}
	}
}
