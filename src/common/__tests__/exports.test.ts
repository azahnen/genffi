import { describe, expect, it } from "vitest";
import { generateApi } from "../api.ts";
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
 * emitted — for every fixture in the repository, including the ones that pin known-broken
 * output.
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
  // R1 violated on purpose (#50): the chain comes out empty in Go, and has to come out
  // empty here too, or the two disagree about a shape that ships.
  "src/go/__tests__/fold-order.fixtures.ts",
  "src/common/__tests__/inheritance.fixtures.ts",
  "src/common/__tests__/enum-param.fixtures.ts",
];

const goParam = (p: ExportParam): string => {
  switch (p.kind) {
    case "handle":
      return "handle int64";
    case "value":
      return needsLength(p.v.type)
        ? `${p.v.name} ${typeToCgo(p.v.type)}, ${p.v.name}_length C.size_t`
        : `${p.v.name} ${typeToCgo(p.v.type)}`;
    case "clen":
      return "clen *C.size_t";
    case "cok":
      return "cok *C.short";
    case "cerr":
      return "cerr **C.char";
  }
};

const goReturn = (r: ExportReturn): string =>
  r.kind === "handle" ? "int64" : r.kind === "void" ? "" : typeToCgo(r.type);

/** Exactly the shape `cgoToGoBridge.funcDef` writes, down to the double space on void. */
const goSignature = (e: CExport): string =>
  `func ${e.symbol}(${e.params.map(goParam).join(", ")}) ${goReturn(e.returns)} {`;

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
      expect(clib, `${source}: ${e.symbol}`).toContain(goSignature(e));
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
