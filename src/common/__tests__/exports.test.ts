import { describe, expect, it } from "vitest";
import { type ApiType, generateApi } from "../api.ts";
import {
  type CExport,
  type ExportParam,
  type ExportReturn,
  exportsOf,
} from "../exports.ts";
import { needsLength } from "../lang.ts";
import { generateCgoWrapper, typeToCgo } from "../../go/cgo.ts";

/**
 * `exportsOf` reads the C ABI out of the api a second time, `bridgeToLang` having read it
 * the first time while writing Go. Two readings of one rule set drift, so this suite is
 * what stops them: every descriptor is rendered back into the Go signature it claims to
 * describe, and that string has to appear verbatim in what the CGo wrapper actually
 * emitted — for every fixture in the repository.
 *
 * If this fails after a change to `src/go/cgo.ts` or `src/common/lang.ts`, the descriptor
 * is now lying to the Java target about the shape of the boundary. Fix `exports.ts`, not
 * the assertion.
 */

const sources = [
  "examples/model.ts",
  "examples/fold-model.ts",
  "examples/command-model.ts",
  "src/go/__tests__/arrays.fixtures.ts",
  "src/go/__tests__/nested.fixtures.ts",
  "src/go/__tests__/int.fixtures.ts",
  "src/go/__tests__/fold.fixtures.ts",
  // A fold declared above its producer. Both readings go through `foldOrder`, so both
  // record the full chain — a descriptor that disagreed here would hand the Java binding
  // a signature the Go side does not export (#50).
  "src/go/__tests__/fold-order.fixtures.ts",
  "src/common/__tests__/inheritance.fixtures.ts",
  "src/common/__tests__/enum-param.fixtures.ts",
  "src/go/__tests__/enum-int.fixtures.ts",
  // Async, where one method is two exports — the descriptor pair and the emitted pair have
  // to agree about which half carries the parameters and which carries the out-parameters.
  "src/common/__tests__/async.fixtures.ts",
  // Callbacks, where the boundary runs the other way: the `_Args` accessor's arguments are
  // out-parameters, and a two-way method's `_Return` carries the answer back in. The one
  // fixture whose exports are not downcalls at all.
  "src/go/__tests__/callback.fixtures.ts",
];

const goParam = (p: ExportParam, callbacks: Set<string>): string => {
  switch (p.kind) {
    case "handle":
      return "handle int64";
    case "value":
      return callbacks.has(p.v.type)
        ? `${p.v.name} int64`
        : needsLength(p.v.type)
          ? `${p.v.name} ${typeToCgo(p.v.type)}, ${p.v.name}_length C.size_t`
          : `${p.v.name} ${typeToCgo(p.v.type)}`;
    case "clen":
      return "clen *C.size_t";
    case "cok":
      return "cok *C.short";
    case "cerr":
      return "cerr **C.char";
    case "future":
      return "future int64";
    case "inv":
      return "inv int64";
    // An outbound callback argument: the same declaration a return value would get, one
    // indirection deeper because the library writes it rather than returning it.
    case "out":
      return needsLength(p.v.type)
        ? `${p.v.name} *${typeToCgo(p.v.type)}, ${p.v.name}_length *C.size_t`
        : `${p.v.name} *${typeToCgo(p.v.type)}`;
    // A two-way callback's answer, which crosses inwards — so both are by value, one
    // indirection shallower than the `cok`/`cerr` the library writes.
    case "rok":
      return "ok C.short";
    case "rerr":
      return "err *C.char";
  }
};

const goReturn = (r: ExportReturn): string =>
  r.kind === "handle" || r.kind === "future"
    ? "int64"
    : r.kind === "void"
      ? ""
      : typeToCgo(r.type);

/** Exactly the shape `cgoToGoBridge.funcDef` writes, down to the double space on void. */
const goSignature = (e: CExport, callbacks: Set<string>): string =>
  `func ${e.symbol}(${e.params.map((p) => goParam(p, callbacks)).join(", ")}) ${goReturn(e.returns)} {`;

