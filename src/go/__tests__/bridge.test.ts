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

  // A `@singleton` method returning a `@handle` type is the factory: it appends to the
  // table and hands back the index, not the object.
  it("should return an int64 index from the factory", () => {
    expect(code).toContain("func Stores_Open(cfg C.StoreCfg) int64");
    expect(code).toContain(
      "store_handles = append(store_handles, stores.Open(GoStoreCfg(&cfg)))",
    );
    expect(code).toContain("return int64(len(store_handles) - 1)");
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
    expect(code).toContain("stores.Close(store_handles[handle])");
    expect(code).toContain("store_handles[handle] = nil");
  });

  it("should initialize every singleton in InitLibrary from clib.NewInit()", () => {
    expect(code).toContain("var stores api.Stores");
    expect(code).toContain("var init cInit = clib.NewInit()");
    expect(code).toContain("stores = init.Stores()");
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
    code.match(new RegExp(`func ${fn}\\([^)]*\\)[^{]*{\\s*(.*)`))?.[1].trim();
  const signatureOf = (fn: string) =>
    code.match(new RegExp(`func ${fn}\\(([^)]*)\\)`))?.[1];

  it("should replay the whole navigation chain from the handle", () => {
    expect(chainOf("BlobReader_Path")).toBe(
      "folded := store_handles[handle].BlobReader(C.GoString(basePath))",
    );
    expect(chainOf("ReadOnlyBlob_Exists")).toBe(
      "folded := store_handles[handle].BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))",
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
      "folded := store_handles[handle].BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))",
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

  // Pins the documented failure mode rather than leaving it unspecified. The chain was
  // never recorded, so the body references a `folded` that is never assigned and the
  // signature has neither the handle nor the chain's `basePath` — the emitted package
  // does not compile. Compare `BlobReader_Path` in the fixture above, which gets
  // `(handle int64, basePath *C.char)` and a `folded := …` line.
  it("should emit an unassigned `folded` and drop the chain parameters", () => {
    expect(code).toContain("func Peek_Value() *C.char");
    expect(code).toContain("return C.CString(folded.Value())");
    expect(code).not.toContain("folded :=");
  });
});
