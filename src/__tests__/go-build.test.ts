import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateApi } from "../common/api.ts";
import type { File } from "../common/io.ts";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoMod,
  generateGoModel,
  generateGoStubs,
} from "../go/index.ts";
import { generateJsonSchema } from "../json-schema/index.ts";

/**
 * Compiles the generated Go. Nothing did before, and two defects (#55, #56) sat in the
 * flagship example unnoticed because the snapshots compare strings and a plausible-looking
 * string is all a broken emitter produces. A third (#43) emitted marshaling that
 * contradicted the C signatures it sat next to.
 *
 * This is a *build*, not a run, plus one round-trip test for the slice helpers — where
 * the pointer arithmetic lives and where the type checker has nothing to say.
 */
const module = "github.com/example/blobstore";
const pkg = "example";

const go = (() => {
  try {
    return execFileSync("go", ["version"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
})();

// Warm across runs — a cold cgo build is slow, and the default `~/Library/Caches` is not
// always writable from a sandboxed test runner. Override with GOCACHE to use your own.
const cache = process.env.GOCACHE ?? join(tmpdir(), "genffi-go-cache");

const root = mkdtempSync(join(tmpdir(), "genffi-go-"));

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

// The factory `InitLibrary` calls used to be hand-written here — derived from the api, so
// that a fixture with different singletons needed no test change. `go.cgo.init` now
// scaffolds exactly that file, so the suite takes genffi's own and the compiler is what
// says it is right: eight fixtures' worth of `go build ./...` over a factory nobody wrote.

type Case = {
  /** directory name under the temp root, and the test's label */
  name: string;
  source: string;
  /** also generate the Go **model** target, i.e. the source declares a `GenModel` */
  model?: boolean;
};

const cases: Case[] = [
  { name: "example", source: "examples/model.ts", model: true },
  { name: "fold", source: "examples/fold-model.ts" },
  // The same shape with the fold declared *above* its producer, which used to emit a body
  // referencing an unassigned `folded` (#50). `foldOrder` orders the walk now, and the
  // compiler is the only thing that can say the chain really was recorded.
  { name: "fold-order", source: "src/go/__tests__/fold-order.fixtures.ts" },
  { name: "arrays", source: "src/go/__tests__/arrays.fixtures.ts" },
  { name: "nested", source: "src/go/__tests__/nested.fixtures.ts" },
  { name: "int", source: "src/go/__tests__/int.fixtures.ts" },
  // A numeric enum, which used to emit `const SourceTypeFS SourceType = 0` under
  // `type SourceType string` (#63). Only a compiler can see that; every string-comparing
  // snapshot found it plausible.
  { name: "enum-int", source: "src/go/__tests__/enum-int.fixtures.ts" },
  // Async, which brings the future registry, the goroutine dispatch and the mutex-guarded
  // handle accessors — none of which the emitters can be shown to have got right by any
  // amount of string matching. Only the compiler settles it.
  { name: "async", source: "src/common/__tests__/async.fixtures.ts" },
  // `GenModel` types in `GenApi` signatures — the one shape where the two extraction
  // passes have to agree, and where the wrapper emits statements rather than expressions:
  // a JSON decode is two-valued, so the parameter conversion cannot be inlined into the
  // call the way every other one is. A snapshot cannot tell a body that binds the right
  // locals from one that binds plausible ones.
  {
    name: "model-type",
    source: "src/go/__tests__/model-type.fixtures.ts",
    model: true,
  },
  // `any` / `unknown` in a model type, which the emitters render as Go's `any` in five
  // positions — a field, a pointer, a slice element, a map value and a constructor
  // parameter. `interface{}` would have compiled just as well, so the compiler is not what
  // says the spelling is right; what it says is that a field with *no* type, which is what
  // the empty schema used to produce, is gone.
  { name: "any", source: "src/common/__tests__/any.fixtures.ts", model: true },
  // Inheritance, which is the one model shape whose Go rendering is *structural*: an
  // embedded struct promotes its fields rather than declaring them, so a subtype that
  // dropped an inherited property from its own field list and failed to embed the base
  // still looks like a struct to any snapshot. It does not to `go build` — nor does a
  // constructor assigning `Src:` at the wrong level of the composite literal.
  {
    name: "inherit",
    source: "src/common/__tests__/inherit.fixtures.ts",
    model: true,
  },
  // `@optional` on a model property, which now renders a pointer for a `$ref`, a slice and
  // a map as well as for a scalar. `*[]string` and `*map[string]any` are legal Go but rare
  // enough to be worth a compile, and the constructor and the JSON helpers have to agree
  // with the field: taking `tags *[]string` and assigning it to a `[]string` field is the
  // mistake a string-matching test reads as correct.
  {
    name: "optional",
    source: "src/common/__tests__/optional.fixtures.ts",
    model: true,
  },
  // `@listener`, which brings the callback queue, a proxy per interface and an `_Args`
  // accessor per method — all emitted whole, and all of it writing through out-parameters
  // rather than returning. The proxy is pinned with `var _ api.Events = …`, so the compiler
  // is what says it really satisfies the interface the impl will be handed.
  { name: "callback", source: "src/go/__tests__/callback.fixtures.ts" },
];

const build = ({ name, source, model }: Case) => {
  const dir = join(root, name);
  const api = generateApi(source);
  const pkgModel = model ? `${pkg}/model` : undefined;

  write(dir, [
    // The generated `go.mod`, not a hand-written one: `go.mod: {}` is a target now, and the
    // only way to know that a scaffold whose banner sits in a *structured* file is still
    // something the toolchain accepts is to hand it to the toolchain.
    ...generateGoMod("mod", module).files,
    ...generateGoApi(
      "api",
      api,
      `${pkg}/api`,
      [],
      {},
      pkgModel ? { module, pkg: pkgModel } : undefined,
    ).files,
    ...generateCgoWrapper(
      "cgo",
      api,
      `${pkg}/internal/clib`,
      `${pkg}/api`,
      module,
      [],
      {},
      undefined,
      undefined,
      { pkgImpl: `${pkg}/impl` },
      pkgModel,
    ).files,
    ...generateGoStubs(
      "impl",
      api,
      `${pkg}/impl`,
      `${pkg}/api`,
      module,
      [],
      {},
      false,
      pkgModel,
    ).files,
  ]);

  if (model) {
    const schema = generateJsonSchema("schema", source);

    write(
      dir,
      generateGoModel(
        "model",
        schema.obj,
        `${pkg}/model`,
        schema.namespaces.filter((ns) => ns !== "Consts" && ns !== "Enums"),
        {},
      ).files,
    );
  }

  return dir;
};

const run = (dir: string, args: string[]) => {
  try {
    execFileSync("go", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GOCACHE: cache },
      stdio: "pipe",
    });
    return "";
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return `${stdout ?? ""}${stderr ?? ""}`.trim();
  }
};

/** By name, not by index: adding a case must not silently move another test's fixture. */
const named = (name: string): Case => {
  const found = cases.find((c) => c.name === name);

  if (!found) {
    throw new Error(`no such case: ${name}`);
  }

  return found;
};

// The suite skips when there is no toolchain, so that `npm test` works on a machine
// without one. CI sets this to turn the skip into a failure — otherwise a broken
// toolchain step would leave the whole check silently green.
const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find a Go toolchain", () => {
  expect(
    go,
    "GENFFI_REQUIRE_COMPILERS is set but `go` is not on PATH",
  ).toBeDefined();
});