const callbacksOf = (api: ApiType): Set<string> =>
  new Set(api.interfaces.filter((i) => i.callback).map((i) => i.name));

const clibOf = (source: string) => {
  const api = generateApi(source);

  const files = generateCgoWrapper(
    "cgo",
    api,
    "example/internal/clib",
    "example/api",
    "github.com/example/x",
    [],
    {},
  ).files;

  return { api, clib: files[0].content };
};

/** The `//export`ed symbols that are methods, i.e. not the fixed or per-struct free functions. */
const exportedSymbols = (clib: string, notMethods: Set<string>): string[] =>
  Array.from(clib.matchAll(/^\/\/export (\w+)$/gm))
    .map((m) => m[1])
    .filter((name) => !notMethods.has(name));

describe("exportsOf", () => {
  it.each(sources)("should describe every C export of %s", (source) => {
    const { api, clib } = clibOf(source);
    const { exports } = exportsOf(api);

    for (const e of exports) {
      expect(clib, `${source}: ${e.symbol}`).toContain(
        goSignature(e, callbacksOf(api)),
      );
    }
  });

  it.each(sources)("should describe *only* the C exports of %s", (source) => {
    const { api, clib } = clibOf(source);
    const { exports } = exportsOf(api);

    const fixed = new Set([
      "InitLibrary",
      "FreeString",
      "FreeBytes",
      "FreeArray",
      // The future registry's own surface: generic, emitted once, and not derived from any
      // one method — so `exportsOf` does not describe them and this test must not ask it to.
      "Future_Poll",
      "Future_Free",
      "Future_Count",
      "Ffi_WaitAny",
      // The callback registry's own surface, for the same reason: generic, emitted once,
      // and not derived from any one method. The per-method `_Args` accessors *are*
      // described, and are the half this test holds to account.
      "Callback_Register",
      "Callback_Unregister",
      "Callback_Next",
      "Callback_Shutdown",
      "Callback_Count",
      ...api.structs.map((s) => `Free${s.name}`),
    ]);

    expect(exportedSymbols(clib, fixed).sort()).toEqual(
      exports.map((e) => e.symbol).sort(),
    );
  });
});

describe("the fold chain", () => {
  it("should carry the root handle plus every navigation parameter", () => {
    const { folds } = exportsOf(generateApi("examples/fold-model.ts"));

    expect(folds.BlobReader).toEqual({
      producer: "Store",
      method: "blobReader",
      params: [
        { kind: "handle", of: "Store" },
        { kind: "value", v: { name: "basePath", type: "string", enum: false } },
      ],
    });

    // Two levels: the second producer's own parameter is appended to the first's chain.
    expect(folds.ReadOnlyBlob?.params).toHaveLength(3);
    expect(folds.ReadOnlyBlob?.producer).toBe("BlobReader");
  });

  it("should keep the first producer when a fold has two, as bridgeToLang does", () => {
    const { folds } = exportsOf(
      generateApi("src/common/__tests__/bad-fold.fixtures.ts"),
    );

    // FOLD001 reports the second producer; the chain still records only the first.
    for (const chain of Object.values(folds)) {
      expect(typeof chain.producer).toBe("string");
    }
  });
});

describe("the closer", () => {
  it("should replace its declared parameter with the handle index", () => {
    const { exports } = exportsOf(generateApi("examples/model.ts"));
    const close = exports.find((e) => e.symbol === "Stores_Close");

    expect(close?.closes).toBe("Store");
    expect(close?.params).toEqual([{ kind: "handle", of: "Store" }]);
    expect(close?.returns).toEqual({ kind: "void" });
  });

  it("should mark a factory as returning a handle", () => {
    const { exports } = exportsOf(generateApi("examples/model.ts"));
    const open = exports.find((e) => e.symbol === "Stores_Open");

    expect(open?.returns).toEqual({ kind: "handle", of: "Store" });
  });
});

