package core

import (
	"testing"
	"time"
)

func TestReplayCacheRejectsDuplicates(t *testing.T) {
	cache := newReplayCache(4)
	now := time.Unix(1700000000, 0)
	if !cache.Accept("a", now, 10*time.Minute) {
		t.Fatal("first request must be accepted")
	}
	if cache.Accept("a", now.Add(time.Minute), 10*time.Minute) {
		t.Fatal("a duplicate must be rejected")
	}
	if !cache.Accept("b", now.Add(time.Minute), 10*time.Minute) {
		t.Fatal("a different id must be accepted")
	}
	if got := cache.Size(); got != 2 {
		t.Fatalf("size = %d, want 2", got)
	}
}

func TestReplayCacheExpiresAndEvicts(t *testing.T) {
	cache := newReplayCache(2)
	now := time.Unix(1700000000, 0)
	cache.Accept("a", now, time.Minute)
	cache.Accept("b", now, time.Minute)
	if !cache.Accept("c", now, time.Minute) {
		t.Fatal("a new id must be accepted even at the bound")
	}
	if got := cache.Size(); got != 2 {
		t.Fatalf("size = %d, want 2", got)
	}
	// After the window, the same id is accepted again.
	later := now.Add(2 * time.Minute)
	if !cache.Accept("a", later, time.Minute) {
		t.Fatal("an expired id must be accepted again")
	}
}