describe.skipIf(!go)(`go build (${go})`, () => {
  it.each(cases)(
    "should compile the output of $source",
    (target) => {
      expect(run(build(target), ["build", "./..."])).toBe("");
    },
    120_000,
  );

  // `go.impl.scaffold`: the skeletons written once rather than rewritten, each section
  // pinned to its interface with `var _ api.X = (*X)(nil)`. Those lines are the whole point
  // of that mode — they are what reports a method nobody implemented, once the file has
  // stopped being regenerated — and only a compiler can say they hold. Every `@handle` and
  // `@fold` type gets one too, and nothing else in the tree ever uses those as an `api.X`.
  it("should compile the scaffolded stubs, pins and all", () => {
    const dir = join(root, "stub-scaffold");
    const api = generateApi("examples/fold-model.ts");

    write(dir, [
      ...generateGoApi("api", api, `${pkg}/api`, [], {}).files,
      ...generateGoStubs(
        "impl",
        api,
        `${pkg}/impl`,
        `${pkg}/api`,
        module,
        [],
        {},
        true,
      ).files,
      ...generateGoMod("mod", module).files,
    ]);

    expect(run(dir, ["build", "./..."])).toBe("");
  }, 120_000);

  // The other direction, and the one that decides whether `go.impl.scaffold` is safe: a
  // frozen file that has fallen behind the api must *stop compiling*. This is what the
  // rewrite used to deliver by regenerating the file, so if the pin does not fail here,
  // scaffolding the stubs loses the signal instead of moving it.
  it("should stop compiling when a scaffolded type falls behind the api", () => {
    const dir = join(root, "stub-scaffold-stale");
    const api = generateApi("examples/fold-model.ts");

    // The file as it would look after `GenApi` grew a method: everything the consumer wrote,
    // minus one method the api declares.
    const stale = generateGoStubs(
      "impl",
      api,
      `${pkg}/impl`,
      `${pkg}/api`,
      module,
      [],
      {},
      true,
    ).files.map((file) => ({
      ...file,
      content: file.content.replace(
        /\nfunc \(s \*Stores\) Open\([^)]*\)[^\n]*\{\n[^\n]*\n\}\n/,
        "\n",
      ),
    }));

    // A guard on the surgery: a regex that stopped matching would leave a complete file and
    // the expectations below would pass for the wrong reason.
    expect(stale[0].content).not.toContain(") Open(");
    expect(stale[0].content).toContain("var _ api.Stores = (*Stores)(nil)");

    write(dir, [
      ...generateGoApi("api", api, `${pkg}/api`, [], {}).files,
      ...stale,
      ...generateGoMod("mod", module).files,
    ]);

    const output = run(dir, ["build", "./..."]);

    expect(output).toContain("does not implement api.Stores");
    expect(output).toContain("Open");
  }, 120_000);

  // Every case above compiles the scaffold wired to `impl.New<X>()`. This is its other
  // half: with no `go.impl` configured there is no constructor to name, so each getter
  // gets a `panic` body instead — and that variant is Go nobody else compiles. It is also
  // the one where the emitter can quietly ruin the file, since a trailing `//` comment on
  // a one-line body comments out the closing brace with it.
  it("should compile a factory scaffold with no impl package", () => {
    const dir = join(root, "scaffold-no-impl");
    const api = generateApi("examples/fold-model.ts");

    write(dir, [
      ...generateGoApi("api", api, `${pkg}/api`, [], {}).files,
      ...generateCgoWrapper(
        "cgo",
        api,
        `${pkg}/internal/clib`,
        `${pkg}/api`,
        module,
        [],
        {},
        undefined,
        undefined,
        {},
      ).files,
      ...generateGoMod("mod", module).files,
    ]);

    expect(run(dir, ["build", "./..."])).toBe("");
  }, 120_000);

  // A build proves the converters *type*-check. It cannot see a missing dereference or a
  // slice walked at the wrong stride, which is the half of #43 that would still have been
  // wrong with the signatures right — so the element converters are exercised for real.
  it("should round-trip every basic element type through the slice helpers", () => {
    const dir = build(named("arrays"));

    writeFileSync(
      join(dir, pkg, "internal/clib/main/roundtrip_test.go"),
      roundTrip,
    );

    expect(run(dir, ["test", `./${pkg}/internal/clib/main/`])).toBe("");
  }, 120_000);

  /**
   * The two pieces of generated runtime that no method signature produces: the handle
   * table and the future registry. Both are emitted whole, both are guarded by a mutex,
   * and until this test the guarding was only ever asserted as a *string* — `ffm-build`
   * reaches them through the boundary but never runs two of them at once, and a missing
   * lock is invisible to every compiler involved.
   *
   * `examples/model.ts` is the fixture because it has both: a `@handle` with a factory,
   * and an async method that brings the registry with it. `-race` is the point of the
   * run; the assertions are ordinary Go.
   */
  it("should keep the handle table and the future registry race-free", () => {
    const dir = build(named("example"));
    const main = join(dir, pkg, "internal/clib/main");

    writeFileSync(join(main, "handles_test.go"), handles);
    writeFileSync(join(main, "futures_test.go"), futures);

    expect(run(dir, ["test", "-race", `./${pkg}/internal/clib/main/`])).toBe(
      "",
    );
  }, 300_000);

  /**
   * The JSON boundary, driven end to end from inside the generated package: build the C
   * arguments, call the exported function, read `clen` and decode what came back.
   *
   * A build proves the wrapper type-checks and `model.test.ts` proves the marshalers read
   * right, and neither can see the two things that actually go wrong here — a payload
   * measured before it was encoded, so `clen` counts the wrong thing, and a discriminator
   * switch that decodes into the wrong member. Both produce Go that compiles and a value
   * that is silently not the one that was sent.
   *
   * The Java half of this leg is compile-checked only (`ffm-compile.test.ts`): running it
   * would need a real Jackson on the class path, and the suite deliberately stubs rather
   * than downloads.
   */
  it("should round-trip a discriminated union through the exported function", () => {
    const dir = build(named("model-type"));

    const main = join(dir, pkg, "internal/clib/main");

    // Two files, because Go refuses cgo in a `_test.go`: the driver that builds the C
    // arguments has to be an ordinary source file, and the test beside it is plain Go.
    writeFileSync(join(main, "jsondriver.go"), jsonDriver);
    writeFileSync(join(main, "json_test.go"), jsonRoundTrip);

    expect(run(dir, ["test", `./${pkg}/internal/clib/main/`])).toBe("");
  }, 300_000);

  /**
   * The third piece of generated runtime no method signature produces: the callback queue.
   *
   * It is the only one that is *written to* from an arbitrary goroutine — the implementation
   * calls the listener from wherever it happens to be — and *read* from the caller's drain
   * thread, so `callbacks_mu` guards a genuinely concurrent structure rather than a
   * defensively locked one. Nothing else in the repository calls `Callback_Next`,
   * `Callback_Shutdown` or `Callback_Count`; `ffm-build` drives the queue through the
   * binding but only ever with one producer and one consumer.
   *
   * Split in two for the same reason the JSON leg is: Go refuses cgo in a `_test.go`, and
   * draining takes out-parameters.
   */
  it("should keep the callback queue race-free and leak no invocation", () => {
    const dir = build(named("callback"));
    const main = join(dir, pkg, "internal/clib/main");

    writeFileSync(join(main, "callbackdriver.go"), callbackDriver);
    writeFileSync(join(main, "callbacks_test.go"), callbacks);

    expect(run(dir, ["test", "-race", `./${pkg}/internal/clib/main/`])).toBe(
      "",
    );
  }, 300_000);
});