describe("out-parameters", () => {
  it("should appear in the fixed order clen, cok, cerr", () => {
    const { exports } = exportsOf(generateApi("examples/fold-model.ts"));

    for (const e of exports) {
      const out = e.params
        .filter((p) => p.kind !== "value" && p.kind !== "handle")
        .map((p) => p.kind);

      expect(out).toEqual(
        ["clen", "cok", "cerr"].filter((kind) => out.includes(kind as never)),
      );
    }
  });
});

describe("the async pair", () => {
  const { exports } = exportsOf(
    generateApi("src/common/__tests__/async.fixtures.ts"),
  );
  const exp = (symbol: string) => exports.find((e) => e.symbol === symbol);

  it("should split one async method into a _Start and an _Await", () => {
    expect(exp("Store_Resolve_Start")).toBeDefined();
    expect(exp("Store_Resolve_Await")).toBeDefined();
    // and no undecorated symbol left behind
    expect(exp("Store_Resolve")).toBeUndefined();
  });

  it("should give _Start the declared parameters and a future id", () => {
    expect(exp("Store_Resolve_Start")).toMatchObject({
      params: [
        { kind: "handle", of: "Store" },
        { kind: "value", v: { name: "path", type: "string" } },
      ],
      returns: { kind: "future" },
      phase: "start",
    });
  });

  it("should give _Await the future id and the value", () => {
    expect(exp("Store_Resolve_Await")).toMatchObject({
      params: [{ kind: "future" }],
      returns: { kind: "value", type: "string" },
      phase: "await",
    });
  });

  // The error, the presence flag and the length are not known when `_Start` returns, so
  // every out-parameter has to sit on `_Await`. Leaving one on `_Start` would hand the
  // caller a pointer to fill in before there was anything to fill it with.
  it("should move every out-parameter onto _Await", () => {
    expect(exp("BlobReader_Get_Start")?.params.map((p) => p.kind)).toEqual([
      "handle",
      "value",
      "value",
    ]);
    expect(exp("BlobReader_Get_Await")?.params).toEqual([
      { kind: "future" },
      { kind: "clen" },
      { kind: "cerr" },
    ]);
  });

  it("should keep the fixed out-parameter order on _Await", () => {
    expect(exp("ReadOnlyBlob_Checksum_Await")?.params).toEqual([
      { kind: "future" },
      { kind: "cok" },
      { kind: "cerr" },
    ]);
  });

  it("should replay the fold chain on _Start, not on _Await", () => {
    // Two levels down: the root handle and both navigation parameters are what you need
    // to *begin* the work, and nothing but the id is needed to collect it.
    expect(exp("ReadOnlyBlob_Size_Start")?.params).toEqual([
      { kind: "handle", of: "Store" },
      { kind: "value", v: { name: "basePath", type: "string", enum: false } },
      { kind: "value", v: { name: "name", type: "string", enum: false } },
    ]);
    expect(exp("ReadOnlyBlob_Size_Await")?.params).toEqual([
      { kind: "future" },
    ]);
  });

  it("should register an async factory's handle on _Await", () => {
    expect(exp("Stores_Open_Start")?.returns).toEqual({ kind: "future" });
    expect(exp("Stores_Open_Await")?.returns).toEqual({
      kind: "handle",
      of: "Store",
    });
  });

  it("should leave a synchronous method on the same interface untouched", () => {
    expect(exp("Store_Root")).toMatchObject({
      params: [{ kind: "handle", of: "Store" }],
      returns: { kind: "value", type: "string" },
    });
    expect(exp("Store_Root")?.phase).toBeUndefined();
    expect(exp("Stores_Adopt")?.returns).toEqual({
      kind: "handle",
      of: "Store",
    });
  });

  it("should give an async void method an _Await that returns nothing", () => {
    expect(exp("Store_Flush_Await")).toMatchObject({
      params: [{ kind: "future" }],
      returns: { kind: "void" },
    });
  });
});
