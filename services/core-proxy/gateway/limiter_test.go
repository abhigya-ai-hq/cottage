package gateway

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func newTestLimiter(t *testing.T, max int, idle time.Duration) (*limiter, *time.Time) {
	t.Helper()
	now := time.Unix(1_700_000_000, 0)
	limiter := newLimiter(1, 1)
	limiter.max = max
	limiter.idle = idle
	limiter.now = func() time.Time { return now }
	return limiter, &now
}

func (l *limiter) bucketFor(peer string) *limiterBucket {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buckets[peer]
}

func (l *limiter) setNextPrune(at time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.nextPrune = at
}

func TestLimiterKeepsExistingBucketsAtCapacity(t *testing.T) {
	limiter, clock := newTestLimiter(t, 2, time.Minute)
	if !limiter.allow("a") {
		t.Fatal("first request from a must be allowed")
	}
	before := limiter.bucketFor("a")
	if before == nil {
		t.Fatal("a has no bucket")
	}
	if !limiter.allow("b") {
		t.Fatal("first request from b must be allowed")
	}
	*clock = clock.Add(10 * time.Second)

	// The table is full and both peers are active: a new peer is denied and
	// the existing entries must not be cleared or replaced.
	if limiter.allow("c") {
		t.Fatal("new peer admitted while every bucket is active")
	}
	if got := limiter.bucketFor("a"); got != before {
		t.Fatal("existing peer bucket was reset at capacity")
	}
	if limiter.size() != 2 {
		t.Fatalf("size = %d, want 2", limiter.size())
	}
	// a's bucket is depleted and must stay depleted; resetting it would let a
	// immediately burst again.
	if limiter.allow("a") {
		t.Fatal("existing depleted bucket was reset at capacity")
	}
	if got := limiter.bucketFor("a"); got != before {
		t.Fatal("existing peer bucket was replaced on retry")
	}
}

func TestLimiterEvictsLeastRecentlyUsedIdleEntry(t *testing.T) {
	limiter, clock := newTestLimiter(t, 2, time.Minute)
	if !limiter.allow("a") || !limiter.allow("b") {
		t.Fatal("initial peers must be admitted")
	}
	// Isolate the capacity eviction path from the periodic sweep.
	limiter.setNextPrune(clock.Add(24 * time.Hour))

	*clock = clock.Add(30 * time.Second)
	// Touch b so it becomes more recently used than a; the rate limiter may
	// refuse the retry, but the peer's bucket timestamp is still refreshed.
	limiter.allow("b")
	*clock = clock.Add(40 * time.Second) // a idle 70s, b idle 40s, idle window 60s

	if !limiter.allow("c") {
		t.Fatal("new peer must evict an idle entry")
	}
	if limiter.bucketFor("a") != nil {
		t.Fatal("least-recently-used idle peer a should have been evicted")
	}
	if limiter.bucketFor("b") == nil {
		t.Fatal("recently used peer b should remain")
	}
	if limiter.bucketFor("c") == nil {
		t.Fatal("new peer c should be tracked")
	}
	if limiter.size() != 2 {
		t.Fatalf("size = %d, want 2", limiter.size())
	}
}

func TestLimiterIdleEvictionIsBounded(t *testing.T) {
	limiter, clock := newTestLimiter(t, 3, time.Minute)
	for index := 0; index < 64; index++ {
		*clock = clock.Add(2 * time.Minute)
		peer := fmt.Sprintf("peer-%d", index)
		if !limiter.allow(peer) {
			t.Fatalf("%s was denied despite idle entries", peer)
		}
		if got := limiter.size(); got > 3 {
			t.Fatalf("size = %d after %s, want <= 3", got, peer)
		}
	}
}

func TestLimiterDeniesNewPeersWhileAllEntriesActive(t *testing.T) {
	limiter, clock := newTestLimiter(t, 2, time.Minute)
	if !limiter.allow("a") || !limiter.allow("b") {
		t.Fatal("initial peers must be admitted")
	}
	limiter.setNextPrune(clock.Add(24 * time.Hour))
	*clock = clock.Add(10 * time.Second)
	for attempt := 0; attempt < 5; attempt++ {
		if limiter.allow("c") {
			t.Fatalf("new peer admitted on attempt %d while all buckets are active", attempt)
		}
	}
	if got := limiter.size(); got != 2 {
		t.Fatalf("size = %d, want 2", got)
	}
	// Once the active entries age out, a new peer may replace one.
	*clock = clock.Add(2 * time.Minute)
	if !limiter.allow("c") {
		t.Fatal("new peer should be admitted after an idle entry ages out")
	}
	if got := limiter.size(); got != 2 {
		t.Fatalf("size = %d after recovery, want 2", got)
	}
}

func TestLimiterPrunesStaleBuckets(t *testing.T) {
	limiter, clock := newTestLimiter(t, 10, time.Minute)
	if !limiter.allow("a") || !limiter.allow("b") {
		t.Fatal("initial peers must be admitted")
	}
	*clock = clock.Add(30 * time.Second)
	if !limiter.allow("c") {
		t.Fatal("c must be admitted")
	}
	*clock = clock.Add(30 * time.Second) // a,b idle 60s; c idle 30s
	if !limiter.allow("d") {
		t.Fatal("d must be admitted")
	}
	if limiter.bucketFor("a") != nil || limiter.bucketFor("b") != nil {
		t.Fatal("stale peers were not pruned")
	}
	if limiter.bucketFor("c") == nil || limiter.bucketFor("d") == nil {
		t.Fatal("active peers were pruned")
	}
	if got := limiter.size(); got != 2 {
		t.Fatalf("size = %d, want 2", got)
	}
	*clock = clock.Add(2 * time.Minute)
	if !limiter.allow("e") {
		t.Fatal("e must be admitted")
	}
	if got := limiter.size(); got != 1 {
		t.Fatalf("size = %d after full expiry, want 1", got)
	}
}

func TestLimiterConcurrentAllowStaysBounded(t *testing.T) {
	limiter := newLimiter(1_000_000, 1_000_000)
	limiter.max = 32
	limiter.idle = time.Millisecond
	var wait sync.WaitGroup
	for worker := 0; worker < 16; worker++ {
		wait.Add(1)
		go func(worker int) {
			defer wait.Done()
			for step := 0; step < 100; step++ {
				limiter.allow(fmt.Sprintf("peer-%d", (worker*7+step)%128))
				_ = limiter.size()
			}
		}(worker)
	}
	wait.Wait()
	if got := limiter.size(); got > limiter.max {
		t.Fatalf("size = %d exceeds max %d", got, limiter.max)
	}
}

func TestLimiterRefillWindow(t *testing.T) {
	if got := limiterRefillWindow(50, 100); got != 2*time.Second {
		t.Fatalf("refill window = %v, want 2s", got)
	}
	if got := limiterRefillWindow(1000, 10); got != time.Second {
		t.Fatalf("refill window for sub-second refill = %v, want 1s floor", got)
	}
}
