import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { typeToC } from "../../common/c.ts";
import { validateApi } from "../../common/validate.ts";
import { generateGoApi } from "../api.ts";
import { generateCgoWrapper } from "../cgo.ts";

// resolved against the repo root, which is vitest's root
const api = generateApi("src/go/__tests__/int.fixtures.ts");

const goApi = generateGoApi("int", api, "api", [], {}).files[0].content;
const clib = generateCgoWrapper(
  "int",
  api,
  "clib",
  "api",
  "example.com/mod",
  [],
).files[0].content;

const signatureOf = (fn: string) =>
  clib.match(new RegExp(`func ${fn}\\(([^)]*)\\) ([^\\s{]*)`));

// The whole feature rests on this: `tc.typeToString` prints a *branded* alias under its
// own name, in every position. A plain `type int = number` prints as `number` and the
// alias is gone before the extractor runs — which is why the brand is required, and why
// the parameter position needs no JSDoc tag (#8).
describe("the int marker alias in the extracted api", () => {
  it("should survive in every position", () => {
    const counters = api.interfaces[0];

    expect(counters.functions.map((f) => [f.name, f.returnType])).toEqual([
      ["bump", "int"],
      ["window", "int[]"],
      ["read", "Reading"],
      ["peek", "int"],
    ]);
    expect(counters.functions[0].params).toEqual([
      { name: "by", type: "int", enum: false },
    ]);
    expect(counters.functions[1].params).toEqual([
      { name: "samples", type: "int[]", enum: false },
    ]);
  });

  // The alias itself is a type, not a struct: emitting it would produce an `int` struct
  // whose fields are `Number`'s methods.
  it("should not emit the alias as a struct", () => {
    expect(api.structs.map((s) => s.name)).toEqual(["Reading"]);
    expect(api.markers).toEqual([
      { name: "int", branded: true, loc: expect.anything() },
    ]);
  });

  it("should stay distinct from number and bigint in the struct", () => {
    expect(api.structs[0].properties.map((p) => [p.name, p.type])).toEqual([
      ["count", "int"],
      ["ratio", "number"],
      ["total", "bigint"],
    ]);
  });
});

describe("the int marker alias in the emitted code", () => {
  it("should map to int32 in the Go api", () => {
    expect(goApi).toContain("Bump(by int32) int32");
    expect(goApi).toContain("Window(samples []int32) []int32");
    expect(goApi).toContain("Count int32");
  });

  it("should map to C.int at the cgo boundary", () => {
    expect(signatureOf("Counters_Bump")?.slice(1)).toEqual([
      "by C.int",
      "C.int",
    ]);
  });

  it("should map to a plain C int in the header", () => {
    expect(typeToC("int")).toBe("int");
    expect(clib).toContain("int count;");
  });

  // Arrays of a basic element name a fixed `…Elem…` helper rather than a generated
  // converter, so a new basic type needs its own pair or the marshaling does not exist.
  it("should marshal arrays through the ElemInt32 converters", () => {
    expect(clib).toContain("func GoElemInt32(fromC *C.int) int32");
    expect(clib).toContain("func CElemInt32(fromGo int32) C.int");
    expect(clib).toContain("CMapSlice(result, CElemInt32)");
  });
});

describe("an unbranded marker alias", () => {
  it("should be reported rather than silently degraded", () => {
    const unbranded = generateApi("src/go/__tests__/unbranded-int.fixtures.ts");

    // the alias resolved back to `number`, so nothing downstream can tell
    expect(unbranded.interfaces[0].functions[0].returnType).toBe("number");
    expect(unbranded.markers).toEqual([
      { name: "int", branded: false, loc: expect.anything() },
    ]);

    const diagnostics = validateApi(unbranded, {
      source: "x.ts",
      go: {
        basePath: "out",
        pkg: "",
        module: "m",
        filePrefixes: {},
        api: {},
      },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["API012"]);
    expect(diagnostics[0].message).toContain("unique symbol");
  });
});