/**
 * The half that touches C. `package main` because the exported functions and the C
 * conversions are only reachable from inside the generated package — the same reason the
 * handle table is tested there — and an ordinary `.go` file because `go test` rejects
 * `import "C"` in a test file.
 */
const jsonDriver = `package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"unsafe"

	api "github.com/example/blobstore/example/api"
	model "github.com/example/blobstore/example/model"
)

// The implementation the wrapper calls. Deliberately not an identity: it answers an Open
// with a Close whose Id is the length of the Src it was sent, so a payload that never
// reached Go and came back unchanged still fails — and so does a discriminator switch that
// decoded into the wrong member of the union.
type echoHandler struct{}

func (echoHandler) Execute(command model.Base) model.Base {
	if open, ok := command.(*model.Open); ok {
		return &model.Close{Kind: "Close", Id: float64(len(open.Src))}
	}
	return &model.Open{Kind: "Open", Src: "unexpected"}
}

func (echoHandler) Configure(settings model.Settings) {}

func (echoHandler) Apply(command model.Base) (model.Settings, error) {
	return model.Settings{}, nil
}

func (echoHandler) Peek() (model.Settings, bool) { return model.Settings{}, false }

func (echoHandler) Describe(command model.Base, verbose bool) string { return "" }

func (echoHandler) Classify(command model.Base) (api.Outcome, error) {
	return api.OutcomeOK, nil
}

func (echoHandler) Receipt(command model.Base) (api.Receipt, error) {
	return api.Receipt{}, nil
}

func (echoHandler) Weigh(command model.Base) (int64, error) { return 0, nil }

func (echoHandler) Open(settings model.Settings) api.Session { return nil }

func (echoHandler) Close(session api.Session) {}

func (echoHandler) Observe(observer api.Observer) {}

// callExecute drives Handler_Execute exactly as a foreign caller would: C-allocated
// argument, a clen cell to read the extent out of, and the result released afterwards.
func callExecute(payload []byte) []byte {
	handler = echoHandler{}

	in := C.CBytes(payload)
	defer C.free(in)

	var clen C.size_t
	out := Handler_Execute((*C.char)(in), C.size_t(len(payload)), &clen)
	defer FreeBytes(out)

	return C.GoBytes(unsafe.Pointer(out), C.int(clen))
}
`;

