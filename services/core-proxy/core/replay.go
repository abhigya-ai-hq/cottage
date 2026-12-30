package core

import (
	"container/list"
	"sync"
	"time"
)

// replayCache remembers accepted request ids for the replay window. It is
// bounded in both time and size: entries expire by their own deadline, and the
// oldest entry is evicted when the cache is full.
type replayCache struct {
	mu       sync.Mutex
	entries  map[string]time.Time
	order    []string
	capacity int
}

func newReplayCache(capacity int) *replayCache {
	if capacity <= 0 {
		capacity = ReplayCapacity
	}
	return &replayCache{
		entries:  make(map[string]time.Time, capacity),
		order:    make([]string, 0, capacity),
		capacity: capacity,
	}
}

// Accept records request id at now and reports whether it was new. A duplicate
// inside the window returns false, which the caller turns into a sealed error
// before any upstream call.
func (c *replayCache) Accept(id string, now time.Time, window time.Duration) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	if expiry, seen := c.entries[id]; seen && expiry.After(now) {
		return false
	}
	for len(c.order) > 0 {
		oldest := c.order[0]
		expiry, seen := c.entries[oldest]
		if seen && expiry.After(now) {
			break
		}
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	for len(c.entries) >= c.capacity && len(c.order) > 0 {
		oldest := c.order[0]
		c.order = c.order[1:]
		delete(c.entries, oldest)
	}
	c.entries[id] = now.Add(window)
	c.order = append(c.order, id)
	return true
}

// Size reports the number of remembered ids. Tests use it.
func (c *replayCache) Size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// seenSet is a bounded set of single-use markers with a time expiry.
//
// It holds the HPKE encapsulated keys that a session already used. A marker is
// claimed just before the sealed body is unsealed, released again when the
// request fails before an upstream forward, and kept once a request is
// forwarded. Markers also expire after the request-id replay window: a replay
// that arrives later is refused as `stale_request`, because the envelope's
// `issued_at` is bounded to ±300 s.
//
// Size is the only bound, and it fails closed: when the set is full of live
// markers a new key is refused and no live marker is evicted.
type seenSet struct {
	mu       sync.Mutex
	entries  map[string]*list.Element
	order    *list.List
	capacity int
	ttl      time.Duration
}

type seenEntry struct {
	key    string
	expiry time.Time
}

func newSeenSet(capacity int, ttl time.Duration) *seenSet {
	if capacity <= 0 {
		capacity = EncCapacity
	}
	if ttl <= 0 {
		ttl = EncTTLSeconds * time.Second
	}
	return &seenSet{
		entries:  make(map[string]*list.Element, capacity),
		order:    list.New(),
		capacity: capacity,
		ttl:      ttl,
	}
}

// sweep drops expired markers from the front of the queue. Insertion order is
// expiry order because every marker gets the same TTL.
func (s *seenSet) sweep(now time.Time) {
	for front := s.order.Front(); front != nil; front = s.order.Front() {
		entry := front.Value.(seenEntry)
		if entry.expiry.After(now) {
			return
		}
		s.order.Remove(front)
		delete(s.entries, entry.key)
	}
}

// Add claims key at now and reports the outcome.
//
// The first result is true when key was new and has been recorded. The second
// is true when the set is full of live markers: nothing is recorded and no live
// marker is evicted, because evicting one would let a spent session return.
func (s *seenSet) Add(key string, now time.Time) (added bool, full bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweep(now)
	if _, seen := s.entries[key]; seen {
		return false, false
	}
	if s.order.Len() >= s.capacity {
		return false, true
	}
	element := s.order.PushBack(seenEntry{key: key, expiry: now.Add(s.ttl)})
	s.entries[key] = element
	return true, false
}

// Remove releases a claim that was not forwarded.
func (s *seenSet) Remove(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	element, seen := s.entries[key]
	if !seen {
		return
	}
	s.order.Remove(element)
	delete(s.entries, key)
}

// Size reports the number of remembered markers, expired ones excluded.
func (s *seenSet) Size(now time.Time) int {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweep(now)
	return s.order.Len()
}
