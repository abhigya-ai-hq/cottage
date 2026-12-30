package gateway

import (
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// limiter is a per-peer token bucket.
//
// Buckets are kept in a bounded map. Stale entries are pruned when their
// bucket has had enough time to refill completely, and at capacity an idle
// least-recently-used entry is evicted to admit a new peer. If every entry is
// still active, new peers are denied instead of resetting existing buckets.
type limiter struct {
	mu        sync.Mutex
	buckets   map[string]*limiterBucket
	limit     rate.Limit
	burst     int
	max       int
	idle      time.Duration
	now       func() time.Time
	nextPrune time.Time
}

// limiterBucket is one peer's token bucket plus the time it was last used.
type limiterBucket struct {
	limiter  *rate.Limiter
	lastSeen time.Time
}

const maxLimiterBuckets = 10000

func newLimiter(perSecond float64, burst int) *limiter {
	return &limiter{
		buckets: make(map[string]*limiterBucket),
		limit:   rate.Limit(perSecond),
		burst:   burst,
		max:     maxLimiterBuckets,
		idle:    limiterRefillWindow(perSecond, burst),
		now:     time.Now,
	}
}

// limiterRefillWindow is the time a bucket needs to refill from empty after a
// request. Once a peer has been idle longer than this, dropping its bucket
// cannot relax or tighten its rate limit, so the entry is safe to evict.
func limiterRefillWindow(perSecond float64, burst int) time.Duration {
	if perSecond <= 0 {
		return time.Minute
	}
	seconds := float64(burst) / perSecond
	if seconds < 1 {
		seconds = 1
	}
	return time.Duration(seconds * float64(time.Second))
}

func (l *limiter) idleWindow() time.Duration {
	if l.idle <= 0 {
		return time.Minute
	}
	return l.idle
}

func (l *limiter) allow(peer string) bool {
	now := l.now()
	l.mu.Lock()
	bucket, seen := l.buckets[peer]
	if seen {
		bucket.lastSeen = now
		limiter := bucket.limiter
		l.mu.Unlock()
		return limiter.Allow()
	}
	if l.nextPrune.IsZero() || !now.Before(l.nextPrune) {
		l.pruneLocked(now)
		l.nextPrune = now.Add(l.idleWindow())
	}
	if len(l.buckets) >= l.max {
		if !l.evictOldestIdleLocked(now) {
			l.mu.Unlock()
			return false
		}
	}
	bucket = &limiterBucket{
		limiter:  rate.NewLimiter(l.limit, l.burst),
		lastSeen: now,
	}
	l.buckets[peer] = bucket
	l.mu.Unlock()
	return bucket.limiter.Allow()
}

// pruneLocked drops every bucket that has been idle long enough to refill.
func (l *limiter) pruneLocked(now time.Time) {
	idle := l.idleWindow()
	for peer, bucket := range l.buckets {
		if now.Sub(bucket.lastSeen) >= idle {
			delete(l.buckets, peer)
		}
	}
}

// evictOldestIdleLocked evicts the least-recently-used bucket that is safe to
// drop. It reports false when every tracked peer is still active.
func (l *limiter) evictOldestIdleLocked(now time.Time) bool {
	idle := l.idleWindow()
	var (
		oldestPeer string
		oldestSeen time.Time
		found      bool
	)
	for peer, bucket := range l.buckets {
		if now.Sub(bucket.lastSeen) < idle {
			continue
		}
		if !found || bucket.lastSeen.Before(oldestSeen) {
			oldestPeer = peer
			oldestSeen = bucket.lastSeen
			found = true
		}
	}
	if !found {
		return false
	}
	delete(l.buckets, oldestPeer)
	return true
}

// size reports how many peer buckets are currently tracked.
func (l *limiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}