const jsonRoundTrip = `package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"

	model "github.com/example/blobstore/example/model"
)

// The whole point of clen: it has to measure the *encoding*, not the Go value it came
// from, and a struct has no length at all. Read the answer back through the discriminator,
// so a switch that decoded into the wrong member is a wrong value rather than a wrong type.
func TestExecuteRoundTripsJSON(t *testing.T) {
	sent, err := json.Marshal(&model.Open{Kind: "Open", Src: "abcde"})
	if err != nil {
		t.Fatal(err)
	}

	got, err := model.UnmarshalBase(callExecute(sent))
	if err != nil {
		t.Fatalf("decoding the response: %v", err)
	}

	closed, ok := got.(*model.Close)
	if !ok {
		t.Fatalf("response is %T, want *model.Close", got)
	}
	if closed.Id != 5 {
		t.Errorf("Id = %v, want 5 (the length of %q)", closed.Id, "abcde")
	}
}

// A payload whose bytes are not the declared type is a boundary violation, and Execute is
// not @throws — so the wrapper panics rather than calling the method with a zero value. The
// export's guard recovers it, since a panic reaching the caller would end the host process:
// the result is the zero value, and the panic goes to stderr, the one place left for it.
func TestExecuteRecoversOnUndecodableBytes(t *testing.T) {
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := os.Stderr
	os.Stderr = write

	out := callExecute([]byte(\`{"kind":"NoSuchCommand"}\`))

	os.Stderr = stderr
	write.Close()
	logged, _ := io.ReadAll(read)

	if len(out) != 0 {
		t.Errorf("result = %q, want the zero value", out)
	}
	if !strings.Contains(string(logged), "Handler_Execute: recovered panic") {
		t.Errorf("stderr = %q, want the recovered panic", logged)
	}
}
`;

// `package main` again: the table and its accessors are unexported, which is exactly why
// they can only be tested from inside the generated package.
const handles = `package main

import (
	"sync"
	"testing"
)

// An append that outgrows the backing array rewrites the slice header, so a reader
// holding the old one is a data race — and concurrent readers became the normal case the
// moment an async _Await could register a handle from a goroutine. Every access goes
// through an accessor holding handles_mu; -race is what makes its absence observable.
func TestHandleTableIsRaceFree(t *testing.T) {
	var wg sync.WaitGroup

	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()

			handle := addStoreHandle(nil)
			_ = getStoreHandle(handle)
			clearStoreHandle(handle)
		}()
	}

	wg.Wait()
}
`;

