import { describe, expect, it } from "vitest";
import { generateApi } from "../api.ts";
import type { Cfg } from "../../index.ts";
import {
  formatDiagnostics,
  validateApi,
  validateCfg,
  validateModel,
} from "../validate.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) => `src/common/__tests__/${name}.fixtures.ts`;

const goCfg = (source: string): Cfg => ({
  source,
  go: {
    basePath: "out",
    pkg: "example",
    module: "example.com/mod",
    filePrefixes: {},
    api: {},
  },
});

const codesFor = (name: string) => {
  const source = fixture(name);

  return validateApi(generateApi(source), goCfg(source)).map((d) => d.code);
};

describe("validateCfg", () => {
  it("should accept a complete config", () => {
    expect(validateCfg(goCfg("examples/model.ts"))).toEqual([]);
  });

  it("should require a source", () => {
    expect(validateCfg({ source: "" } as Cfg).map((d) => d.code)).toContain(
      "CFG001",
    );
  });

  it("should require the source to be a .ts file that exists", () => {
    const codes = validateCfg({
      ...goCfg("examples/model.json"),
    }).map((d) => d.code);

    expect(codes).toContain("CFG002");
    expect(codes).toContain("CFG003");
  });

  it("should require at least one target", () => {
    expect(
      validateCfg({ source: "examples/model.ts" }).map((d) => d.code),
    ).toEqual(["CFG004"]);
  });

  // Reported together rather than one per run: a config with several holes should say
  // so once.
  it("should collect every missing basePath at once", () => {
    const codes = validateCfg({
      source: "examples/model.ts",
      schema: { basePath: "" },
      ts: { basePath: "" },
      java: { basePath: "", pkg: "x" },
    }).map((d) => d.code);

    expect(codes.filter((c) => c === "CFG005")).toHaveLength(3);
  });

  it("should require java.pkg and go.module", () => {
    const codes = validateCfg({
      source: "examples/model.ts",
      java: { basePath: "out", pkg: "" },
      go: {
        basePath: "out",
        pkg: "",
        module: "",
        filePrefixes: {},
        api: {},
      },
    }).map((d) => d.code);

    expect(codes).toContain("CFG006");
    expect(codes).toContain("CFG007");
  });

  // Both are only read inside `if (go.api)`, so without it they generate nothing and
  // say nothing.
  it("should reject go.cgo or go.impl without go.api", () => {
    const codes = validateCfg({
      source: "examples/model.ts",
      go: {
        basePath: "out",
        pkg: "",
        module: "m",
        filePrefixes: {},
        cgo: {},
        impl: {},
      },
    }).map((d) => d.code);

    expect(codes.filter((c) => c === "CFG008")).toHaveLength(2);
  });

  // The emitted validator imports the schema target's output at runtime, so a `ts`
  // target on its own can only ever produce a file that fails to resolve (#52).
  it("should reject ts without schema", () => {
    expect(
      validateCfg({ source: "examples/model.ts", ts: { basePath: "out" } }).map(
        (d) => d.code,
      ),
    ).toEqual(["CFG009"]);

    expect(
      validateCfg({
        source: "examples/model.ts",
        ts: { basePath: "out" },
        schema: { basePath: "out/schema" },
      }),
    ).toEqual([]);
  });

  // `pkg: ""` means "no package prefix", which is what the real downstream consumer
  // uses. It must never be mistaken for a missing value.
  it("should accept an empty go.pkg", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        go: {
          basePath: "out",
          pkg: "",
          module: "m",
          filePrefixes: {},
          api: {},
        },
      }),
    ).toEqual([]);
  });
});

describe("validateApi", () => {
  it("should report nothing for the examples", () => {
    for (const name of ["model", "command-model", "fold-model"]) {
      const source = `examples/${name}.ts`;

      expect(
        validateApi(generateApi(source), goCfg(source)),
        `examples/${name}.ts should be clean`,
      ).toEqual([]);
    }
  });

  it("should report an absent GenApi only when a go.api target wants one", () => {
    const source = "src/json-schema/__tests__/model-only.fixtures.ts";

    expect(validateApi(generateApi(source), goCfg(source))).toMatchObject([
      { code: "API001" },
    ]);
    expect(
      validateApi(generateApi(source), { source, schema: { basePath: "o" } }),
    ).toEqual([]);
  });

  describe("shape and type rules", () => {
    const codes = codesFor("bad-api");

    it.each([
      ["API002", "an unreadable signature fragment"],
      ["API003", "a generic type"],
      ["API004", "an undeclared type"],
      ["API005", "an untagged interface"],
      ["API006", "an over-tagged interface"],
      ["API007", "a member dropped by the parser"],
      ["API008", "void in parameter position"],
      ["API009", "a parameter shadowing a generated local"],
      ["API011", "an array of Uint8Array"],
      ["HDL001", "a handle nothing returns"],
      ["FOLD002", "a fold nothing returns"],
    ])("should report %s for %s", (code) => {
      expect(codes).toContain(code);
    });
  });

  describe("async rules", () => {
    const codes = codesFor("bad-async");

    it.each([
      ["ASY001", "a promised parameter"],
      ["ASY002", "a promise nested one level too deep"],
      ["ASY003", "an async fold producer"],
      ["ASY004", "an async closer"],
      ["ASY005", "a promise in a data field"],
      ["API009", "a parameter shadowing an async closure parameter"],
      ["API010", "a sync method colliding with an async method's `_Await`"],
    ])("should report %s for %s", (code) => {
      expect(codes).toContain(code);
    });

    // `Promise<T>` *is* a generic, so the generic rule would claim every async signature
    // if it ran first. Reporting "generics are not supported" for an ordinary async
    // method would send the reader looking for a concrete type to declare instead.
    it("should not report a malformed promise as an unsupported generic", () => {
      const source = fixture("bad-async");
      const promised = validateApi(generateApi(source), {
        source,
        schema: { basePath: "o" },
      }).filter((d) => d.message.includes("Promise"));

      expect(promised.length).toBeGreaterThan(0);
      expect(promised.map((d) => d.code)).not.toContain("API003");
    });

    // The whole async fixture has to be clean, or the feature reports problems on the
    // very shapes it is meant to support.
    it("should report nothing for the supported async shapes", () => {
      const source = fixture("async");

      expect(
        validateApi(generateApi(source), { source, schema: { basePath: "o" } }),
      ).toEqual([]);
    });
  });

  describe("fold graph rules", () => {
    const codes = codesFor("bad-fold");

    it.each([
      ["FOLD001", "a fold with two producers"],
      ["FOLD003", "a fold declared before its producer"],
      ["FOLD004", "a parameter repeated down the chain"],
    ])("should report %s for %s", (code) => {
      expect(codes).toContain(code);
    });
  });

  it("should report the flat C symbol namespace colliding", () => {
    // `read` and `Read` both capitalize to `Collider_Read`
    const api = generateApi(fixture("bad-api"));
    api.interfaces.push({
      name: "Collider",
      singleton: true,
      handle: false,
      fold: false,
      functions: [
        {
          name: "read",
          params: [],
          returnType: "string",
          returnOptional: false,
          throws: false,
          async: false,
        },
        {
          name: "Read",
          params: [],
          returnType: "string",
          returnOptional: false,
          throws: false,
          async: false,
        },
      ],
    });

    expect(validateApi(api, goCfg("x.ts")).map((d) => d.code)).toContain(
      "API010",
    );
  });
});

