package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
)

// TDM-95: 'plan' is the owner-facing name for the epic gate. PATCHing it stores
// 'epic' and answers 'epic'.
func TestTDM95PatchPlanStoresEpic(t *testing.T) {
	owner := uuid.New()
	fake := &policySetterFakeStore{owner: owner}
	h := NewHandler(fake, nil)
	r := canvasRequest(t, "PATCH", "/api/canvases/ABCD1234/approval-policy",
		map[string]any{"approvalPolicy": "plan"}, uuid.New(), "")
	r = r.WithContext(context.WithValue(r.Context(), userIDKey, owner))
	w := httptest.NewRecorder()
	h.SetCanvasApprovalPolicy(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", w.Code, w.Body.String())
	}
	if fake.set != "epic" {
		t.Fatalf("stored policy = %q, want epic", fake.set)
	}
	var out struct {
		ApprovalPolicy string `json:"approvalPolicy"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.ApprovalPolicy != "epic" {
		t.Fatalf("response approvalPolicy = %q (err %v), want epic", out.ApprovalPolicy, err)
	}
}