const futures = `package main

import (
	"sync"
	"testing"
	"time"
)

// Future_Poll, Future_Free and Future_Count are the registry's own C surface: emitted
// once, derived from no method, and bound by no consumer in this repository — the Java
// binding drains Ffi_WaitAny instead. So nothing called them until this test.
func TestFutureRegistry(t *testing.T) {
	if count := Future_Count(); count != 0 {
		t.Fatalf("count %d before anything started, want 0", count)
	}

	slot, id := newFuture()

	if count := Future_Count(); count != 1 {
		t.Errorf("count %d with one in flight, want 1", count)
	}
	if poll := int(Future_Poll(id)); poll != 0 {
		t.Errorf("poll %d while still running, want 0", poll)
	}

	close(slot.done)

	if poll := int(Future_Poll(id)); poll != 1 {
		t.Errorf("poll %d once done, want 1", poll)
	}

	// Freed rather than awaited: the result is dropped and the slot goes away.
	Future_Free(id)

	if count := Future_Count(); count != 0 {
		t.Errorf("count %d after Future_Free, want 0", count)
	}

	// Documented as safe on an id that no longer exists.
	Future_Free(id)
}

// An id is good for exactly one await. The second panics rather than parking a thread on
// a channel nothing will ever close — far easier to place than a permanent hang.
func TestAwaitingATakenFuturePanics(t *testing.T) {
	slot, id := newFuture()
	close(slot.done)
	takeFuture(id)

	defer func() {
		if recover() == nil {
			t.Error("no panic for an id that was already awaited")
		}
	}()

	takeFuture(id)
}

// Started on many goroutines and collected on one, which is the shape futures_mu exists
// for, and the count coming back to zero is the leak check the comment on Future_Count
// describes.
func TestFuturesAreRaceFree(t *testing.T) {
	const started = 32
	ids := make(chan int64, started)

	var wg sync.WaitGroup

	for i := 0; i < started; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()

			slot, id := newFuture()
			close(slot.done)
			ids <- id
		}()
	}

	wg.Wait()
	close(ids)

	for id := range ids {
		if slot := takeFuture(id); slot == nil {
			t.Errorf("no slot for future %d", id)
		}
	}

	if count := Future_Count(); count != 0 {
		t.Errorf("count %d after every await, want 0", count)
	}
}

// Ffi_WaitAny is the export that collapses the per-operation await thread, so its whole
// contract is about *when* it returns and *how often* one id does. The timeout arguments are
// untyped constants on purpose: a _test.go may not import "C", so C.int can be passed but
// never named.
func TestWaitAnyReportsACompletedOperation(t *testing.T) {
	slot, id := newFuture()

	if got := Ffi_WaitAny(20); got != 0 {
		t.Errorf("WaitAny returned %d while the operation was still running, want 0", got)
	}

	go func() {
		time.Sleep(5 * time.Millisecond)
		readyFuture(slot)
	}()

	if got := Ffi_WaitAny(2000); got != id {
		t.Fatalf("WaitAny returned %d, want the completed %d", got, id)
	}

	// Reported exactly once. The slot is still there — only an await collects it — so a
	// second report would hand one operation to two collectors.
	if got := Ffi_WaitAny(20); got != 0 {
		t.Errorf("WaitAny returned %d a second time, want 0", got)
	}

	// And having been reported changes nothing about the await itself.
	if fut := takeFuture(id); fut != slot {
		t.Error("the awaited slot is not the one that completed")
	}
}

// The shape a real caller's drain loop has: many operations started, all of them collected
// from one thread. Every id comes back exactly once, and the count returns to zero.
func TestWaitAnyDrainsEveryOperation(t *testing.T) {
	const started = 32
	ids := map[int64]bool{}

	for i := 0; i < started; i++ {
		slot, id := newFuture()
		ids[id] = true
		go readyFuture(slot)
	}

	for len(ids) > 0 {
		id := Ffi_WaitAny(2000)

		if id == 0 {
			t.Fatalf("WaitAny timed out with %d operations left uncollected", len(ids))
		}
		if !ids[id] {
			t.Fatalf("WaitAny reported %d, which was not started here or is a repeat", id)
		}

		delete(ids, id)
		takeFuture(id)
	}

	if count := Future_Count(); count != 0 {
		t.Errorf("count %d after every operation was collected, want 0", count)
	}
}

// An operation freed after it completed but before it was reported. The slot is gone, so
// there is nothing to collect and nothing to report — handing the id out anyway would only
// panic in the caller's await.
func TestWaitAnySkipsAFreedOperation(t *testing.T) {
	slot, id := newFuture()
	readyFuture(slot)
	Future_Free(id)

	if got := Ffi_WaitAny(20); got != 0 {
		t.Errorf("WaitAny returned %d for a freed operation, want 0", got)
	}
}
`;

/**
 * The cgo half of the callback drain, which a `_test.go` may not contain.
 *
 * `drain` is a miniature of what the generated Java drain thread does: block in
 * `Callback_Next`, read the listener and the method ordinal out of the out-parameters, then
 * call the matching `_Args` accessor to collect the arguments and release the slot. Doing it
 * from Go is what lets the queue be exercised under `-race`.
 */
