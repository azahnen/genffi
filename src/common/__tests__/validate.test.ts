import { describe, expect, it } from "vitest";
import { analyzeSource, generateApi } from "../api.ts";
import type { Cfg } from "../../index.ts";
import {
  formatDiagnostics,
  validateApi,
  validateCfg,
  validateModel,
  validateTsDiagnostics,
} from "../validate.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) => `src/common/__tests__/${name}.fixtures.ts`;

const goCfg = (source: string): Cfg => ({
  source,
  go: {
    path: "out",
    pkgPrefix: "example",
    module: "example.com/mod",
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

  // A target with no `path` is not a hole to report — it falls back to its own key, so
  // this is the zero-configuration layout rather than a mistake. It is what replaced
  // CFG005, which required a `basePath` on every target.
  it("should accept every target without a path", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        schema: {},
        ts: {},
        java: { pkg: "x" },
        go: { module: "m", api: {} },
      }),
    ).toEqual([]);
  });

  it("should require a java half and go.module", () => {
    const codes = validateCfg({
      source: "examples/model.ts",
      java: { path: "out", pkg: "" },
      go: {
        path: "out",
        module: "",
        api: {},
      },
    }).map((d) => d.code);

    expect(codes).toContain("CFG006");
    expect(codes).toContain("CFG007");
  });

  // `java.pkg` selects the `GenModel` records and `java.api` the `GenApi` binding, so
  // either one alone is a complete configuration — the binding stopped needing a model
  // when it grew its own extraction pass. CFG006 is about neither being set.
  it("should accept java.api without java.pkg", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        java: { api: { pkg: "com.example.api" } },
      }),
    ).toEqual([]);
  });

  // With the model half off there is no `<java.pkg>.api` to default to, and an empty
  // package is not something javac accepts from a file in a directory.
  it("should require java.api.pkg when there is no java.pkg", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        java: { api: {} },
      }).map((d) => d.code),
    ).toEqual(["CFG012"]);
  });

  // Every Go generator hangs off a sub-target, so unlike `java` — whose model half comes
  // from the key alone — a bare `go` block is a complete-looking config that writes
  // nothing at all.
  it("should reject a go target that selects no generator", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        go: { path: "out", pkgPrefix: "example", module: "m" },
      }).map((d) => d.code),
    ).toEqual(["CFG011"]);
  });

  // `mod` is a generator like the rest of them — a tree with a `go.mod` and nothing else is
  // odd but not empty, and CFG011 is about writing nothing at all.
  it("should accept a go target that only selects mod", () => {
    expect(
      validateCfg({
        source: "examples/model.ts",
        go: { module: "m", mod: {} },
      }),
    ).toEqual([]);
  });

  // Both are only read inside `if (go.api)`, so without it they generate nothing and
  // say nothing.
  it("should reject go.cgo or go.impl without go.api", () => {
    const codes = validateCfg({
      source: "examples/model.ts",
      go: {
        path: "out",
        module: "m",
        cgo: {},
        impl: {},
      },
    }).map((d) => d.code);

    expect(codes.filter((c) => c === "CFG008")).toHaveLength(2);
    // `cgo` and `impl` are sub-targets, so the block is not empty — CFG011 would be a
    // second, misleading complaint about the same config.
    expect(codes).not.toContain("CFG011");
  });

  // The emitted validator imports the schema target's output at runtime, so a `ts`
  // target on its own can only ever produce a file that fails to resolve (#52).
  it("should reject ts without schema", () => {
    expect(
      validateCfg({ source: "examples/model.ts", ts: { path: "out" } }).map(
        (d) => d.code,
      ),
    ).toEqual(["CFG009"]);

    expect(
      validateCfg({
        source: "examples/model.ts",
        ts: { path: "out" },
        schema: { path: "out/schema" },
      }),
    ).toEqual([]);
  });

  // Both halves of the Java target write `<pkg>/<TypeName>.java`, and `write()` resolves
  // a collision by letting the second one win, silently. Nothing stops a `GenModel` and a
  // `GenApi` type from sharing a name, so sharing a package has to be deliberate.
  it("should reject java.api.pkg sharing the model package", () => {
    const shared = (apiPkg?: string) =>
      validateCfg({
        source: "examples/model.ts",
        java: {
          path: "out",
          pkg: "com.example.model",
          api: apiPkg === undefined ? {} : { pkg: apiPkg },
        },
      }).map((d) => d.code);

    expect(shared("com.example.model")).toEqual(["CFG010"]);

    // The default — an unset `api.pkg` becomes `<pkg>.api` — and any other package are
    // both fine.
    expect(shared(undefined)).toEqual([]);
    expect(shared("com.example.model.ffi")).toEqual([]);
  });

  // "No package prefix" is what the real downstream consumer uses, and it must never be
  // mistaken for a missing value. It used to be spelled `pkg: ""`; omitting the optional
  // `pkgPrefix` now says the same thing, and `""` still has to mean it too.
  it.each([undefined, ""])(
    "should accept a go.pkgPrefix of %o",
    (pkgPrefix) => {
      expect(
        validateCfg({
          source: "examples/model.ts",
          go: { path: "out", pkgPrefix, module: "m", api: {} },
        }),
      ).toEqual([]);
    },
  );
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

  // The model-only example declares no `GenApi`, so it is clean against a config that
  // asks for none — which is the config its own driver uses. Against `goCfg` it would
  // rightly report API001, and that is the subject of the test below.
  it("should report nothing for the model-only example", () => {
    const source = "examples/data-model.ts";

    expect(
      validateApi(generateApi(source), {
        source,
        schema: { path: "out" },
      }),
    ).toEqual([]);
  });

  it("should report an absent GenApi only when a go.api target wants one", () => {
    const source = "src/json-schema/__tests__/model-only.fixtures.ts";

    expect(validateApi(generateApi(source), goCfg(source))).toMatchObject([
      { code: "API001" },
    ]);
    expect(
      validateApi(generateApi(source), { source, schema: { path: "o" } }),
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
        schema: { path: "o" },
      }).filter((d) => d.message.includes("Promise"));

      expect(promised.length).toBeGreaterThan(0);
      expect(promised.map((d) => d.code)).not.toContain("API003");
    });

    // The whole async fixture has to be clean, or the feature reports problems on the
    // very shapes it is meant to support.
    it("should report nothing for the supported async shapes", () => {
      const source = fixture("async");

      expect(
        validateApi(generateApi(source), { source, schema: { path: "o" } }),
      ).toEqual([]);
    });
  });

  describe("fold graph rules", () => {
    const codes = codesFor("bad-fold");

    it.each([
      ["FOLD001", "a fold with two producers"],
      ["FOLD004", "a parameter repeated down the chain"],
    ])("should report %s for %s", (code) => {
      expect(codes).toContain(code);
    });

    // FOLD003 was "a fold declared above its producer", and `Early` in the fixture is
    // still written that way. `foldOrder` orders the walk instead of asking the source to
    // be ordered (#50), so it is no longer a problem — and the retired code must not come
    // back on a shape that now generates correct Go.
    it("should no longer report the retired FOLD003", () => {
      expect(codes).not.toContain("FOLD003");
    });

    // The generated Java fold class holds the root handle in a field named after its
    // *type*, so a chain parameter called `root` collides with the `Root` handle (#66).
    // Only that target has the field — the Go signature calls it `handle` — so a Go-only
    // build must stay clean, which is what makes this worth two assertions.
    describe("a chain parameter shadowing the Java handle field", () => {
      const source = fixture("bad-fold");
      const messages = (cfg: Cfg) =>
        validateApi(generateApi(source), cfg)
          .filter((d) => d.message.includes("Shadow"))
          .map((d) => d.message);

      it("should report FOLD004 when java.api is configured", () => {
        const found = messages({
          ...goCfg(source),
          java: { pkg: "com.example", api: {} },
        });

        expect(found).toHaveLength(1);
        expect(found[0]).toContain("`root`");
        expect(found[0]).toContain("`Root` handle");
      });

      it("should report nothing for a Go-only build", () => {
        expect(messages(goCfg(source))).toEqual([]);
      });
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

// Only the Java target can be broken by one of these, so the rule runs only when
// `java.api` is configured — a Go-only definitions file must not start reporting
// problems it does not have.
describe("validateJavaNames", () => {
  const source = fixture("java-reserved");
  const api = generateApi(source);

  const javaCfg: Cfg = {
    source,
    java: { path: "out", pkg: "com.example", api: {} },
  };

  it("should report every position a reserved name can occupy", () => {
    const diagnostics = validateApi(api, javaCfg);

    expect(diagnostics.map((d) => d.code)).toEqual(Array(7).fill("JAVA001"));

    // Named rather than counted, so dropping a position from the walk fails here with
    // the position it dropped instead of an off-by-one.
    expect(diagnostics.map((d) => d.message.split(" is named ")[0])).toEqual([
      "struct `final`",
      "property `final.synchronized`",
      "enum `transient`",
      "member `transient.native`",
      "interface `strictfp`",
      "method `strictfp.goto`",
      "parameter `assert` of `strictfp.goto`",
    ]);
  });

  it("should point at the declaration", () => {
    const [first] = validateApi(api, javaCfg);

    expect(first.file).toContain("java-reserved.fixtures.ts");
    expect(first.line).toBeGreaterThan(0);
  });

  it("should stay silent when only the Go target is configured", () => {
    expect(validateApi(api, goCfg(source))).toEqual([]);
  });

  // The GenModel half of the Java target does not go through this rule, so configuring
  // `java` without `api` must not trip it either.
  it("should stay silent for the model half of the Java target on its own", () => {
    expect(
      validateApi(api, {
        source,
        java: { path: "out", pkg: "com.example" },
      }),
    ).toEqual([]);
  });
});

// Neither extraction pass used to look at the compiler's own diagnostics, so a file that
// does not typecheck produced silently degraded output — an unresolved type name is
// capitalized, and that is the only test `typeToLang` applies before assuming a name is
// a declared struct.
describe("validateTsDiagnostics", () => {
  const source = fixture("type-error");

  it("should report an unresolved type as TS001, with its location", () => {
    const { diagnostics: tsDiagnostics } = analyzeSource(source);
    const diagnostics = validateTsDiagnostics(tsDiagnostics);

    expect(diagnostics.map((d) => d.code)).toEqual(["TS001"]);
    expect(diagnostics[0].message).toContain("StoreCfg");
    // The TypeScript code is carried into the message, since genffi has only the one.
    expect(diagnostics[0].message).toMatch(/\(TS\d+\)$/);
    expect(diagnostics[0].file).toContain("type-error.fixtures.ts");
    expect(diagnostics[0].line).toBeGreaterThan(0);
  });

  // The degradation the gate exists to prevent: extraction happily reports a return type
  // of `StoreCfg`, and nothing downstream can tell that nobody declared it.
  it("should be the only thing that notices, extraction being none the wiser", () => {
    const api = generateApi(source);

    expect(api.interfaces[0].functions[0].returnType).toBe("StoreCfg");
    expect(api.structs).toEqual([]);
  });

  it("should report nothing for a file that typechecks", () => {
    expect(
      validateTsDiagnostics(analyzeSource("examples/model.ts").diagnostics),
    ).toEqual([]);
  });
});

describe("validateModel", () => {
  const modelCfg = (source: string): Cfg => ({
    source,
    java: { path: "out", pkg: "x" },
  });

  it("should report nothing when no model target is configured", () => {
    expect(
      validateModel(
        { obj: { definitions: {} }, namespaces: [] },
        {
          source: "x.ts",
          go: { path: "o", module: "m", api: {} },
        },
      ),
    ).toEqual([]);
  });

  // `java.api` comes from the other extraction pass entirely, so it is not a model target
  // — MDL001 used to tell the author of an api-only definitions file to declare a
  // `GenModel` that nothing would have read.
  it("should not count java.api as a model target", () => {
    expect(
      validateModel(
        { obj: { definitions: {} }, namespaces: [] },
        { source: "x.ts", java: { api: { pkg: "com.example.api" } } },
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
        { source: "x.ts", ts: { path: "out" } },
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
        { source: "x.ts", ts: { path: "out" } },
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
        { source: "x.ts", ts: { path: "out" } },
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
