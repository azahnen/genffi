import { describe, expect, it } from "vitest";
import { generateApi, normalizeTypeName, unwrapPromise } from "../api.ts";
import { validateApi } from "../validate.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) => `src/common/__tests__/${name}.fixtures.ts`;

// the two fixtures are identical apart from where the enum sits in the source,
// so resolution must not depend on which one it is
describe.each([["enum-param"], ["enum-last"]])(
  "generateApi enum resolution (%s)",
  (name) => {
    const api = generateApi(fixture(name));

    it("should discover the enum", () => {
      expect(api.enums.map((e) => e.name)).toEqual(["SourceType"]);
    });

    it("should flag struct properties of an enum type", () => {
      const props = api.structs.find(
        (s) => s.name === "StoreSource",
      )?.properties;

      expect(props).toEqual([
        { name: "src", type: "string", enum: false },
        { name: "typ", type: "SourceType", enum: true },
      ]);
    });

    it("should flag function params of an enum type", () => {
      const load = api.interfaces
        .find((i) => i.name === "Loader")
        ?.functions.find((f) => f.name === "load");

      // compared against the param *type*, not its name — a param named `typ`
      // whose type is `SourceType` was previously never flagged
      expect(load?.params).toEqual([
        { name: "typ", type: "SourceType", enum: true },
      ]);
    });

    it("should not flag function params of a non-enum custom type", () => {
      const describeFn = api.interfaces
        .find((i) => i.name === "Loader")
        ?.functions.find((f) => f.name === "describe");

      expect(describeFn?.params).toEqual([
        { name: "source", type: "StoreSource", enum: false },
      ]);
    });
  },
);

describe("normalizeTypeName", () => {
  // `Uint8Array` is generic from the TypeScript 5.7 libs on, so `typeToString`
  // prints the argument. The printed name is capitalized, which is the only test
  // `typeToLang` applies before assuming a name is a declared struct — so the
  // argument list has to come off before anything downstream sees it.
  it("should strip type arguments from a basic type", () => {
    expect(normalizeTypeName("Uint8Array<ArrayBufferLike>")).toBe("Uint8Array");
  });

  it("should strip them wherever they appear in a printed signature", () => {
    expect(
      normalizeTypeName(
        "(command: Uint8Array<ArrayBufferLike>) => Uint8Array<ArrayBufferLike>",
      ),
    ).toBe("(command: Uint8Array) => Uint8Array");
  });

  // A genuine generic must survive intact: mangling `Box<T>` into `Box` would
  // manufacture a reference to a struct the user never declared, which is exactly
  // the failure this function exists to prevent.
  it("should leave a genuine generic alone", () => {
    expect(normalizeTypeName("Box<string>")).toBe("Box<string>");
    expect(normalizeTypeName("Map<string, number>")).toBe(
      "Map<string, number>",
    );
  });

  // `\b` guards the alternation, so a type whose name merely ends in a basic
  // type's name is untouched.
  it("should not match a type name that ends with a basic type name", () => {
    expect(normalizeTypeName("MyNumber<int>")).toBe("MyNumber<int>");
    expect(normalizeTypeName("Substring<char>")).toBe("Substring<char>");
  });

  it("should leave an unparameterized type alone", () => {
    expect(normalizeTypeName("(a: string) => Uint8Array")).toBe(
      "(a: string) => Uint8Array",
    );
  });
});

describe("generateApi doc tags", () => {
  const api = generateApi(fixture("doc-tags"));
  const iface = (name: string) => api.interfaces.find((i) => i.name === name);

  it("should read the lifecycle tag off the interface", () => {
    expect(
      api.interfaces.map((i) => [i.name, i.singleton, i.handle, i.fold]),
    ).toEqual([
      ["Tagged", true, false, false],
      ["Handled", false, true, false],
      ["Folded", false, false, true],
      ["Untagged", false, false, false],
      ["Overtagged", true, true, true],
    ]);
  });

  // Nothing downstream picks a winner when more than one is set, and nothing
  // initializes an interface with none — both are validation's problem. The walk's
  // contract is only that it reports what the source says.
  it("should report an untagged interface as untagged rather than defaulting it", () => {
    expect(iface("Untagged")).toMatchObject({
      singleton: false,
      handle: false,
      fold: false,
      callback: false,
    });
  });

  it("should read @throws and @optional off the method", () => {
    expect(
      iface("Tagged")?.functions.map((f) => [
        f.name,
        f.throws,
        f.returnOptional,
      ]),
    ).toEqual([
      ["plain", false, false],
      ["fallible", true, false],
      ["maybe", false, true],
      ["both", true, true],
    ]);
  });
});