const callbackDriver = `package main

// #include <stdlib.h>
import "C"

import "unsafe"

type drained struct {
	listener int64
	method   int32
	name     string
	payload  []byte
}

// drain takes one invocation, or reports false when the timeout elapses.
func drain(timeoutMs int) (drained, bool) {
	var listener C.longlong
	var method C.int

	inv := Callback_Next(C.int(timeoutMs), &listener, &method)
	if inv == 0 {
		return drained{}, false
	}

	got := drained{listener: int64(listener), method: int32(method)}

	// Only OnBlob (ordinal 1) carries arguments worth reading back here; the others still
	// have to have their accessor called, because that is what releases the slot.
	switch got.method {
	case 1:
		var name *C.char
		var payload *C.char
		var length C.size_t

		Events_OnBlob_Args(inv, &name, &payload, &length)

		got.name = C.GoString(name)
		got.payload = C.GoBytes(unsafe.Pointer(payload), C.int(length))

		// The caller owns everything the accessor handed over, exactly as it owns a return
		// value — so the drain frees it with the same two functions a return would use.
		FreeString(name)
		FreeBytes(payload)
	case 4:
		Events_OnDone_Args(inv)
	default:
		panic("unexpected method ordinal")
	}

	return got, true
}

// The two-way half of the same miniature, split into its two legs so that a test can hold an
// invocation open between them — which is the state a fire-and-forget one never has. Quota
// (ordinal 6) is the shape carrying both an answer and an error, so one method covers the lot.

// collectQuota takes one Quota invocation and collects its arguments **without** answering it.
func collectQuota(timeoutMs int) (int64, int64, bool) {
	var listener C.longlong
	var method C.int

	inv := Callback_Next(C.int(timeoutMs), &listener, &method)
	if inv == 0 {
		return 0, 0, false
	}

	if int32(method) != 6 {
		panic("expected the Quota ordinal")
	}

	var bytes C.longlong
	Events_Quota_Args(inv, &bytes)

	return inv, int64(bytes), true
}

// answerQuota is the _Return leg. An empty failed means success, which is the NULL the error
// leg carries.
//
// The answer travels *inwards*, so everything passed here is the caller's own memory for the
// duration of the call — allocated and freed on this side, exactly as a downcall argument is,
// which is the whole of what docs/guide/memory-ownership.md already says about that
// direction.
func answerQuota(inv int64, value int32, failed string) {
	var cerr *C.char

	if failed != "" {
		cerr = C.CString(failed)
		defer C.free(unsafe.Pointer(cerr))
	}

	Events_Quota_Return(inv, C.int(value), cerr)
}

// respond is both legs at once, which is what one task on the generated Java answer pool does.
func respond(timeoutMs int, value int32, failed string) (int64, bool) {
	inv, bytes, ok := collectQuota(timeoutMs)
	if !ok {
		return 0, false
	}

	answerQuota(inv, value, failed)

	return bytes, true
}
`;

