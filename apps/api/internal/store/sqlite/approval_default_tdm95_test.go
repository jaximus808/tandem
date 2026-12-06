package sqlite

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/agentcanvas/api/internal/store"
)

// TDM-95: a new board is born on 'auto'; plan mode ('epic') is the owner's
// opt-in. Existing boards keep their stored policy.

func TestTDM95NewCanvasIsAuto(t *testing.T) {
	s := openTest(t)
	c := newCanvas(t, s)
	if c.ApprovalPolicy != "auto" {
		t.Fatalf("new canvas policy = %q, want auto", c.ApprovalPolicy)
	}
	ctx := context.Background()
	u, err := s.UpsertUserByGoogleSub(ctx, &store.User{GoogleSub: "tdm95", Email: "tdm95@x"})
	if err != nil {
		t.Fatal(err)
	}
	// Copy a board the owner had put in plan mode: the copy is a new board.
	if _, err := s.SetCanvasApprovalPolicy(ctx, c.ID, "epic"); err != nil {
		t.Fatal(err)
	}
	cp, err := s.CopyCanvas(ctx, c.ID, u.ID, "copy")
	if err != nil {
		t.Fatal(err)
	}
	if cp.ApprovalPolicy != "auto" {
		t.Fatalf("copied canvas policy = %q, want auto", cp.ApprovalPolicy)
	}
}

// TestTDM95OldDefaultDatabase opens a :memory: database written by the previous
// binary (canvases.approval_policy DEFAULT 'epic', one board already stored on
// 'epic'), lets migrate run over it, and checks the stored board is untouched
// while a board created afterwards still comes out 'auto'.
func TestTDM95OldDefaultDatabase(t *testing.T) {
	oldSchema := strings.Replace(schemaSQL, "approval_policy            TEXT NOT NULL DEFAULT 'auto'",
		"approval_policy            TEXT NOT NULL DEFAULT 'epic'", 1)
	if oldSchema == schemaSQL {
		t.Fatal("test setup: could not derive the previous schema from schema.sql")
	}
	db, err := sql.Open("sqlite", dsn(":memory:"))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)
	t.Cleanup(func() { _ = db.Close() })

	existing := uuid.New().String()
	for _, stmt := range []string{
		oldSchema,
		`CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL)`,
		`INSERT INTO schema_version (version, applied_at) VALUES (1, '2026-10-01T00:00:00Z'), (2, '2026-11-01T00:00:00Z')`,
		// Stored through the old column DEFAULT, exactly as the old CreateCanvas did.
		`INSERT INTO canvases (id, code, name, created_at, updated_at)
		 VALUES ('` + existing + `', 'OLDEPIC1', 'old', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("seed previous schema: %v", err)
		}
	}
	ctx := context.Background()
	if err := migrate(ctx, db); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	s := &Store{db: db}

	old, err := s.GetCanvasByCode(ctx, "OLDEPIC1")
	if err != nil {
		t.Fatal(err)
	}
	if old.ApprovalPolicy != "epic" {
		t.Fatalf("existing canvas policy after migrate = %q, want epic (unchanged)", old.ApprovalPolicy)
	}
	c, err := s.CreateCanvas(ctx, "new", nil, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if c.ApprovalPolicy != "auto" {
		t.Fatalf("canvas created on an old-default database = %q, want auto", c.ApprovalPolicy)
	}
}
