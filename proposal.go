package main

import (
	"database/sql"
	"errors"
	"time"
)

// A reader is bound to one plan when the listener starts. The browser
// cannot select a plan by ID. Resolve the receipt before looking for drafts.
func (r *request) proposalState(id string) M {
	if storageVersion(r.tx) == 2 && pinned(r.tx, id) {
		return M{"state": "unavailable"}
	}
	var base, saved string
	err := r.tx.QueryRow("SELECT a.rev,b.rev FROM revisions b JOIN revisions a ON a.seq=b.parent WHERE b.plan_id=?", id).Scan(&base, &saved)
	if err == nil {
		return M{"state": "published", "base": base, "revision": saved}
	}
	if !errors.Is(err, sql.ErrNoRows) {
		must(err)
	}
	var expires int64
	err = r.tx.QueryRow("SELECT rev,expires_at FROM plans JOIN revisions ON base=seq WHERE plans.plan_id=?", id).Scan(&base, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return M{"state": "unavailable"}
	}
	must(err)
	state := "pending"
	if clock().Unix() >= expires {
		state = "expired"
	} else if r.rev != base {
		state = "stale"
	}
	return M{"state": state, "base": base, "expires_at": time.Unix(expires, 0).UTC().Format(time.RFC3339)}
}

func (r *request) readProposal() M {
	state := r.proposalState(r.boundPlan)
	if state["state"] != "pending" {
		fail(6, "PROPOSAL_CHANGED", "Предложение больше не доступно для согласования.")
	}
	m, after := r.openPlan(r.boundPlan)
	if r.preview {
		r.draft = after
		return nil
	}
	before := r.snapshot()
	return M{"base": r.rev, "snapshot": r.address(), "changes": r.describe(rowsOf(m["changes"]), before, after, r.seq), "affected": m["affected"], "review_questions": m["review_questions"], "titles": comparisonTitles(before, after)}
}

// Titles alone suffice for both sides of the comparison, including links
// to unchanged material. No attachment or original document is streamed here.
func comparisonTitles(before, after snapshot) M {
	names := func(s snapshot) M {
		n := M{}
		for id, d := range s {
			n[id] = d.title()
		}
		return n
	}
	return M{"before": names(before), "after": names(after)}
}