const callbacks = `package main

import (
	"bytes"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// The queue's own C surface, none of which any binding in this repository calls.
func TestCallbackQueue(t *testing.T) {
	if count := Callback_Count(); count != 0 {
		t.Fatalf("count %d before anything was posted, want 0", count)
	}

	listener := Callback_Register()
	events := &cbEvents{id: listener}

	// A payload with a NUL in the middle: the length companion is the only reason it
	// survives, and strlen would truncate it at the second byte.
	blob := []byte{1, 0, 2}
	events.OnBlob("a.bin", blob)

	if count := Callback_Count(); count != 1 {
		t.Errorf("count %d with one posted, want 1", count)
	}

	got, ok := drain(1000)
	if !ok {
		t.Fatal("nothing drained")
	}
	if got.listener != listener {
		t.Errorf("listener %d, want %d", got.listener, listener)
	}
	if got.method != 1 {
		t.Errorf("method ordinal %d, want 1 for OnBlob", got.method)
	}
	if got.name != "a.bin" {
		t.Errorf("name %q, want %q", got.name, "a.bin")
	}
	if !bytes.Equal(got.payload, blob) {
		t.Errorf("payload %v, want %v", got.payload, blob)
	}

	// Collecting the arguments is what releases the slot, so the count is back to zero
	// without anything else being called.
	if count := Callback_Count(); count != 0 {
		t.Errorf("count %d after the accessor ran, want 0", count)
	}

	Callback_Unregister(listener, 1000)
}

// An invocation id is good for exactly one collection. The second panics rather than
// handing back a zero value — the same policy takeFuture applies to a taken future.
func TestCollectingTwicePanics(t *testing.T) {
	listener := Callback_Register()
	defer Callback_Unregister(listener, 1000)

	(&cbEvents{id: listener}).OnDone()

	if _, ok := drain(1000); !ok {
		t.Fatal("nothing drained")
	}

	defer func() {
		if recover() == nil {
			t.Error("no panic for an invocation that was already collected")
		}
	}()

	takeCallback(1 << 40)
}

// Posting to a listener that is no longer registered is *dropped*, not a panic. A
// registration closing while the implementation is mid-emit is an ordinary race, and there
// is nobody left to deliver to — taking the process for it would be wrong.
func TestPostingToAClosedListenerIsDropped(t *testing.T) {
	listener := Callback_Register()
	Callback_Unregister(listener, 1000)

	(&cbEvents{id: listener}).OnDone()

	if count := Callback_Count(); count != 0 {
		t.Errorf("count %d after posting to a closed listener, want 0", count)
	}
}

// Unregistering waits for what was already posted, and that wait is the whole reason a
// caller can emit through a listener and close it on the next line. Without it the tail of
// the call's own callbacks is discarded — silently, because a dropped invocation looks
// exactly like one that was never made. It is the first thing a caller writes, and it was
// broken until ffm-build ran a @scoped overload through the real boundary.
func TestUnregisterWaitsForWhatWasPosted(t *testing.T) {
	listener := Callback_Register()

	(&cbEvents{id: listener}).OnDone()

	// Nothing is draining yet, so the wait has to time out rather than lie about it.
	if drained := int(Callback_Unregister(listener, 20)); drained != 0 {
		t.Errorf("reported drained %d with one still posted, want 0", drained)
	}

	// Collect it, and a second unregister has nothing left to wait for.
	if _, ok := drain(1000); !ok {
		t.Fatal("nothing drained")
	}
	if drained := int(Callback_Unregister(listener, 1000)); drained != 1 {
		t.Errorf("reported drained %d with nothing posted, want 1", drained)
	}
}

// The shape a scoped registration actually has: post, then close while a consumer is
// running. The close must return only once the consumer has taken it.
func TestUnregisterReturnsOnceTheConsumerCatchesUp(t *testing.T) {
	listener := Callback_Register()

	for i := 0; i < 8; i++ {
		(&cbEvents{id: listener}).OnDone()
	}

	taken := make(chan int, 1)

	go func() {
		count := 0
		for {
			if _, ok := drain(2000); !ok {
				break
			}
			count++
			if count == 8 {
				break
			}
		}
		taken <- count
	}()

	if drained := int(Callback_Unregister(listener, 5000)); drained != 1 {
		t.Fatalf("reported drained %d, want 1", drained)
	}

	if count := <-taken; count != 8 {
		t.Errorf("consumer took %d invocations, want 8", count)
	}
}

// Many producers, one consumer — which is the shape callbacks_mu exists for, and the shape
// the real thing has: the implementation calls the listener from whatever goroutine it is
// on, and the caller drains on one thread of its own.
func TestCallbackQueueIsRaceFree(t *testing.T) {
	const posted = 64

	listener := Callback_Register()
	defer Callback_Unregister(listener, 1000)

	var wg sync.WaitGroup

	for i := 0; i < posted; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			(&cbEvents{id: listener}).OnDone()
		}()
	}

	wg.Wait()

	for i := 0; i < posted; i++ {
		if _, ok := drain(1000); !ok {
			t.Fatalf("only %d of %d invocations drained", i, posted)
		}
	}

	if count := Callback_Count(); count != 0 {
		t.Errorf("count %d after draining every invocation, want 0", count)
	}
}

// A two-way callback: the emitting goroutine parks until the answer arrives. The whole round
// trip, from the proxy's point of view, which is the implementation's point of view.
func TestTwoWayCallbackReturnsTheAnswer(t *testing.T) {
	listener := Callback_Register()
	defer Callback_Unregister(listener, 1000)

	type result struct {
		value int32
		err   error
	}

	got := make(chan result, 1)

	// On another goroutine, because this one has to be the consumer: the whole point is that
	// the poster blocks, so a single-goroutine version of this test would deadlock — which is
	// the same reason the Java binding needs a thread other than the drain thread.
	go func() {
		value, err := (&cbEvents{id: listener}).Quota(4096)
		got <- result{value, err}
	}()

	asked, ok := respond(2000, 42, "")
	if !ok {
		t.Fatal("nothing to respond to")
	}
	if asked != 4096 {
		t.Errorf("the listener was asked about %d bytes, want 4096", asked)
	}

	answer := <-got
	if answer.err != nil {
		t.Errorf("err %v, want nil", answer.err)
	}
	if answer.value != 42 {
		t.Errorf("answer %d, want 42", answer.value)
	}
}

// The error leg. A listener that fails is not a boundary violation — it is the answer, and
// @throws is where it goes.
func TestTwoWayCallbackReturnsTheError(t *testing.T) {
	listener := Callback_Register()
	defer Callback_Unregister(listener, 1000)

	got := make(chan error, 1)

	go func() {
		_, err := (&cbEvents{id: listener}).Quota(1)
		got <- err
	}()

	if _, ok := respond(2000, 0, "the listener objected"); !ok {
		t.Fatal("nothing to respond to")
	}

	if err := <-got; err == nil || err.Error() != "the listener objected" {
		t.Errorf("err %v, want \\"the listener objected\\"", err)
	}
}

// Collecting the arguments ends a fire-and-forget invocation and only *half* of a two-way one:
// the goroutine is still parked, so the count has to stay up until the answer arrives. This is
// what makes Callback_Unregister's drain wait cover the whole round trip rather than its
// outbound leg alone.
func TestATwoWayInvocationIsPendingUntilAnswered(t *testing.T) {
	listener := Callback_Register()
	defer Callback_Unregister(listener, 1000)

	parked := make(chan struct{})

	go func() {
		(&cbEvents{id: listener}).Quota(7)
		close(parked)
	}()

	inv, _, ok := collectQuota(2000)
	if !ok {
		t.Fatal("nothing to collect")
	}

	// The arguments have been collected and the slot is still live, which is exactly the
	// difference from a fire-and-forget invocation.
	if count := Callback_Count(); count != 1 {
		t.Errorf("count %d after collecting a two-way invocation's arguments, want 1", count)
	}

	// And the listener cannot be drained out from under the parked goroutine.
	if drained := int(Callback_Unregister(listener, 20)); drained != 0 {
		t.Errorf("reported drained %d with an answer outstanding, want 0", drained)
	}

	answerQuota(inv, 0, "")
	<-parked

	if count := Callback_Count(); count != 0 {
		t.Errorf("count %d after the answer arrived, want 0", count)
	}
}

// Answering twice panics, the policy takeCallback and takeFuture already apply: the
// caller-side wrapper is what guarantees one _Return per invocation, so a second is a boundary
// violation rather than a race.
func TestAnsweringTwicePanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("no panic for a two-way callback answered twice")
		}
	}()

	returnCallback(1<<40, callbackAnswer{})
}

// Posting a two-way callback to a listener nobody registered is refused outright rather than
// parking the goroutine forever — there is no answer to be had, and the proxy turns the
// refusal into the error its @throws declared.
func TestATwoWayPostToAClosedListenerDoesNotPark(t *testing.T) {
	listener := Callback_Register()
	Callback_Unregister(listener, 1000)

	// No goroutine and no consumer: if this parked, the test would time out rather than fail.
	_, err := (&cbEvents{id: listener}).Quota(1)

	if err == nil {
		t.Fatal("a two-way post to a closed listener reported no error")
	}
	if !strings.Contains(err.Error(), "was not delivered") {
		t.Errorf("err %v, want one saying the callback was not delivered", err)
	}
}

// Shutdown releases every goroutine parked on an answer. Without it they would wait forever on
// a channel nothing is left to send to — the queue is gone, and so is the caller that would
// have answered. Ahead of TestShutdownUnblocksTheDrain, which is the point of no return.
func TestShutdownReleasesAParkedAnswer(t *testing.T) {
	listener := Callback_Register()

	got := make(chan error, 1)

	go func() {
		_, err := (&cbEvents{id: listener}).Quota(1)
		got <- err
	}()

	// Parked, not merely queued: wait until the invocation is actually pending.
	for Callback_Count() == 0 {
		runtime.Gosched()
	}

	Callback_Shutdown()

	select {
	case err := <-got:
		if err == nil {
			t.Error("a released answer reported no error")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("shutdown left a goroutine parked on an answer")
	}
}

// Shutdown is what lets a caller's drain loop end: every blocked Callback_Next returns 0
// and stays that way, so a daemon thread parked in it comes back rather than being killed
// mid-call. Last, because there is no way back from it.
func TestShutdownUnblocksTheDrain(t *testing.T) {
	Callback_Shutdown()

	if _, ok := drain(60_000); ok {
		t.Error("drained something after shutdown")
	}

	// Idempotent: a second call must not close the same channel twice.
	Callback_Shutdown()
}
`;

