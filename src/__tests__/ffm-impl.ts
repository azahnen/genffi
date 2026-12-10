/**
 * The Go side of `ffm.fixtures.ts`, shared by the suites that run the built library
 * (`ffm-build` for Java, `node-build` for Node).
 *
 * A real implementation, not the generated stubs — those panic, and a round trip needs
 * something on the other end that actually computes. Every method is deliberately *not*
 * an identity, so a value that never reached Go and came back unchanged still fails.
 */
export const ffmImpl = (module: string, pkg: string) => `package impl

import (
	"errors"
	"fmt"
	"time"

	api "${module}/${pkg}/api"
)

type factory struct{}

func NewFactory() api.Factory { return factory{} }

func (factory) Open(bundle api.Bundle) api.Session { return &session{bundle: bundle} }

func (factory) Close(s api.Session) {}

func (factory) Echo(value string) string { return "echo:" + value }

func (factory) Scale(value float64) float64 { return value * 2 }

func (factory) Widen(value int32) int64 { return int64(value) * 1000 }

func (factory) Flip(value bool) bool { return !value }

func (factory) Encode(value api.Encoding) api.Encoding {
	if value == api.EncodingRAW {
		return api.EncodingGZIP
	}
	return api.EncodingRAW
}

func (factory) RoundTrip(blob []byte) []byte {
	out := make([]byte, len(blob))
	for i, b := range blob {
		out[i] = b ^ 0xff
	}
	return out
}

func (factory) Names(of api.Bundle) []string {
	names := make([]string, 0, len(of.Items))
	for _, it := range of.Items {
		names = append(names, it.Name)
	}
	return names
}

func (factory) Pick(of api.Bundle) []api.Item { return of.Items }

// The sleep is the assertion: 150ms each, so two calls that overlap finish in well under
// the 300ms they would take in sequence. Nothing else in this file can tell whether the
// goroutine dispatch actually happened.
func (factory) SlowEcho(value string) string {
	time.Sleep(150 * time.Millisecond)
	return "slow:" + value
}

func (factory) SlowRoundTrip(blob []byte) []byte {
	time.Sleep(50 * time.Millisecond)
	out := make([]byte, len(blob))
	for i, b := range blob {
		out[i] = b ^ 0xff
	}
	return out
}

func (factory) OpenSlowly(bundle api.Bundle) api.Session {
	time.Sleep(50 * time.Millisecond)
	return &session{bundle: bundle}
}

// Ordinary Go: the listener is just an interface the implementation was handed, and every
// call on it is a plain method call. That the wrapper turns each one into a queued
// invocation is invisible from here, which is the point.
func (factory) Emit(of api.Bundle, events api.Events) int32 {
	events.OnScalars(7, 1.5, 9000000000, true)
	events.OnBlob("a.bin", []byte{1, 0, 2})
	events.OnItem(of.Head, api.EncodingGZIP)

	names := make([]string, 0, len(of.Items))
	for _, it := range of.Items {
		names = append(names, it.Name)
	}
	events.OnNames(names)

	events.OnDone()

	return 5
}

// A two-way callback, and still ordinary Go: the answer is the method's return value and the
// listener's failure is its error. That the call parks this goroutine on a channel until the
// caller replies is as invisible from here as the queue is above.
//
// The label is passed straight through so the caller's implementation can decide to recurse —
// which is what makes this the reentrancy case: the Java side answers "outer" by calling this
// very method again.
func (factory) Ask(label string, events api.Events) (int32, error) {
	answer, err := events.Check(label)
	if err != nil {
		return 0, err
	}

	// An @optional answer on the way back, so that "the caller said nothing" and "the caller
	// failed" stay distinguishable at the Go end rather than collapsing into a zero.
	if label == "optional" {
		value, ok, err := events.Resolve("k")
		if err != nil {
			return 0, err
		}
		if !ok {
			return -1, nil
		}
		return int32(len(value)), nil
	}

	return answer, nil
}

func (factory) Count(of api.Bundle, ticks api.Ticks) int32 {
	for i := range of.Items {
		ticks.OnTick(int32(i))
	}
	return int32(len(of.Items))
}

// The sleep is what makes the ordering real: the ticks are emitted well after _Start has
// returned, so a caller that observed them at all observed them through the future.
func (factory) CountSlowly(of api.Bundle, ticks api.Ticks) int32 {
	time.Sleep(50 * time.Millisecond)

	for i := range of.Items {
		ticks.OnTick(int32(i) + 100)
	}

	return int32(len(of.Items))
}

func (factory) Total(values []int32) int64 {
	var sum int64
	for _, v := range values {
		sum += int64(v)
	}
	return sum
}

type session struct{ bundle api.Bundle }

func (s *session) Bundle() api.Bundle { return s.bundle }

func (s *session) Head() api.Item { return s.bundle.Head }

func (s *session) Reader(prefix string) api.Reader { return reader{s: s, prefix: prefix} }

type reader struct {
	s      *session
	prefix string
}

func (r reader) Lookup(key string) (string, bool) {
	for _, it := range r.s.bundle.Items {
		if it.Name == r.prefix+key {
			return it.Name, true
		}
	}
	return "", false
}

func (r reader) Require(key string) (string, error) {
	if v, ok := r.Lookup(key); ok {
		return v, nil
	}
	return "", errors.New("no such key: " + r.prefix + key)
}

func (r reader) Entry(key string) api.Entry { return entry{r: r, key: key} }

type entry struct {
	r   reader
	key string
}

func (e entry) Size() (int64, bool) {
	if v, ok := e.r.Lookup(e.key); ok {
		return int64(len(v)), true
	}
	return 0, false
}

// The NUL in the middle is the point: a caller that reached for strlen sees 5 bytes here
// instead of 11.
func (e entry) Load() ([]byte, error) {
	if v, ok := e.r.Lookup(e.key); ok {
		return []byte(v + "\\x00" + v), nil
	}
	return nil, fmt.Errorf("nothing at %s%s", e.r.prefix, e.key)
}

// Async, @optional and @throws at once, two levels down the fold chain.
func (e entry) SlowLoad() ([]byte, bool, error) {
	time.Sleep(50 * time.Millisecond)

	if e.key == "boom" {
		return nil, false, errors.New("exploded on purpose")
	}

	v, ok := e.r.Lookup(e.key)
	if !ok {
		return nil, false, nil
	}
	return []byte(v + "\\x00" + v), true, nil
}
`;
