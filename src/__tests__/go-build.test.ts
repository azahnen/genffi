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
// not @throws — so the wrapper panics rather than calling the method with a zero value.
func TestExecutePanicsOnUndecodableBytes(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("no panic for a payload that is not a Command")
		}
	}()

	callExecute([]byte(\`{"kind":"NoSuchCommand"}\`))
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
)

// Future_Poll, Future_Free and Future_Count are the registry's own C surface: emitted
// once, derived from no method, and bound by no consumer in this repository — the Java
// binding blocks in _Await instead. So nothing called them until this test.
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