// `package main` is the generated wrapper's own package, so the helpers are in scope.
const roundTrip = `package main

import "testing"

func TestStringRoundTrip(t *testing.T) {
	in := []string{"a", "", "cc", "ddd"}
	out := GoMapSlice(CMapSlice(in, CElemString), len(in), GoElemString)
	if len(out) != len(in) {
		t.Fatalf("length %d, want %d", len(out), len(in))
	}
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %q, want %q", i, out[i], in[i])
		}
	}
}

func TestFloat64RoundTrip(t *testing.T) {
	in := []float64{0, -1.5, 3.25}
	out := GoMapSlice(CMapSlice(in, CElemFloat64), len(in), GoElemFloat64)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

// Above 2^53, i.e. the range that is the whole point of int64 over float64.
func TestInt64RoundTrip(t *testing.T) {
	in := []int64{0, -9007199254740993, 42}
	out := GoMapSlice(CMapSlice(in, CElemInt64), len(in), GoElemInt64)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

func TestBoolRoundTrip(t *testing.T) {
	in := []bool{true, false, true}
	out := GoMapSlice(CMapSlice(in, CElemBool), len(in), GoElemBool)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

// The empty case is a nil pointer rather than a zero-length allocation, so a caller
// reading it back has to rely on the length rather than on the pointer.
func TestEmptySliceIsNil(t *testing.T) {
	if CMapSlice([]string{}, CElemString) != nil {
		t.Error("want nil for an empty slice")
	}
}
`;
