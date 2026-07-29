import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { generateApi } from "../common/api.ts";
import type { File } from "../common/io.ts";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoMod,
} from "../go/index.ts";
import { generateJavaApi, JAVA_RELEASE } from "../java/api.ts";

/**
 * The one test that **runs** the boundary.
 *
 * Everything else in the repository compares strings or type-checks: `go-build` proves the
 * wrapper compiles, `ffm-compile` proves the binding compiles, and neither can see a
 * struct field read at the wrong offset, an enum ordinal off by one, a payload truncated
 * at its first NUL, or a fold chain replayed with the parameters in the wrong order. Those
 * are exactly the mistakes a generated FFI makes, and they only ever show up as a wrong
 * value at runtime.
 *
 * So: generate both sides, build the CGo wrapper into a real shared library *through the
 * emitted Makefile*, compile the Java against it, and run it.
 *
 * `docs/known-limitations.md` used to say nothing here loaded the built library and called
 * an export. This is what changed that.
 */
const MODULE = "github.com/example/ffm";
const PKG = "example";
const LIB = "ffmtest";
const JPKG = "com.example.api";
/** The emitter's own floor — see `ffm-compile.test.ts`. */
const RELEASE = JAVA_RELEASE;

const SOURCE = "src/__tests__/ffm.fixtures.ts";

const tool = (command: string, args: string[]) => {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    return undefined;
  }
};

const go = tool("go", ["version"]);
const make = tool("make", ["--version"])?.split("\n")[0];

const jdk = (() => {
  const home = process.env.JAVA_HOME;
  const javac = home ? join(home, "bin", "javac") : "javac";

  if (home && !existsSync(javac)) {
    return undefined;
  }

  const version = tool(javac, ["-version"]);

  if (!version) {
    return undefined;
  }

  return Number(version.replace(/^javac /, "").split(".")[0]) >= RELEASE
    ? { javac, java: home ? join(home, "bin", "java") : "java", version }
    : undefined;
})();

// Shared with go-build.test.ts on purpose: a cold cgo build is slow, and c-shared is
// slower still.
const cache = process.env.GOCACHE ?? join(tmpdir(), "genffi-go-cache");

