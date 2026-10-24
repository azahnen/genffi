import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateCgoWrapper } from "../cgo.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) => `src/go/__tests__/${name}.fixtures.ts`;

const wrap = (name: string) =>
  generateCgoWrapper(
    name,
    generateApi(fixture(name)),
    "test",
    "api",
    "example.com/mod",
    [],
  ).files[0].content;

describe("@handle lifecycle", () => {
  const code = wrap("fold");
  const signatureOf = (fn: string) =>
    code.match(new RegExp(`func ${fn}\\(([^)]*)\\)`))?.[1];

  it("should declare a handle table for the tagged interface", () => {
    expect(code).toContain("var store_handles []api.Store");
  });

  // A `@singleton` method returning a `@handle` type is the factory: it registers the
  // object and hands back the index, not the object.
  it("should return an int64 index from the factory", () => {
    expect(code).toContain("func Stores_Open(cfg C.StoreCfg) int64");
    expect(code).toContain(
      "return addStoreHandle(stores.Open(GoStoreCfg(&cfg)))",
    );
  });

  // Every table access goes through an accessor holding `handles_mu`, because the slice
  // header is rewritten by an append that outgrows the backing array — a data race for
  // any concurrent reader, and concurrent readers are the normal case once an async
  // `_Await` can register a handle from a goroutine.
  it("should guard every handle table access with the shared lock", () => {
    expect(code).toContain("var handles_mu sync.RWMutex");
    expect(code).toContain('import "sync"');

    for (const accessor of [
      "func getStoreHandle(handle int64) api.Store {",
      "func addStoreHandle(value api.Store) int64 {",
      "func clearStoreHandle(handle int64) {",
    ]) {
      expect(code).toContain(accessor);
    }

    // Nothing outside the accessors touches the table directly.
    const direct = code.matchAll(/store_handles\[/g);
    expect([...direct]).toHaveLength(2); // the read in `get`, the nil in `clear`
  });

  it("should take the handle as the first parameter of every method on it", () => {
    expect(signatureOf("Store_BlobReader")).toBeUndefined(); // a producer, not exported
    expect(signatureOf("BlobReader_Path")).toMatch(/^handle int64,/);
  });

  // The closer is recognized *structurally* — one parameter whose type is a `@handle`
  // interface, returning void — not by its name. It takes the index instead of the
  // object and nils the slot.
  it("should recognize a structural closer and free the slot", () => {
    expect(signatureOf("Stores_Close")).toBe("handle int64");
    expect(code).toContain("stores.Close(getStoreHandle(handle))");
    expect(code).toContain("clearStoreHandle(handle)");
  });

  it("should initialize every singleton in InitLibrary from clib.NewInit()", () => {
    expect(code).toContain("var stores api.Stores");
    expect(code).toContain("var init cInit = clib.NewInit()");
    expect(code).toContain("stores = init.Stores()");
  });

  // `NewInit` is a name in the *consumer's* code, so it was an unstated requirement on
  // every project until `go.cgo.factory` (#18). Only the function name is configurable —
  // the `clib.` qualifier is the package genffi put the wrapper next to.
  it("should call the configured factory instead", () => {
    const custom = generateCgoWrapper(
      "fold",
      generateApi(fixture("fold")),
      "test",
      "api",
      "example.com/mod",
      [],
      {},
      undefined,
      "Bootstrap",
    ).files[0].content;

    expect(custom).toContain("var init cInit = clib.Bootstrap()");
    expect(custom).not.toContain("NewInit");
  });
});

// A panic that reaches the caller ends the host process, so no export that runs
// implementation code lets one through. The registries and Free* exports are genffi's own and
// stay bare.
describe("the recover guard", () => {
  const exports = wrap("fold")
    .split("//export ")
    .slice(1)
    .map((e) => e.split("\n"))
    .map(([name, signature, first]) => ({
      name,
      signature,
      first: first.trim(),
    }))
    .filter((e) => !/^(Free|Future_|Ffi_|Callback_)/.test(e.name));

  it("should open every export that runs implementation code", () => {
    expect(exports.length).toBeGreaterThan(10);
    for (const e of exports) {
      expect(e.first).toMatch(/^defer recoverExport(Err)?\(/);
    }
  });

  it("should report through cerr when the export has one", () => {
    for (const e of exports) {
      expect(e.first).toBe(
        e.signature.includes("cerr **C.char")
          ? `defer recoverExportErr("${e.name}", cerr)`
          : `defer recoverExport("${e.name}")`,
      );
    }
  });
});

describe("@throws and @optional out-parameters", () => {
  const code = wrap("fold");
  const bodyOf = (fn: string) =>
    code.split(`func ${fn}(`)[1]?.split("\n\t}")[0];

  it("should append cerr for @throws and cok for @optional", () => {
    expect(code).toContain("cerr **C.char");
    expect(code).toContain("cok *C.short");
  });

  // `clen` (for a length-carrying return), then `cok`, then `cerr`. `ReadOnlyBlob.get`
  // is `@optional` and returns `Uint8Array`, so it exercises the first two together.
  it("should order the out-parameters clen, cok, cerr", () => {
    expect(code).toMatch(
      /func ReadOnlyBlob_Get\([^)]*, clen \*C\.size_t, cok \*C\.short\)/,
    );
  });

  // Both branches. Writing only the `1` made an absent value indistinguishable from a
  // caller variable that happened to be non-zero, so the contract had to require
  // zero-initialization (#51) — this is what removed the requirement.
  it("should write *cok on both branches", () => {
    expect(bodyOf("ReadOnlyBlob_Size")).toContain(
      "if ok { *cok = 1 } else { *cok = 0 }",
    );
  });

  it("should write *cerr only when the error is non-nil", () => {
    expect(bodyOf("WritableBlob_Put")).toContain(
      "if err != nil { *cerr = C.CString(err.Error()) }",
    );
  });
});

describe("multi-level @fold", () => {
  const code = wrap("fold");
  // the chain replayed at the top of each exported function
  const chainOf = (fn: string) =>
    code
      .match(
        new RegExp(
          `func ${fn}\\([^)]*\\)[^{]*{\\s*(?:defer recoverExport[^\\n]*\\s*)?(.*)`,
        ),
      )?.[1]
      .trim();
  const signatureOf = (fn: string) =>
    code.match(new RegExp(`func ${fn}\\(([^)]*)\\)`))?.[1];

  it("should replay the whole navigation chain from the handle", () => {
    expect(chainOf("BlobReader_Path")).toBe(
      "folded := getStoreHandle(handle).BlobReader(C.GoString(basePath))",
    );
    expect(chainOf("ReadOnlyBlob_Exists")).toBe(
      "folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))",
    );
  });

  // R2: each level contributes its own parameters, in chain order, ahead of the
  // method's. This is why a name repeated down the chain would emit invalid Go.
  it("should concatenate the chain's parameters in order", () => {
    expect(signatureOf("BlobReader_Path")).toBe(
      "handle int64, basePath *C.char",
    );
    expect(signatureOf("ReadOnlyBlob_Exists")).toBe(
      "handle int64, basePath *C.char, path *C.char",
    );
  });

  // R3: `BlobWriter extends BlobReader` re-emits `readOnlyBlob`, so `ReadOnlyBlob` has
  // two producers. The first in declaration order wins. Asserted explicitly rather than
  // left to the snapshot, because the whole point is that this used to invert silently
  // — every ReadOnlyBlob accessor reached it through BlobWriter, and the read-only path
  // did not exist at the C boundary at all.
  it("should reach a two-producer fold through the first producer declared", () => {
    for (const fn of ["Exists", "Size", "Get"]) {
      expect(chainOf(`ReadOnlyBlob_${fn}`)).toContain(".BlobReader(");
      expect(chainOf(`ReadOnlyBlob_${fn}`)).not.toContain(".BlobWriter(");
    }
  });

  it("should still reach a single-producer fold through its own producer", () => {
    expect(chainOf("WritableBlob_Put")).toBe(
      "folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))",
    );
  });

  // A producer method is not itself exported: it has no C-representable return value,
  // it only contributes a link in the chain.
  it("should not export the producer methods", () => {
    expect(code).not.toContain("//export Store_BlobReader");
    expect(code).not.toContain("//export BlobReader_ReadOnlyBlob");
  });

  it("should carry @throws and @optional out-parameters down a folded chain", () => {
    expect(signatureOf("BlobReader_SyncBlobsToFs")).toBe(
      "handle int64, basePath *C.char, path *C.char, cerr **C.char",
    );
    expect(signatureOf("ReadOnlyBlob_Size")).toBe(
      "handle int64, basePath *C.char, path *C.char, cok *C.short",
    );
  });

  it("should match the snapshot", () => {
    expect(code).toMatchSnapshot();
  });
});

describe("@fold declared before its producer", () => {
  const code = wrap("fold-order");

  // Declaration order used to decide this: the chain was read before it was recorded, so
  // the body referenced an unassigned `folded` and the signature had neither the handle
  // nor the chain's `basePath` (#50). `foldOrder` walks producers first, so the output is
  // now identical to the correctly-ordered fixture's.
  it("should record the chain anyway and take the chain parameters", () => {
    expect(code).toContain("func Peek_Value(handle int64, basePath *C.char)");
    expect(code).toContain(
      "folded := getStoreHandle(handle).Peek(C.GoString(basePath))",
    );
  });

  // The invariant behind the fix, stated so it holds for any shape and not just this
  // one: a function that navigates through `folded` has to assign it first.
  it("should never use `folded` in a body that does not assign it", () => {
    for (const fn of code.split("//export ").slice(1)) {
      if (fn.includes("folded.")) {
        expect(fn, fn.split("\n")[0]).toContain("folded :=");
      }
    }
  });
});

describe("async methods", () => {
  const code = generateCgoWrapper(
    "async",
    generateApi("src/common/__tests__/async.fixtures.ts"),
    "test",
    "api",
    "example.com/mod",
    [],
  ).files[0].content;

  const bodyOf = (fn: string) =>
    code.split(`func ${fn}(`)[1]?.split("\n\t}")[0];

  it("should split one method into a _Start and an _Await", () => {
    expect(code).toContain("//export Store_Resolve_Start");
    expect(code).toContain("//export Store_Resolve_Await");
    expect(code).not.toContain("//export Store_Resolve\n");
  });

  it("should return the id from _Start without waiting", () => {
    expect(code).toContain(
      "func Store_Resolve_Start(handle int64, path *C.char) int64",
    );
    expect(bodyOf("Store_Resolve_Start")).toContain(
      "fut, future := newFuture()",
    );
    expect(bodyOf("Store_Resolve_Start")).toContain("return future");
  });

  // The single most important property of the whole design: every C→Go conversion is an
  // *argument* to the `go` statement, which the Go spec evaluates in the calling
  // goroutine. So the library still copies what it needs during the call and retains
  // nothing, and the caller's memory contract survives async completely unchanged.
  // Capture them instead and the goroutine reads pointers the caller has already freed.
  it("should marshal every argument before the goroutine starts", () => {
    const body = bodyOf("BlobReader_Get_Start");

    expect(body).toContain("go func(recv api.BlobReader, name string) {");
    expect(body).toContain("}(folded, C.GoString(name))");

    // The conversion appears in the argument list and nowhere inside the goroutine.
    const goroutine = body?.split("go func(")[1]?.split("\n  }(")[0];
    expect(goroutine).toContain("recv.Get(name)");
    expect(goroutine).not.toContain("C.GoString");
  });

  // A `@fold` is documented as cheap to re-derive, and a `@handle` is a lock plus a slice
  // index, so resolving the receiver stays on the calling thread and only the method call
  // moves off it. That is also what lets the async path reuse the sync chain expression.
  it("should resolve the receiver chain synchronously in _Start", () => {
    expect(bodyOf("ReadOnlyBlob_Size_Start")).toContain(
      "folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).Blob(C.GoString(name))",
    );
    expect(bodyOf("ReadOnlyBlob_Size_Await")).not.toContain("getStoreHandle");
  });

  // Deferred, and deferred first, so it runs last: after the payload is written, and after
  // a recovered panic has left the slot however it leaves it.
  it("should publish the future after writing the payload", () => {
    const goroutine = bodyOf("Store_Resolve_Start")?.split("go func(")[1];
    const ready = goroutine?.indexOf("defer readyFuture(fut)") ?? -1;
    const recovered = goroutine?.indexOf("recover()") ?? -1;

    expect(ready).toBeGreaterThan(-1);
    expect(recovered).toBeGreaterThan(ready);
    expect(goroutine?.match(/readyFuture\(fut\)/g)).toHaveLength(1);
  });

  // A panic here would end the host process, so it completes the future instead.
  it("should swallow a panic when the method does not throw", () => {
    expect(bodyOf("Store_Resolve_Start")).toContain(
      "defer func() { recover() }()",
    );
  });

  it("should report a panic as the error when the method throws", () => {
    expect(bodyOf("BlobReader_Get_Start")).toContain(
      'if rec := recover(); rec != nil { fut.err = fmt.Errorf("panic: %v", rec) }',
    );
  });

  it("should put every out-parameter on _Await, and none on _Start", () => {
    expect(code).toContain(
      "func BlobReader_Get_Start(handle int64, basePath *C.char, name *C.char) int64",
    );
    expect(code).toContain(
      "func BlobReader_Get_Await(future int64, clen *C.size_t, cerr **C.char) *C.char",
    );
    expect(code).toContain(
      "func ReadOnlyBlob_Checksum_Await(future int64, cok *C.short, cerr **C.char) *C.char",
    );
  });

  it("should restate the result type when taking it back out of the any", () => {
    expect(bodyOf("BlobReader_Get_Await")).toContain(
      "result, _ := fut.result.([]byte)",
    );
    expect(bodyOf("Store_Count_Await")).toContain(
      "result, _ := fut.result.(int32)",
    );
    expect(bodyOf("Store_Config_Await")).toContain(
      "result, _ := fut.result.(api.StoreCfg)",
    );
  });

  it("should write cok and cerr from the slot, on the same branches as the sync path", () => {
    expect(bodyOf("BlobReader_Etag_Await")).toContain(
      "if fut.ok { *cok = 1 } else { *cok = 0 }",
    );
    expect(bodyOf("BlobReader_Get_Await")).toContain(
      "if fut.err != nil { *cerr = C.CString(fut.err.Error()) }",
    );
  });

  it("should register an async factory's handle on the awaiting side", () => {
    expect(bodyOf("Stores_Open_Await")).toContain(
      "return addStoreHandle(result)",
    );
    expect(bodyOf("Stores_Open_Start")).not.toContain("addStoreHandle");
  });

  it("should give an async void method an _Await that returns nothing", () => {
    expect(code).toContain("func Store_Flush_Await(future int64)  {");
    expect(bodyOf("Store_Flush_Await")).not.toContain("fut.result");
  });

  it("should publish every completed operation through readyFuture", () => {
    expect(bodyOf("Store_Flush_Start")).toContain("readyFuture(fut)");
    // The close alone is invisible to a caller parked in Ffi_WaitAny, so no goroutine may
    // still be doing it itself — including the already-failed future a model parameter that
    // does not decode hands back.
    expect(code).not.toContain("close(fut.done)");
  });

  it("should emit the future registry once, with its generic surface", () => {
    expect(code).toContain("type futureSlot struct {");
    expect(code).toContain("//export Future_Poll");
    expect(code).toContain("//export Future_Free");
    expect(code).toContain("//export Future_Count");
    expect(code).toContain("//export Ffi_WaitAny");
    expect(code.match(/type futureSlot struct/g)).toHaveLength(1);
  });

  it("should not emit the future registry for a synchronous api", () => {
    expect(wrap("fold")).not.toContain("type futureSlot struct");
  });

  it("should match the snapshot", () => {
    expect(code).toMatchSnapshot();
  });
});
