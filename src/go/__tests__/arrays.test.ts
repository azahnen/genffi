import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateGoApi } from "../api.ts";
import { generateCgoWrapper } from "../cgo.ts";
import { generateGoStubs } from "../stubs.ts";

// resolved against the repo root, which is vitest's root
const api = generateApi("src/go/__tests__/arrays.fixtures.ts");

const goApi = generateGoApi("arrays", api, "api", [], {}).files[0].content;
const clib = generateCgoWrapper(
  "arrays",
  api,
  "clib",
  "api",
  "example.com/mod",
  [],
).files[0].content;

// the statements only — the signature is asserted separately, and `names_length` shows
// up in both
const bodyOf = (fn: string) =>
  clib
    .split(`func ${fn}(`)[1]
    ?.split("\n\t}")[0]
    .replace(/^[^{]*\{/, "");
const signatureOf = (fn: string) =>
  clib.match(new RegExp(`func ${fn}\\(([^)]*)\\)`))?.[1];
const occurrences = (needle: string) => clib.split(needle).length - 1;

// The extraction itself is fine: array-ness survives `tc.typeToString` in all three
// positions, so everything below is the emitters' doing, not the front half's.
describe("array types in the extracted api", () => {
  it("should keep the [] suffix on return values, parameters and struct fields", () => {
    const registry = api.interfaces[0];

    expect(registry.functions.map((f) => [f.name, f.returnType])).toEqual([
      ["names", "string[]"],
      ["scores", "number[]"],
      ["sources", "Source[]"],
      ["select", "void"],
      ["catalog", "Catalog"],
    ]);
    expect(registry.functions[3].params).toEqual([
      { name: "names", type: "string[]", enum: false },
    ]);
    expect(api.structs[1].properties.map((p) => p.type)).toEqual([
      "string[]",
      "Source[]",
    ]);
  });
});

describe("arrays in the Go api target", () => {
  it("should declare Go slices", () => {
    expect(goApi).toContain("Names() []string");
    expect(goApi).toContain("Scores() []float64");
    expect(goApi).toContain("Sources() []Source");
    expect(goApi).toContain("Select(names []string)");
    expect(goApi).toContain("Names []string");
    expect(goApi).toContain("Sources []Source");
  });
});

// Only the implementation stubs qualify a type with the api package, and until the Go
// build test existed nothing noticed that the qualifier went in front of the *rendered*
// type: an array of a custom type came out as `api.[]Source`, a syntax error. It belongs
// on the element.
describe("arrays in the Go implementation stubs", () => {
  const impl = generateGoStubs(
    "arrays",
    api,
    "impl",
    "api",
    "example.com/mod",
    [],
  ).files[0].content;

  it("should qualify the element, not the array", () => {
    expect(impl).toContain("func (s *Registry) Sources() []api.Source");
    expect(impl).toContain("func (s *Registry) Catalog() api.Catalog");
    expect(impl).toContain("func (s *Registry) Names() []string");
  });
});

describe("arrays of custom types across the boundary", () => {
  it("should map both directions through the generic slice helpers", () => {
    expect(bodyOf("Registry_Sources")).toContain(
      "return CMapSlice(result, CSource)",
    );
    expect(clib).toContain(
      "Sources: GoMapSlice(fromC.sources, int(fromC.sources_length), GoSource)",
    );
    expect(clib).toContain("sources: CMapSlice(fromGo.Sources, CSource)");
    expect(clib).toContain("sources_length: C.size_t(len(fromGo.Sources))");
  });
});

// #43/#20. Until 2026-07-26 every assertion in this block pinned *broken* output: the
// declared C types were right and the marshaling contradicted them, because
// `valueToLang` resolved the element against the scalar mapping before it considered
// array-ness. Building this fixture's output then gave 9 compile errors; it now builds
// clean — `src/__tests__/go-build.test.ts` is the standing check.
describe("arrays of basic types across the boundary", () => {
  it("should declare the C side with a length companion", () => {
    expect(clib).toContain("char** names; size_t names_length");
    expect(signatureOf("Registry_Names")).toBe("clen *C.size_t");
    expect(clib).toContain("func Registry_Names(clen *C.size_t) **C.char");
    expect(clib).toContain("func Registry_Scores(clen *C.size_t) *C.double");
    expect(signatureOf("Registry_Select")).toBe(
      "names **C.char, names_length C.size_t",
    );
  });

  // The element converter is named per element type, and the name has to match the
  // declared C type: `CElemString` returns `*C.char`, so `CMapSlice` returns `**C.char`.
  it("should map a return value element by element", () => {
    expect(bodyOf("Registry_Names")).toContain(
      "return CMapSlice(result, CElemString)",
    );
    expect(bodyOf("Registry_Scores")).toContain(
      "return CMapSlice(result, CElemFloat64)",
    );
  });

  it("should read the length companion on the way in", () => {
    expect(bodyOf("Registry_Select")).toContain(
      "registry.Select(GoMapSlice(names, int(names_length), GoElemString))",
    );
  });

  it("should map both directions of a struct field", () => {
    expect(clib).toContain(
      "Names: GoMapSlice(fromC.names, int(fromC.names_length), GoElemString)",
    );
    expect(clib).toContain("names: CMapSlice(fromGo.Names, CElemString)");
    expect(clib).toContain("names_length: C.size_t(len(fromGo.Names))");
  });

  // `freeValue` always branched on array-ness, so the free side was already right while
  // the marshaling was not — the two agree again now. Each element is a `C.CString`,
  // hence freed individually before the backing array.
  it("should free the elements before the array that holds them", () => {
    expect(bodyOf("FreeCatalog")).toContain(
      "for _, e := range unsafe.Slice(fromC.names, int(fromC.names_length))",
    );
  });

  // One converter per basic element type, all four emitted unconditionally. They replace
  // `GoStringSlice` / `CStringSlice` (#20), which were emitted into every file and called
  // from none, because a basic element never reached `toArray` to name them.
  it("should emit the element converters and no bespoke slice helpers", () => {
    for (const helper of [
      "func GoElemString(fromC **C.char) string",
      "func CElemString(fromGo string) *C.char",
      "func GoElemFloat64(fromC *C.double) float64",
      "func CElemFloat64(fromGo float64) C.double",
      "func GoElemInt64(fromC *C.longlong) int64",
      "func CElemInt64(fromGo int64) C.longlong",
      "func GoElemBool(fromC *C.short) bool",
      "func CElemBool(fromGo bool) C.short",
    ]) {
      expect(clib).toContain(helper);
    }
    expect(occurrences("StringSlice")).toBe(0);
    // used: the definition plus one call site per direction
    expect(occurrences("GoElemString")).toBe(3);
    expect(occurrences("CElemString")).toBe(3);
  });

  it("should match the snapshot", () => {
    expect(clib).toMatchSnapshot();
  });
});