const root = mkdtempSync(join(tmpdir(), "genffi-ffm-run-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (dir: string, files: File[]) => {
  for (const { path, content } of files) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

// The factory `InitLibrary` asks for the singleton used to be hand-written here, in the
// same shape `go-build.test.ts` wrote it. `go.cgo.init` scaffolds it now, so the run below
// takes genffi's own — see the `generateCgoWrapper` call.

/**
 * A real implementation, not the generated stubs — those panic, and a round trip needs
 * something on the other end that actually computes. Every method is deliberately *not*
 * an identity, so a value that never reached Go and came back unchanged still fails.
 */
const impl = `package impl

import (
	"errors"
	"fmt"
	"time"

	api "${MODULE}/${PKG}/api"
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

const main = `package ${JPKG};

import java.util.Arrays;
import java.util.Optional;
import java.util.OptionalLong;

public final class Main {

  private static int checks;

  // Declared throws because the callback leg waits on a latch rather than on a wall clock,
  // and both of those are interruptible.
  public static void main(String[] args) throws InterruptedException {
    Item head = new Item("head", 7, 1.5d, 9000000000L, true, Encoding.GZIP);
    Item alpha = new Item("alpha", 1, 0.5d, 1L, false, Encoding.RAW);
    Item beta = new Item("beta", 2, 0.25d, 2L, true, Encoding.GZIP);

    // NUL in the middle and at the end: neither may truncate the payload.
    byte[] payload = new byte[] {1, 0, 2, 0, 3, 0};
    Bundle bundle = new Bundle("bundle", head, new Item[] {alpha, beta}, payload);

    //=== scalars, one per width ===
    eq(Factory.echo("hi"), "echo:hi", "string");
    eq(Factory.scale(2.5d), 5.0d, "number -> double");
    eq(Factory.widen(3), 3000L, "int -> bigint");
    eq(Factory.flip(true), false, "boolean -> short");
    eq(Factory.encode(Encoding.RAW), Encoding.GZIP, "enum ordinal");
    eq(Factory.encode(Encoding.GZIP), Encoding.RAW, "enum ordinal, other way");

    //=== bytes, NUL included ===
    byte[] flipped = Factory.roundTrip(payload);
    eq(flipped.length, payload.length, "byte[] length survives NUL");
    for (int i = 0; i < payload.length; i++) {
      eq(flipped[i], (byte) (payload[i] ^ 0xff), "byte " + i);
    }
    eq(Factory.roundTrip(new byte[0]).length, 0, "empty byte[]");

    //=== arrays, both directions ===
    eq(Arrays.toString(Factory.names(bundle)), "[alpha, beta]", "String[] return");
    Item[] picked = Factory.pick(bundle);
    eq(picked.length, 2, "Item[] length");
    eq(picked[0], alpha, "Item[] element");
    eq(picked[1], beta, "Item[] element, second stride");
    eq(Factory.total(new int[] {1, 2, 3}), 6L, "int[] argument");
    eq(Factory.total(new int[0]), 0L, "empty int[] argument");

    try (Session session = Factory.open(bundle)) {
      //=== structs by value: nested, arrays and payloads through one round trip ===
      Bundle back = session.bundle();
      eq(back.label(), "bundle", "struct string field");
      eq(back.head(), head, "nested struct by value");
      eq(back.items().length, 2, "struct array field");
      eq(back.items()[1], beta, "struct array field, second element");
      eq(Arrays.toString(back.payload()), Arrays.toString(payload), "struct byte payload");
      eq(session.head(), head, "struct returned by value");

      //=== the fold chain ===
      Reader reader = session.reader("al");
      eq(reader.lookup("pha"), Optional.of("alpha"), "@optional, present");
      eq(reader.lookup("ien"), Optional.empty(), "@optional, absent");
      eq(reader.require("pha"), "alpha", "@throws, success");
      throwsFfi(() -> reader.require("ien"), "no such key: alien", "@throws, failure");

      //=== two levels deep ===
      Entry entry = reader.entry("pha");
      eq(entry.size(), OptionalLong.of(5L), "folded @optional, present");
      eq(reader.entry("so").size(), OptionalLong.empty(), "folded @optional, absent");
      eq(entry.load().length, 11, "folded @throws returns bytes containing NUL");
      eq(entry.load()[5], (byte) 0, "the NUL really is in the middle");
      throwsFfi(() -> reader.entry("so").load(), "nothing at also", "folded @throws, failure");
    }

    //=== async: it returns a value, and the right one ===
    eq(Factory.slowEcho("hi").join(), "slow:hi", "async string round trip");

    byte[] slow = Factory.slowRoundTrip(payload).join();
    eq(slow.length, payload.length, "async byte[] length survives NUL");
    eq(slow[0], (byte) (payload[0] ^ 0xff), "async byte[] content");

    //=== async: and it is actually concurrent ===
    // Two 150ms operations. In sequence that is 300ms; overlapping, a shade over 150. The
    // 260ms bound leaves room for a slow machine while still failing outright if the start
    // half blocked, which is the whole claim being tested.
    long began = System.nanoTime();
    var first = Factory.slowEcho("a");
    var second = Factory.slowEcho("b");
    eq(first.join(), "slow:a", "first of two overlapping calls");
    eq(second.join(), "slow:b", "second of two overlapping calls");
    long tookMs = (System.nanoTime() - began) / 1_000_000L;

    if (tookMs >= 260L) {
      throw new AssertionError("two async calls did not overlap: took " + tookMs + "ms");
    }
    checks++;

    //=== async: the start half does not block ===
    // The id comes back before the work is done, so the call itself has to return promptly.
    long dispatched = System.nanoTime();
    var pending = Factory.slowEcho("c");
    long dispatchMs = (System.nanoTime() - dispatched) / 1_000_000L;

    if (dispatchMs >= 100L) {
      throw new AssertionError("the start half blocked for " + dispatchMs + "ms");
    }
    checks++;
    eq(pending.join(), "slow:c", "the deferred result still arrives");

    //=== async: waiting costs no thread per operation in flight ===
    // Sixteen 150ms operations started at once. What used to be sixteen threads parked in
    // sixteen blocking _Awaits is one \`genffi-await\` blocked in Ffi_WaitAny, with only the
    // brief collections going to \`genffi-collect\` — so the count is taken while all sixteen
    // are still running, which is the one moment a per-operation thread would be visible.
    var many = new java.util.ArrayList<java.util.concurrent.CompletableFuture<String>>();

    for (int i = 0; i < 16; i++) {
      many.add(Factory.slowEcho("many" + i));
    }

    long committed = threads("genffi-");
    eq(threads("genffi-await"), 1L, "one drain thread serves every operation in flight");

    // Well under sixteen, and not zero: a handful of collect threads are alive from the
    // completions above, because a cached pool keeps an idle thread for a minute.
    if (committed >= 8L) {
      throw new AssertionError(
          "16 operations in flight committed " + committed + " genffi threads");
    }
    checks++;

    for (int i = 0; i < 16; i++) {
      eq(many.get(i).join(), "slow:many" + i, "overlapping async result " + i);
    }

    //=== async: an async factory hands back a usable handle ===
    try (Session slowly = Factory.openSlowly(bundle).join()) {
      eq(slowly.head(), head, "handle registered on the awaiting thread");
    }

    //=== async: two handles registered from two awaiting threads at once ===
    // Both operations are dispatched before either is joined, so both _Await calls are
    // already parked when the Go side finishes and the two addSessionHandle calls really
    // do overlap. That is what the handle table's RWMutex is for, and nothing else that
    // crosses the boundary runs two of them at the same time.
    var firstOpen = Factory.openSlowly(bundle);
    var secondOpen = Factory.openSlowly(bundle);

    try (Session one = firstOpen.join(); Session two = secondOpen.join()) {
      eq(one.head(), head, "first of two concurrently registered handles");
      eq(two.head(), head, "second of two concurrently registered handles");
    }

    //=== async: optional and throws, two levels down a fold ===
    try (Session session = Factory.open(bundle)) {
      Reader reader = session.reader("al");

      eq(reader.entry("pha").slowLoad().join().get().length, 11,
          "async folded optional, present");
      eq(reader.entry("pha").slowLoad().join().get()[5], (byte) 0,
          "async NUL survives the await");
      eq(session.reader("no").entry("pe").slowLoad().join(), Optional.empty(),
          "async folded optional, absent");
    }

    //=== async: a failure completes the future exceptionally ===
    try (Session session = Factory.open(bundle)) {
      Reader boomer = session.reader("");

      try {
        boomer.entry("boom").slowLoad().join();
        throw new AssertionError("an async throws did not fail");
      } catch (java.util.concurrent.CompletionException e) {
        // The retrieval point wraps it, so FfiException is the cause rather than the throw.
        if (!(e.getCause() instanceof FfiException)) {
          throw new AssertionError("wrong cause: " + e.getCause());
        }
        checks++;
      }
    }

    //=== callbacks: the boundary run the other way ===
    //
    // The drain thread is what calls the listener, so everything it records has to be
    // handed back across a memory barrier — hence the synchronized list and the latch.
    // Nothing here waits on a wall clock: the library reports how many it posted, and the
    // latch is released by the last one.
    java.util.List<String> seen =
        java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);

    // The listener's own registration, so that a two-way callback can call back into the
    // library with it. A holder rather than a field because the registration does not exist
    // until after the listener does, and the reentrancy case needs both.
    Events.Registration[] self = new Events.Registration[1];
    boolean[] present = new boolean[1];

    Events listener = new Events() {
      @Override
      public void onScalars(int count, double ratio, long big, boolean on) {
        seen.add("scalars:" + count + "," + ratio + "," + big + "," + on);
      }

      @Override
      public void onBlob(String name, byte[] payload) {
        seen.add("blob:" + name + ":" + Arrays.toString(payload));
      }

      @Override
      public void onItem(Item item, Encoding encoding) {
        seen.add("item:" + item.name() + "," + item.count() + "," + item.big()
            + "," + item.encoding() + "," + encoding);
      }

      @Override
      public void onNames(String[] names) {
        seen.add("names:" + Arrays.toString(names));
      }

      @Override
      public void onDone() {
        seen.add("done");
        done.countDown();
      }

      @Override
      public int check(String label) throws Exception {
        if ("outer".equals(label)) {
          // Back into the library from inside a callback the library is parked on. The nested
          // Check this provokes can only be delivered by the drain thread, so this line
          // deadlocks unless the drain thread is somebody other than the one running us —
          // which is the whole reason two-way callbacks run on the genffi-answer pool.
          return Factory.ask("inner", self[0]) + 1;
        }
        if ("boom".equals(label)) {
          throw new IllegalStateException("the listener objected");
        }

        return 41;
      }

      @Override
      public java.util.Optional<String> resolve(String key) throws Exception {
        return present[0] ? java.util.Optional.of("value") : java.util.Optional.empty();
      }
    };

    try (Events.Registration registration = Events.register(listener)) {
      self[0] = registration;

      eq(Factory.emit(bundle, registration), 5, "the library posted every callback");

      if (!done.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
        throw new AssertionError("callbacks did not arrive: " + seen);
      }

      // One drain thread invoking inline, so this is the order the library called in — not
      // an order that merely happened.
      eq(seen.size(), 5, "every callback arrived");
      eq(seen.get(4), "done", "callbacks arrive in the order they were made");

      // All four widths at once: a double read as a long, or an int as a short, shows up
      // here as a wrong number rather than as a type error anywhere.
      eq(seen.get(0), "scalars:7,1.5,9000000000,true", "scalar callback arguments");

      // The NUL in the middle is the whole reason the length crosses beside the pointer.
      eq(seen.get(1), "blob:a.bin:[1, 0, 2]", "a byte payload with an embedded NUL");

      // A struct by value and an enum ordinal, both read out of cells the drain allocated.
      eq(seen.get(2), "item:head,7,9000000000,GZIP,GZIP", "a struct and an enum");

      eq(seen.get(3), "names:[alpha, beta]", "an array of strings");

      //=== two-way callbacks: the library asks, and waits for the answer ===
      //
      // No latch and no list: the answer is the return value, so if the round trip did not
      // complete this line does not return at all rather than returning something wrong.
      eq(Factory.ask("plain", registration), 41, "the listener's answer reached Go");

      // **The reentrancy case, and the reason the pool exists.** Answering "outer" means
      // calling back into the library, which posts a second two-way callback to this same
      // listener — so the drain thread has to be free to pick it up while the first answer is
      // still outstanding. Run inline on the drain thread this deadlocks outright, and the
      // test hangs rather than failing, which is exactly why it is pinned here.
      eq(Factory.ask("outer", registration), 42, "a listener may call back into the library");

      // The listener threw. The failure crossed the boundary twice — inwards through
      // _Return's error leg, and back out through the Go method's own cerr — which is what
      // @throws on both sides buys.
      //
      // Qualified, because the answer carries Throwable.toString() rather than getMessage():
      // a NullPointerException's message is routinely null, and "the listener failed and I
      // cannot tell you what with" is the one answer worth never producing.
      throwsFfi(
          () -> Factory.ask("boom", registration),
          "java.lang.IllegalStateException: the listener objected",
          "a throwing listener reaches the caller as a failure");

      // @optional on the answer, both branches. An empty Optional is something the caller
      // *said*, and the Go side sees \`ok == false\` rather than an error — which is the whole
      // point of carrying the two legs separately.
      present[0] = true;
      eq(Factory.ask("optional", registration), 5, "an @optional answer that was present");

      present[0] = false;
      eq(Factory.ask("optional", registration), -1, "an @optional answer that was absent");
    }

    // A two-way callback with nobody left to answer it. The post is refused outright, so the
    // goroutine is never parked and the Go implementation receives the error its @throws
    // declared — the one property that matters is that this returns at all.
    Events.Registration unanswerable = Events.register(listener);
    unanswerable.close();

    throwsFfi(
        () -> Factory.ask("plain", unanswerable),
        "callback Check was not delivered: the listener is closed, or the callback queue has been shut down",
        "a closed registration answers with a failure rather than hanging");

    // Closed: the library drops what it posts afterwards rather than panicking, so this
    // returns normally and nothing new arrives.
    Events.Registration stale = Events.register(listener);
    stale.close();
    stale.close();

    int before = seen.size();
    Factory.emit(bundle, stale);
    Thread.sleep(200);
    eq(seen.size(), before, "a closed registration receives nothing");

    //=== @scoped: the overload that takes the interface, so a lambda is the call site ===
    //
    // This is the whole point of the tag, and the one thing javac cannot prove: that the
    // call reads as a callback rather than as a registration ceremony. If the overload were
    // missing or ambiguous, this line would not compile.
    java.util.List<Integer> ticks =
        java.util.Collections.synchronizedList(new java.util.ArrayList<>());
    java.util.concurrent.CountDownLatch ticked = new java.util.concurrent.CountDownLatch(2);

    eq(Factory.count(bundle, index -> {
      ticks.add(index);
      ticked.countDown();
    }), 2, "the scoped overload reached the library");

    if (!ticked.await(10, java.util.concurrent.TimeUnit.SECONDS)) {
      throw new AssertionError("scoped callbacks did not arrive: " + ticks);
    }

    eq(ticks.toString(), "[0, 1]", "the scoped listener received every tick, in order");

    // The registration was closed by the overload when the call returned, so the next one
    // gets a fresh id and the old lambda hears nothing more.
    int ticksBefore = ticks.size();
    Factory.count(bundle, index -> {});
    Thread.sleep(200);
    eq(ticks.size(), ticksBefore, "the scoped registration did not outlive its call");

    //=== @scoped + async: the registration belongs to the future, not to the call ===
    //
    // The one property worth *running* rather than compiling. The overload releases in a
    // whenComplete, so the future the caller holds completes only after the release — and
    // releasing waits for the listener's backlog. Everything below therefore reads the list
    // with no sleep and no latch: if that chain were wrong, these would be flaky rather
    // than merely failing, which is the other reason to pin it here.
    java.util.List<Integer> slowTicks =
        java.util.Collections.synchronizedList(new java.util.ArrayList<>());

    java.util.concurrent.CompletableFuture<Integer> slowPending =
        Factory.countSlowly(bundle, index -> slowTicks.add(index));

    // Emitted 50ms into the operation, so nothing can have arrived while _Start was running.
    eq(slowTicks.isEmpty(), true, "the async scoped call did not block");

    eq(slowPending.join(), 2, "the async scoped overload reached the library");
    eq(slowTicks.toString(), "[100, 101]",
        "join() returning implies every callback was already delivered");

    // And the release really happened: the next operation gets a fresh id, so this lambda
    // hears nothing further.
    int slowBefore = slowTicks.size();
    Factory.countSlowly(bundle, index -> {}).join();
    eq(slowTicks.size(), slowBefore, "the async scoped registration did not outlive its future");

    //=== handle lifecycle ===
    Session closed = Factory.open(bundle);
    closed.close();
    closed.close();

    try {
      closed.head();
      throw new AssertionError("a closed handle was used");
    } catch (IllegalStateException expected) {
      checks++;
    }

    System.out.println(checks + " checks passed");
  }

  private static void eq(Object actual, Object expected, String what) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(what + ": got " + show(actual) + ", want " + show(expected));
    }
    checks++;
  }

  /** Live threads whose name starts with the given prefix. */
  private static long threads(String prefix) {
    return Thread.getAllStackTraces().keySet().stream()
        .filter(t -> t.getName().startsWith(prefix))
        .count();
  }

  private static String show(Object value) {
    return value instanceof byte[] b ? Arrays.toString(b) : String.valueOf(value);
  }

  private static void throwsFfi(Runnable body, String message, String what) {
    try {
      body.run();
    } catch (FfiException e) {
      eq(e.getMessage(), message, what);
      return;
    }
    throw new AssertionError(what + ": no FfiException");
  }
}
`;

const run = (
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
) => {
  try {
    return {
      ok: true,
      output: execFileSync(command, args, {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, GOCACHE: cache, ...env },
      }),
    };
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };

    return { ok: false, output: `${stdout ?? ""}${stderr ?? ""}`.trim() };
  }
};

const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find go, make and a JDK 22+", () => {
  expect(
    go,
    "GENFFI_REQUIRE_COMPILERS is set but `go` is not on PATH",
  ).toBeDefined();
  expect(
    make,
    "GENFFI_REQUIRE_COMPILERS is set but `make` is not on PATH",
  ).toBeDefined();
  expect(
    jdk,
    `GENFFI_REQUIRE_COMPILERS is set but no javac ${RELEASE}+ was found via JAVA_HOME or PATH`,
  ).toBeDefined();
});

it.skipIf(!go || !make || !jdk)(
  "should round-trip every supported shape through the built shared library",
  () => {
    const api = generateApi(SOURCE);
    const clib = `${PKG}/internal/clib`;

    write(root, [
      ...generateGoApi("api", api, `${PKG}/api`, [], {}).files,
      // `init` scaffolded rather than hand-written, which is what makes this the one test
      // that runs it: the scaffold names `impl.NewFactory()`, and `impl` below is a real
      // implementation, so the value crossing the boundary comes through a factory nobody
      // wrote.
      ...generateCgoWrapper(
        "cgo",
        api,
        clib,
        `${PKG}/api`,
        MODULE,
        [],
        {},
        LIB,
        undefined,
        { pkgImpl: `${PKG}/impl` },
      ).files,
      ...generateJavaApi("java", api, JPKG, LIB).files,
      ...generateGoMod("mod", MODULE).files,
      { path: `${PKG}/impl/impl.go`, content: impl },
      { path: `${JPKG.replaceAll(".", "/")}/Main.java`, content: main },
    ]);

    // Through the generated Makefile, so the emitted build glue is under test too — and
    // so that the library's name is whatever `System.loadLibrary` will go looking for.
    const built = run(
      "make",
      ["shared", `OUT=${root}`],
      join(root, clib, "main"),
    );
    expect(built.output, "make shared").toContain("");
    expect(built.ok, `make shared:\n${built.output}`).toBe(true);

    const sources = [
      ...generateJavaApi("java", api, JPKG, LIB).files.map((f) => f.path),
      `${JPKG.replaceAll(".", "/")}/Main.java`,
    ];

    const compiled = run(
      (jdk as { javac: string }).javac,
      [
        "-J-Duser.language=en",
        "--release",
        String(RELEASE),
        "-d",
        "classes",
        ...sources,
      ],
      root,
    );
    expect(compiled.ok, `javac:\n${compiled.output}`).toBe(true);

    const ran = run(
      (jdk as { java: string }).java,
      [
        "--enable-native-access=ALL-UNNAMED",
        `-Djava.library.path=${root}`,
        "-cp",
        "classes",
        `${JPKG}.Main`,
      ],
      root,
    );

    expect(ran.ok, `java:\n${ran.output}`).toBe(true);
    expect(ran.output).toMatch(/\d+ checks passed/);

    // A floor, not just a pattern: `\d+ checks passed` is satisfied just as well by a Main
    // that lost half its assertions to a bad merge. Raise it when you add checks.
    expect(
      Number(ran.output.match(/(\d+) checks passed/)?.[1]),
      "fewer checks ran than this suite is supposed to contain",
    ).toBeGreaterThanOrEqual(90);
  },
  300_000,
);
