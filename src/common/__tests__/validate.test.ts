import { describe, expect, it } from "vitest";
import type { Cfg } from "../../index.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";
import { analyzeSource, generateApi } from "../api.ts";
import {
  formatDiagnostics,
  validateApi,
  validateCfg,
  validateModel,
  validateTsDiagnostics,
} from "../validate.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) => `src/common/__tests__/${name}.fixtures.ts`;

// `model` is on, so a definitions file naming a `GenModel` type from `GenApi` is a
// complete configuration rather than CFG013. Fixtures that declare no model are
// unaffected: the target is only a *requirement* once a signature names one.
const goCfg = (source: string): Cfg => ({
  source,
  go: {
    path: "out",
    pkgPrefix: "example",
    module: "example.com/mod",
    api: {},
    model: {},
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

  describe("GenModel types in a GenApi signature", () => {
    const source = fixture("bad-model-type");
    const schema = generateJsonSchema("schema", source).obj;
    const diagnostics = validateApi(generateApi(source), goCfg(source), schema);
    const on = (member: string) =>
      diagnostics.filter((d) => d.message.includes(member));

    it("should accept a model type named at the right depth", () => {
      expect(on("Handler.ok")).toEqual([]);
    });

    it.each([
      ["deep", "one namespace too deep"],
      ["loose", "one namespace too shallow"],
    ])("should report API013 for %s, %s", (member) => {
      expect(on(`Handler.${member}`).map((d) => d.code)).toEqual(["API013"]);
    });

    // The decode of a base *is* the discriminator switch, so a base with nothing to
    // switch on gets no `Unmarshal` — and a signature naming it would otherwise produce
    // Go referencing a function genffi decided not to write.
    it("should report API013 for an interface base with no discriminator", () => {
      const found = on("Handler.opaque");

      expect(found.map((d) => d.code)).toEqual(["API013"]);
      expect(found[0].message).toContain("@discriminator");
    });

    // A base is a Java interface with no `@JsonSubTypes` to name a concrete type, so
    // Jackson has nothing to instantiate — a run-time failure rather than a compile one,
    // which is the kind worth refusing up front.
    it("should report API016 for a model type another type extends", () => {
      const found = on("Handler.abstract");

      expect(found.map((d) => d.code)).toEqual(["API016"]);
      expect(found[0].message).toContain("abstract");
    });

    it("should accept the subtype of that base", () => {
      expect(on("Handler.concrete")).toEqual([]);
    });

    it("should report API014 for an array of a model type", () => {
      expect(on("Handler.many").map((d) => d.code)).toEqual(["API014"]);
    });

    it("should report API015 for a model type as a GenApi struct field", () => {
      expect(on("Envelope.payload").map((d) => d.code)).toEqual(["API015"]);
    });

    // Not API004. A model type is not an undeclared `GenApi` type, and telling the author
    // to declare it inside `GenApi` is the opposite of what they wrote.
    it("should never fall through to the unknown-type rule", () => {
      expect(diagnostics.map((d) => d.code)).not.toContain("API004");
    });

    // The two passes only depend on each other once a signature names a model type, and
    // the dependency is on a *target*: without one there is no `model.Base` to import.
    describe("CFG013", () => {
      const modelApi = generateApi("src/go/__tests__/model-type.fixtures.ts");
      const codes = (cfg: Partial<Cfg>) =>
        validateApi(modelApi, {
          source: "src/go/__tests__/model-type.fixtures.ts",
          ...cfg,
        }).map((d) => d.code);

      it("should require go.model alongside go.api", () => {
        expect(codes({ go: { module: "m", api: {} } })).toContain("CFG013");
        expect(
          codes({ go: { module: "m", api: {}, model: {} } }),
        ).not.toContain("CFG013");
      });

      it("should require java.pkg alongside java.api", () => {
        expect(codes({ java: { api: { pkg: "a" } } })).toContain("CFG013");
        expect(codes({ java: { pkg: "com.example", api: {} } })).not.toContain(
          "CFG013",
        );
      });

      // A definitions file that names no model type never made the two passes depend on
      // each other, so neither target has anything new to require.
      it("should say nothing when no model type is named", () => {
        const plain = generateApi("examples/fold-model.ts");

        expect(
          validateApi(plain, {
            source: "examples/fold-model.ts",
            go: { module: "m", api: {} },
          }).map((d) => d.code),
        ).not.toContain("CFG013");
      });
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

      // The Node fold class holds the same field, as a `#private` one, so two of one name are
      // a syntax error there.
      it("should report FOLD004 when ts.api is configured", () => {
        const found = messages({ ...goCfg(source), ts: { api: {} } });

        expect(found).toHaveLength(1);
        expect(found[0]).toContain("`root`");
      });

      it("should report nothing for a Go-only build", () => {
        expect(messages(goCfg(source))).toEqual([]);
      });
    });
  });

  /**
   * `@listener`, the one lifecycle tag that points the other way. A listener is a
   * *registration* rather than a value — the caller allocates its id and closes it, and the
   * id crosses inwards only — so every rule here is a position or a signature where that
   * stops being true and the emitters would write plausible code for it anyway.
   */
  describe("a @listener interface", () => {
    const source = fixture("bad-callback");
    const found = validateApi(generateApi(source), goCfg(source));
    const messagesFor = (code: string) =>
      found.filter((d) => d.code === code).map((d) => d.message);

    // A callback that answers back parks the emitting goroutine until the answer arrives, so
    // the round trip has failure modes a fire-and-forget post does not. `@throws` is where
    // they go, and CB001 is what requires it of anything carrying a value.
    it("should require @throws of a callback that answers back (CB001)", () => {
      const messages = messagesFor("CB001");

      expect(messages).toHaveLength(2);
      expect(messages.join("\n")).toContain(
        "`Answers.ask` returns `string` but is not `@throws`",
      );
      // Both halves named, because `@optional` on a value-returning method is two reasons
      // rather than one and a message naming only the first reads like the fix is smaller
      // than it is.
      expect(messages.join("\n")).toContain(
        "`Answers.maybe` returns `bigint` and is `@optional` but is not `@throws`",
      );
    });

    // The accepted half of the same rule, pinned here so that narrowing CB001 cannot quietly
    // go too far: `=> void` with `@throws` is a two-way callback carrying an error and no
    // value, which is exactly the shape the tag is for.
    it("should accept a @throws callback that answers with an error alone", () => {
      expect(messagesFor("CB001").join("\n")).not.toContain(
        "`Answers.fallible`",
      );
      expect(messagesFor("CB006").join("\n")).not.toContain(
        "`Answers.fallible`",
      );
    });

    // The answer travels *inwards*, which is the direction `checkType` does not check a
    // return type in — so without CB006 neither of these is reported by anything at all.
    it("should reject an answer nothing can carry inwards (CB006)", () => {
      const messages = messagesFor("CB006");

      expect(messages).toHaveLength(2);

      const handle = messages.find((m) => m.includes("`Answers.pick`"));
      expect(handle).toContain("is a `@handle`");
      expect(handle).toContain("index into the library's own handle table");

      const fold = messages.find((m) => m.includes("`Answers.narrow`"));
      expect(fold).toContain("is a `@fold`");
      expect(fold).toContain("no C representation");
    });

    // Kept apart from CB001 because the author is reaching for the answer-back shape and
    // picking the spelling an ordinary method would use for it, which is a different mistake
    // from asking for an answer with nowhere to report a failure.
    it("should report an async callback separately (CB002)", () => {
      const messages = messagesFor("CB002");

      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("`Deferred.later`");
      expect(messages[0]).toContain("the future registry is for *downcalls*");
    });

    it("should report every position but an inbound parameter (CB003)", () => {
      const messages = messagesFor("CB003").join("\n");

      // A return: the library would be handing back a listener it never owned.
      expect(messages).toContain("the return type of `Runner.produce`");
      // An array: one length covers the whole array, and listeners close one at a time.
      expect(messages).toContain("parameter `all` of `Runner.many`");
      // A struct field: every field of a `GenApi` struct crosses by value.
      expect(messages).toContain("property `Bundle.sink`");
      // A listener carrying a listener: the id is allocated by the caller, inwards only.
      expect(messages).toContain("parameter `inner` of `Nested.onEach`");
    });

    it("should accept the one position that is meaningful", () => {
      expect(messagesFor("CB003").join("\n")).not.toContain("`Runner.take`");
    });

    it("should report a listener nothing can install (CB004)", () => {
      const messages = messagesFor("CB004");

      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("`Orphan`");
    });

    // `inv` and `args` are the generated accessor's own parameter and local. They are
    // reserved *only* inside a listener, because nothing else ever meets them — `args` is a
    // perfectly ordinary parameter name on an ordinary method.
    it("should reserve the accessor's locals inside a listener (API009)", () => {
      const messages = messagesFor("API009").join("\n");

      expect(messages).toContain("parameter `inv` of `Nested.onEach`");
      expect(messages).toContain("parameter `args` of `Nested.onEach`");
    });

    it("should not reserve them on an ordinary interface", () => {
      const clean = generateApi("src/go/__tests__/callback.fixtures.ts");
      clean.interfaces
        .find((i) => i.name === "Runner")
        ?.functions.push({
          name: "ordinary",
          params: [
            { name: "args", type: "string" },
            { name: "inv", type: "string" },
          ],
          returnType: "void",
          returnOptional: false,
          throws: false,
          async: false,
          scoped: false,
        });

      expect(validateApi(clean, goCfg("x")).map((d) => d.code)).not.toContain(
        "API009",
      );
    });

    // `@scoped` is the author asserting the one thing genffi cannot infer — that a method
    // does not retain the listener it is handed. Both shapes below are the tag asserting
    // nothing, which is worth reporting because a tag that quietly does nothing reads as a
    // guarantee the generated code does not give.
    it("should report a @scoped method with no listener to scope (CB005)", () => {
      expect(messagesFor("CB005").join("\n")).toContain(
        "`Runner.adrift` is `@scoped`, but it takes no `@listener` parameter",
      );
    });

    it("should report @scoped on a fold producer (CB005)", () => {
      const message = messagesFor("CB005").find((m) =>
        m.includes("`Runner.view`"),
      );

      expect(message).toContain("makes no native call");
      expect(message).toContain("retained");
    });

    it("should accept @scoped on a method that takes a listener", () => {
      const clean = "src/go/__tests__/callback.fixtures.ts";

      expect(
        validateApi(generateApi(clean), goCfg(clean)).map((d) => d.code),
      ).not.toContain("CB005");
    });

    it("should be one of four mutually exclusive tags", () => {
      const api = generateApi(fixture("bad-callback"));
      const answers = api.interfaces.find((i) => i.name === "Answers");
      answers!.handle = true;

      const codes = validateApi(api, goCfg(source)).map((d) => d.code);

      expect(codes).toContain("API006");
    });
  });

  // A clean listener definitions file has to come back silent, or the rules above are
  // rejecting the feature rather than its misuse.
  it("should accept a well-formed @listener", () => {
    const source = "src/go/__tests__/callback.fixtures.ts";

    expect(validateApi(generateApi(source), goCfg(source))).toEqual([]);
  });

  it("should report the flat C symbol namespace colliding", () => {
    // `read` and `Read` both capitalize to `Collider_Read`
    const api = generateApi(fixture("bad-api"));
    api.interfaces.push({
      name: "Collider",
      singleton: true,
      handle: false,
      fold: false,
      callback: false,
      functions: [
        {
          name: "read",
          params: [],
          returnType: "string",
          returnOptional: false,
          throws: false,
          async: false,
          scoped: false,
        },
        {
          name: "Read",
          params: [],
          returnType: "string",
          returnOptional: false,
          throws: false,
          async: false,
          scoped: false,
        },
      ],
    });

    expect(validateApi(api, goCfg("x.ts")).map((d) => d.code)).toContain(
      "API010",
    );
  });
});

// Only the Node binding can be broken by one of these, so — like JAVA001 — the rule runs
// only when its target is configured.
describe("validateNodeNames", () => {
  const source = fixture("node-reserved");
  const api = generateApi(source);

  it("should report every kind of declaration that can collide", () => {
    const diagnostics = validateApi(api, { source, ts: { api: {} } });

    expect(diagnostics.map((d) => d.code)).toEqual(Array(3).fill("NODE001"));
    expect(diagnostics.map((d) => d.message.split("`")[1])).toEqual([
      "Registration",
      "Symbol",
      "FfiError",
    ]);
  });

  it("should stay silent when only the Go target is configured", () => {
    expect(validateApi(api, goCfg(source))).toEqual([]);
  });
});

// The binding imports the model types from the definitions file itself, which a global
// `namespace GenModel` cannot provide.
describe("NODE002", () => {
  const codes = (source: string, cfg: Cfg) =>
    validateApi(generateApi(source), cfg).map((d) => d.code);
  const unexported = "examples/command-model.ts";
  const exported = "src/go/__tests__/model-type.fixtures.ts";

  it("should report a GenModel the binding cannot import", () => {
    expect(
      codes(unexported, { source: unexported, ts: { api: {} } }),
    ).toContain("NODE002");
  });

  it("should accept an exported GenModel", () => {
    expect(
      codes(exported, { source: exported, ts: { api: {} } }),
    ).not.toContain("NODE002");
  });

  it("should stay silent when the Node binding is not configured", () => {
    expect(codes(unexported, goCfg(unexported))).not.toContain("NODE002");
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
              Base: {
                interface: true,
                discriminator: "kind",
                properties: { kind: {} },
              },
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

  // MDL003 used to find the base by the literal name `Base`, so a union whose base was
  // called anything else was never checked at all — while every emitter that reads the
  // same thing already went by the `@interface` annotation.
  it("should find the base by annotation, not by the name `Base`", () => {
    const diagnostics = validateModel(
      {
        obj: {
          definitions: {
            Event: {
              Head: {
                interface: true,
                discriminator: "type",
                properties: { type: {} },
              },
              Bad: { properties: { at: {} } },
            },
          },
        },
        namespaces: ["Event"],
      },
      modelCfg("x.ts"),
    );

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL003"]);
    expect(diagnostics[0].message).toContain("`GenModel.Event.Bad`");
    expect(diagnostics[0].message).toContain("`Event.Head` is annotated");
  });

  // MDL004 and MDL005 stood here and are retired with the naming convention they
  // policed: a namespace with no discriminated base gets per-type validators and no
  // dispatcher, which is a fact about the model rather than a mistake in it.
  it("should report nothing for a namespace with no discriminated base", () => {
    expect(
      validateModel(
        {
          obj: {
            definitions: {
              Config: { A: { properties: {} } },
              Command: { OpenStore: { properties: {} } },
              Event: {
                Head: { interface: true, properties: { type: {} } },
                Started: { properties: { type: {} } },
              },
            },
          },
          namespaces: ["Config", "Command", "Event"],
        },
        { source: "x.ts", ts: { path: "out" } },
      ),
    ).toEqual([]);
  });
});

/**
 * The `extends` keyword, which the schema pass writes from the AST. Every rule here is
 * about something that would otherwise surface as a compile error in generated code —
 * except MDL009, which would compile while ignoring half of what was written.
 */
describe("validateModel inheritance", () => {
  const modelCfg: Cfg = { source: "x.ts", java: { path: "out", pkg: "x" } };

  const run = (definitions: Record<string, any>) =>
    validateModel(
      { obj: { definitions }, namespaces: Object.keys(definitions) },
      modelCfg,
    );

  it("should accept a base declared in another namespace", () => {
    expect(
      run({
        Meta: { Envelope: { properties: { kind: { type: "string" } } } },
        Command: {
          Open: {
            extends: ["Meta/Envelope"],
            properties: { kind: { type: "string" } },
          },
        },
      }),
    ).toEqual([]);
  });

  it("should report a base the model does not declare", () => {
    const diagnostics = run({
      Config: { Child: { extends: ["Config/Missing"], properties: {} } },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL006"]);
    expect(diagnostics[0].message).toContain("`Config.Missing`");
  });

  it("should report a base in a reserved namespace", () => {
    const diagnostics = run({
      Consts: { Version: { const: "1" } },
      Config: { Child: { extends: ["Consts/Version"], properties: {} } },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL006"]);
    expect(diagnostics[0].message).toContain("reserved namespace");
  });

  // The `@interface` marker is a Go interface, and an interface has no fields to inherit.
  it("should report a base annotated @interface", () => {
    const diagnostics = run({
      Command: {
        Base: { interface: true, properties: { kind: {} } },
        Open: { extends: ["Command/Base"], properties: { kind: {} } },
      },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL007"]);
    expect(diagnostics[0].message).toContain("`GenModel.Command.Open`");
  });

  it("should report a cycle once", () => {
    const diagnostics = run({
      Config: {
        A: { extends: ["Config/B"], properties: {} },
        B: { extends: ["Config/A"], properties: {} },
      },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL008", "MDL008"]);
    expect(diagnostics[0].message).toContain("inherits from itself");
  });

  it("should report every base after the first", () => {
    const diagnostics = run({
      Config: {
        A: { properties: {} },
        B: { properties: {} },
        C: { extends: ["Config/A", "Config/B"], properties: {} },
      },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL009"]);
    expect(diagnostics[0].message).toContain("`Config.A` and `Config.B`");
  });

  // Narrowing is the shape the discriminated types are built on, and it is fine: a
  // `const` renders as the same type and becomes a fixed accessor in Java.
  it("should accept a property narrowed to a const of the same type", () => {
    expect(
      run({
        Config: {
          A: { properties: { kind: { type: "string" } } },
          B: {
            extends: ["Config/A"],
            properties: { kind: { type: "string", const: "B" } },
          },
        },
      }),
    ).toEqual([]);
  });

  it("should report a property redeclared with another type", () => {
    const diagnostics = run({
      Config: {
        A: { properties: { size: { type: "string" } } },
        B: {
          extends: ["Config/A"],
          properties: { size: { type: "integer" } },
        },
      },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["MDL010"]);
    expect(diagnostics[0].message).toContain("`integer`");
    expect(diagnostics[0].message).toContain("`string`");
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
