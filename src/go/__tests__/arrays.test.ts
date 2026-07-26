import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateGoApi } from "../api.ts";
import { generateCgoWrapper } from "../cgo.ts";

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

// #43/#20. Every assertion here pins *broken* output — update them when the element
// converters land, do not reflex-fix them. The declared types are correct and the
// marshaling code contradicts them, which is the whole finding: `typeToCgo` consults
// array-ness, `valueToLang` resolves the element against the scalar mapping first and
// drops it. Measured, not inferred: building the emitted package (a `go.mod` plus a stub
// `clib.NewInit()`) fails with 9 errors, all of them at these lines and none of them on
// the `Source[]` path above.
describe("arrays of basic types across the boundary (broken, #43)", () => {
  it("should declare the C side correctly", () => {
    expect(clib).toContain("char** names; size_t names_length");
    expect(signatureOf("Registry_Names")).toBe("clen *C.size_t");
    expect(clib).toContain("func Registry_Names(clen *C.size_t) **C.char");
    expect(clib).toContain("func Registry_Scores(clen *C.size_t) *C.double");
    expect(signatureOf("Registry_Select")).toBe(
      "names **C.char, names_length C.size_t",
    );
  });

  // `C.CString` takes a `string`, is handed a `[]string`, and returns a `*C.char` where
  // the signature promises `**C.char` — two type errors on one line.
  it("should hand a whole slice to the scalar converter on return", () => {
    expect(bodyOf("Registry_Names")).toContain("return C.CString(result)");
    expect(bodyOf("Registry_Scores")).toContain("return C.double(result)");
  });

  // The `_length` companion is declared, so the extent *is* carried; the converter just
  // never reads it. `GoMapSlice` would need it, `C.GoString` has nowhere to put it.
  it("should ignore the length companion on the way in", () => {
    expect(bodyOf("Registry_Select")).toContain(
      "registry.Select(C.GoString(names))",
    );
    expect(bodyOf("Registry_Select")).not.toContain("names_length");
  });

  it("should drop array-ness on both directions of a struct field", () => {
    expect(clib).toContain("Names: C.GoString(fromC.names)");
    expect(clib).toContain("names: C.CString(fromGo.Names)");
    // …while the length companion beside it is written correctly
    expect(clib).toContain("names_length: C.size_t(len(fromGo.Names))");
  });

  // The freer *does* branch on array-ness (`freeValue` in `src/go/cgo.ts`), so it walks
  // a `**C.char` that the marshaler never produced. Free and marshal disagree about the
  // same field — worth pinning, because fixing #43 makes this side right by accident and
  // a regression here would be silent.
  it("should free the field as an array it was never marshaled as", () => {
    expect(bodyOf("FreeCatalog")).toContain(
      "for _, e := range unsafe.Slice(fromC.names, int(fromC.names_length))",
    );
  });

  // The reason #20 exists. Both helpers are emitted into every generated file and are
  // reachable from nothing — `valueToLang` never routes a basic element to them. One
  // occurrence each is the definition itself, so one is the same as none.
  it("should emit the bespoke string-slice helpers with no call sites", () => {
    expect(clib).toContain("func GoStringSlice(array **C.char, length int)");
    expect(occurrences("GoStringSlice")).toBe(1);
    expect(clib).toContain("func CStringSlice(array []string) **C.char");
    expect(occurrences("CStringSlice")).toBe(1);
  });

  it("should match the snapshot", () => {
    expect(clib).toMatchSnapshot();
  });
});