describe("validateModel", () => {
  const modelCfg = (source: string): Cfg => ({
    source,
    java: { basePath: "out", pkg: "x" },
  });

  it("should report nothing when no model target is configured", () => {
    expect(
      validateModel(
        { obj: { definitions: {} }, namespaces: [] },
        {
          source: "x.ts",
          go: {
            basePath: "o",
            pkg: "",
            module: "m",
            filePrefixes: {},
            api: {},
          },
        },
      ),
    ).toEqual([]);
  });

  it("should report an absent GenModel when a model target wants one", () => {
    expect(
      validateModel(
        { obj: { definitions: {} }, namespaces: [] },
        modelCfg("x.ts"),
      ).map((d) => d.code),
    ).toEqual(["MDL001"]);
  });

  // Reaches schema.json but generates neither a Java record nor a Go struct, because
  // both targets only walk namespaces.
  it("should report a type declared outside any namespace", () => {
    expect(
      validateModel(
        {
          obj: {
            definitions: { Flat: { type: "object" }, Config: { Nested: {} } },
          },
          namespaces: ["Config"],
        },
        modelCfg("x.ts"),
      ).map((d) => d.code),
    ).toEqual(["MDL002"]);
  });

  it("should report a subtype missing the declared discriminator", () => {
    const diagnostics = validateModel(
      {
        obj: {
          definitions: {
            Command: {
              Base: { discriminator: "kind", properties: { kind: {} } },
              Good: { properties: { kind: {}, src: {} } },
              Bad: { properties: { src: {} } },
            },
          },
        },
        namespaces: ["Command"],
      },
      modelCfg("x.ts"),
    );

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL003"]);
    expect(diagnostics[0].message).toContain("`GenModel.Command.Bad`");
  });

  // A `ts` target with no Command namespace is the ordinary case — validators are
  // generated per model type and the dispatcher simply does not apply. Only a Command
  // namespace that is missing its Base is broken.
  it("should not report a ts target that does not use the command pattern", () => {
    expect(
      validateModel(
        { obj: { definitions: { Config: { A: {} } } }, namespaces: ["Config"] },
        { source: "x.ts", ts: { basePath: "out" } },
      ),
    ).toEqual([]);
  });

  it("should report a Command namespace with no Base", () => {
    expect(
      validateModel(
        {
          obj: { definitions: { Command: { OpenStore: { properties: {} } } } },
          namespaces: ["Command"],
        },
        { source: "x.ts", ts: { basePath: "out" } },
      ).map((d) => d.code),
    ).toEqual(["MDL004"]);
  });

  // The dispatcher branches on the discriminator property — it cannot use `instanceof`,
  // the command types being type aliases (#48) — so without one there is nothing to
  // branch on and `validateCommand` is not emitted.
  it("should report a Command.Base with no discriminator", () => {
    expect(
      validateModel(
        {
          obj: {
            definitions: {
              Command: {
                Base: { interface: true, properties: { kind: {} } },
                OpenStore: { properties: { kind: {} } },
              },
            },
          },
          namespaces: ["Command"],
        },
        { source: "x.ts", ts: { basePath: "out" } },
      ).map((d) => d.code),
    ).toEqual(["MDL005"]);
  });
});

describe("formatDiagnostics", () => {
  it("should sort by file, then line, then code", () => {
    expect(
      formatDiagnostics([
        { code: "B002", message: "second", file: "b.ts", line: 1 },
        { code: "A001", message: "no location" },
        { code: "B001", message: "first", file: "b.ts", line: 1 },
        { code: "A002", message: "earlier file", file: "a.ts", line: 9 },
      ]),
    ).toBe(
      [
        "A001 - no location",
        "a.ts:9 - A002 - earlier file",
        "b.ts:1 - B001 - first",
        "b.ts:1 - B002 - second",
      ].join("\n"),
    );
  });
});