describe("generateApi signature grammar", () => {
  const api = generateApi(fixture("signatures"));
  const iface = (name: string) => api.interfaces.find((i) => i.name === name);

  it("should extract every accepted signature shape", () => {
    expect(
      iface("Accepted")?.functions.map((f) => [
        f.name,
        f.params.map((p) => `${p.name}: ${p.type}`).join(", "),
        f.returnType,
      ]),
    ).toEqual([
      ["none", "", "string"],
      ["one", "a: string", "void"],
      ["many", "a: string, b: number, c: bigint, d: boolean", "Cfg"],
      ["bytesIn", "payload: Uint8Array", "void"],
      ["bytesOut", "", "Uint8Array"],
      ["listIn", "names: string[]", "void"],
      ["listOut", "", "string[]"],
    ]);
  });

  // The three unsupported shapes, and the property that matters about each: they are read
  // *whole*. Two of them used to be corrupted instead — the parameter group stopped at the
  // first `)` and the return group at the first space (#17) — so a wrong-but-plausible type
  // reached the emitters and threw there, with no file, line or method name. Validation is
  // what refuses them now; extraction's job is to report what was actually written.
  it("should read a function-typed parameter whole rather than truncating it", () => {
    expect(
      iface("Rejected")?.functions.find((f) => f.name === "callback"),
    ).toMatchObject({
      params: [{ name: "onDone", type: "(value: string) => void" }],
      returnType: "void",
    });
  });

  it("should read a union return whole rather than dropping its tail", () => {
    expect(
      iface("Rejected")?.functions.find((f) => f.name === "union"),
    ).toMatchObject({
      returnType: "string | undefined",
      returnOptional: false,
    });
  });

  it("should drop a non-function property outright", () => {
    // Not callable, so `parseFunction` returns null and the caller records it in
    // `dropped` — which is what API007 reports, rather than silence.
    expect(iface("Rejected")?.functions.map((f) => f.name)).not.toContain(
      "label",
    );
    expect(iface("Rejected")?.dropped).toEqual([
      { name: "label", type: "string" },
    ]);
  });

  // The point of the whole change: a nested paren, a union and a two-argument generic are
  // reported with the method named, instead of surfacing as `Unknown type: (value` from
  // inside an emitter — or not at all.
  it("should report every rejected shape through validation", () => {
    const source = fixture("signatures");
    const codes = validateApi(generateApi(source), {
      source,
      schema: { path: "o" },
    });

    expect(
      codes
        .filter((d) => d.message.includes("Rejected."))
        .map((d) => [d.code, d.message.match(/`Rejected\.(\w+)`/)?.[1]]),
      // Interface-level findings first, then per-method ones: the order `validateApi`
      // reports in, and `formatDiagnostics` sorts by location for display anyway.
    ).toEqual([
      ["API007", "label"],
      ["API002", "callback"],
      ["API002", "union"],
      ["API002", "inline"],
    ]);
  });
});

describe("generateApi interface inheritance", () => {
  const api = generateApi(fixture("inheritance"));
  const iface = (name: string) => api.interfaces.find((i) => i.name === name);

  it("should find both interfaces of an exported namespace", () => {
    expect(api.interfaces.map((i) => i.name)).toEqual(["Reader", "Writer"]);
  });

  // `getProperties()` returns inherited members, so `extends` flattens and the
  // subinterface re-emits the parent's methods under its own name — two C exports
  // for one implementation. Own members come first, inherited after.
  it("should flatten inherited members into the subinterface", () => {
    expect(iface("Writer")?.functions.map((f) => f.name)).toEqual([
      "write",
      "read",
      "size",
    ]);
  });
});

describe("unwrapPromise", () => {
  it("should split a promised type from its wrapper", () => {
    expect(unwrapPromise("Promise<string>")).toEqual({
      returnType: "string",
      async: true,
    });
  });

  it("should leave a bare type alone", () => {
    expect(unwrapPromise("string")).toEqual({
      returnType: "string",
      async: false,
    });
  });

  // The unwrap is one level deep on purpose, so a nested promise comes back still
  // naming `Promise` — which is the test `validateApi` applies to report ASY002 rather
  // than re-deriving what a well-formed promise looks like.
  it("should unwrap only one level", () => {
    expect(unwrapPromise("Promise<Promise<string>>")).toEqual({
      returnType: "Promise<string>",
      async: true,
    });
  });

  it("should not read a promise the return regex already truncated", () => {
    // `() => Promise<string | undefined>` loses everything from the space on, so the
    // closing `>` never arrives and there is nothing safe to unwrap.
    expect(unwrapPromise("Promise<string")).toEqual({
      returnType: "Promise<string",
      async: false,
    });
  });
});

describe("generateApi async methods", () => {
  const api = generateApi(fixture("async"));
  const fn = (iface: string, name: string) =>
    api.interfaces
      .find((i) => i.name === iface)
      ?.functions.find((f) => f.name === name);

  it("should unwrap the promise and flag the method", () => {
    expect(fn("Store", "resolve")).toMatchObject({
      params: [{ name: "path", type: "string" }],
      returnType: "string",
      async: true,
    });
  });

  it("should leave a sync method on the same interface alone", () => {
    expect(fn("Store", "root")).toMatchObject({
      returnType: "string",
      async: false,
    });
  });

  it("should read `Promise<void>` as a void return", () => {
    expect(fn("Store", "flush")).toMatchObject({
      returnType: "void",
      async: true,
    });
  });

  // `Promise<Uint8Array>` prints as `Promise<Uint8Array<ArrayBufferLike>>`, so it only
  // unwraps because `normalizeTypeName` strips the inner argument list first. Get the
  // order wrong and the type reaches the emitters as a struct nothing declares.
  it("should unwrap a promised type that is itself generic", () => {
    expect(fn("BlobReader", "get")).toMatchObject({
      returnType: "Uint8Array",
      async: true,
      throws: true,
    });
  });

  it("should keep the marker alias through the unwrap", () => {
    expect(fn("Store", "count")).toMatchObject({
      returnType: "int",
      async: true,
    });
  });

  it("should compose with @optional and @throws independently", () => {
    expect(fn("BlobReader", "etag")).toMatchObject({
      returnType: "string",
      async: true,
      returnOptional: true,
      throws: false,
    });
    expect(fn("ReadOnlyBlob", "checksum")).toMatchObject({
      returnType: "string",
      async: true,
      returnOptional: true,
      throws: true,
    });
  });

  it("should carry async on an array return and on a handle factory", () => {
    expect(fn("BlobReader", "list")).toMatchObject({
      returnType: "string[]",
      async: true,
    });
    expect(fn("Stores", "open")).toMatchObject({
      returnType: "Store",
      async: true,
    });
  });
});
