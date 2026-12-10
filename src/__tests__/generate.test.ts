import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type Cfg, generate } from "../index.ts";

// The only test of the public entry point: everything else drives the individual
// generators, so nothing covered `generate()`'s target wiring or `write()` at all.
const out = mkdtempSync(join(tmpdir(), "genffi-"));

afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

// Exercises `outDir` with every target left on its default `path`, which is the layout
// the examples and the docs lead with — and the one that would silently stop being
// covered if the tests kept spelling each directory out.
const cfg = (dir: string, source = "examples/model.ts"): Cfg => ({
  source,
  outDir: `${out}/${dir}`,
  schema: {},
  ts: {},
  java: { pkg: "com.example.model", api: {} },
  go: {
    pkgPrefix: "example",
    module: "github.com/example/blobstore",
    model: { pkg: "model" },
    api: { pkg: "api" },
    cgo: { pkg: "internal/clib" },
    impl: { pkg: "impl" },
  },
});

const tree = (dir: string) =>
  readdirSync(join(out, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(out.length + 1))
    .sort();

describe("generate", () => {
  const result = generate(cfg("all"));

  it("should report nothing for examples/model.ts", () => {
    expect(result.diagnostics).toEqual([]);
  });

  it("should write every configured target, and only those", () => {
    expect(tree("all")).toEqual([
      "all/go/example/api/gen.go",
      "all/go/example/impl/gen.go",
      "all/go/example/internal/clib/main/.gitignore",
      "all/go/example/internal/clib/main/Makefile",
      "all/go/example/internal/clib/main/clib.go",
      "all/go/example/model/consts.go",
      "all/go/example/model/daemonconfig.go",
      "all/go/example/model/enums.go",
      "all/go/example/model/json.go",
      "all/go/example/model/storeconfig.go",
      "all/go/example/model/util.go",
      "all/java/com/example/model/DaemonConfig.java",
      "all/java/com/example/model/Identifiers.java",
      "all/java/com/example/model/StoreConfig.java",
      // `java.api` defaults to a package of its own, so a `GenModel` and a `GenApi` type
      // of the same name cannot silently overwrite each other (CFG010).
      "all/java/com/example/model/api/ContentType.java",
      "all/java/com/example/model/api/Ffi.java",
      "all/java/com/example/model/api/FfiException.java",
      "all/java/com/example/model/api/SourceType.java",
      "all/java/com/example/model/api/Store.java",
      "all/java/com/example/model/api/StoreCfg.java",
      "all/java/com/example/model/api/StoreSource.java",
      "all/java/com/example/model/api/StoreStatus.java",
      "all/java/com/example/model/api/Stores.java",
      "all/java/com/example/model/api/package-info.java",
      "all/schema/schema.json",
      "all/ts/validate.ts",
    ]);
  });

  // The Java target's two halves are independent, and a definitions file declaring only
  // a `GenApi` is now a configuration genffi can express: `java.pkg` selects the model
  // records, `java.api` the binding. It used to emit an `Identifiers.java` holding
  // nothing and report MDL001 telling the author to declare a `GenModel` that no target
  // would have read.
  it("should emit the Java binding alone, from a source with no GenModel", () => {
    const result = generate({
      source: "src/common/__tests__/async.fixtures.ts",
      outDir: `${out}/api-only`,
      java: { api: { pkg: "com.example.api" } },
    });

    expect(result.diagnostics).toEqual([]);
    expect(tree("api-only")).toEqual([
      "api-only/java/com/example/api/BlobReader.java",
      "api-only/java/com/example/api/Ffi.java",
      "api-only/java/com/example/api/FfiException.java",
      "api-only/java/com/example/api/ReadOnlyBlob.java",
      "api-only/java/com/example/api/Store.java",
      "api-only/java/com/example/api/StoreCfg.java",
      "api-only/java/com/example/api/Stores.java",
      "api-only/java/com/example/api/package-info.java",
    ]);
    expect(result.files.every((f) => f.target === "java.api")).toBe(true);
  });

  // The Node counterpart: `ts.api` without `schema` is the binding alone, no validators.
  it("should emit the Node binding alone, from a source with no GenModel", () => {
    const result = generate({
      source: "src/common/__tests__/async.fixtures.ts",
      outDir: `${out}/node-only`,
      ts: { api: { lib: "blobs" } },
    });

    expect(result.diagnostics).toEqual([]);
    expect(tree("node-only")).toEqual([
      "node-only/ts/api.ts",
      "node-only/ts/ffi.ts",
      "node-only/ts/runtime.ts",
      "node-only/ts/worker.ts",
    ]);
    expect(result.files.every((f) => f.target === "ts.api")).toBe(true);
    expect(readFileSync(join(out, "node-only/ts/ffi.ts"), "utf8")).toContain(
      "GENFFI_LIBRARY_BLOBS",
    );
  });

  it("should leave a target's directory absent when it is not configured", () => {
    generate({
      source: "examples/model.ts",
      outDir: `${out}/schema-only`,
      schema: {},
    });

    expect(tree("schema-only")).toEqual(["schema-only/schema/schema.json"]);
  });

  // The whole point of the returned list: `write()` has always known which files it
  // changed, and until now nothing could ask.
  it("should report every file it produced, with its status", () => {
    const first = generate({
      source: "examples/model.ts",
      outDir: `${out}/reported`,
      schema: {},
    });

    expect(first.files).toEqual([
      {
        path: `${out}/reported/schema/schema.json`,
        status: "written",
        target: "schema",
      },
    ]);

    // Same input, same bytes — so the second run reports the file and touches nothing.
    expect(
      generate({
        source: "examples/model.ts",
        outDir: `${out}/reported`,
        schema: {},
      }).files,
    ).toEqual([
      {
        path: `${out}/reported/schema/schema.json`,
        status: "unchanged",
        target: "schema",
      },
    ]);
  });

  it("should name the sub-target that produced each file", () => {
    const { files } = generate(cfg("targets"));

    expect([...new Set(files.map((f) => f.target))].sort()).toEqual([
      "go.api",
      "go.cgo",
      "go.impl",
      "go.model",
      "java",
      "java.api",
      "schema",
      "ts",
    ]);
  });
});

// `dryRun` has to answer the same question a real run does — which files would change —
// without leaving anything behind. A dry run that reported "unchanged" because it had
// written the file on a previous line would be worse than useless.
describe("dryRun", () => {
  it("should report what it would write, and write nothing", () => {
    const { files } = generate({ ...cfg("dry"), dryRun: true });

    expect(files.length).toBeGreaterThan(20);
    expect(files.every((f) => f.status === "written")).toBe(true);
    expect(existsSync(join(out, "dry"))).toBe(false);
  });

  // Against a tree that is already up to date it must say so, rather than claiming every
  // file as a change.
  it("should report unchanged against an existing tree", () => {
    const { files } = generate({ ...cfg("all"), dryRun: true });

    expect(files.every((f) => f.status === "unchanged")).toBe(true);
  });
});

describe("write", () => {
  // The positive half of the comparison below: the first run writes everything, and says
  // so. Asserted on its own directory, because the shared one has already been written.
  it("should report UPDATED for every file of a first run", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      generate({ ...cfg("fresh"), verbose: true });

      const messages = log.mock.calls
        .map((call) => call[0] as string)
        .join("\n");

      expect(messages).toContain("schema.json: UPDATED");
      expect(messages).toContain("validate.ts: UPDATED");
      expect(messages).not.toContain("NO CHANGES");
    } finally {
      log.mockRestore();
    }
  });

  // Rewriting a byte-identical file would churn every consumer's build timestamps, so
  // `write` compares first. `verbose` is what makes the decision observable.
  it("should report NO CHANGES for a second identical run", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      generate({ ...cfg("all"), verbose: true });

      const messages = log.mock.calls
        .map((call) => call[0] as string)
        .join("\n");

      expect(messages).toContain("schema.json: NO CHANGES");
      expect(messages).toContain("validate.ts: NO CHANGES");
      expect(messages).not.toContain("UPDATED");
    } finally {
      log.mockRestore();
    }
  });

  it("should stay silent without verbose", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      generate(cfg("all"));

      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

describe("strict", () => {
  const apiProblem = (dir: string): Cfg => ({
    source: "src/json-schema/__tests__/model-only.fixtures.ts",
    outDir: `${out}/${dir}`,
    go: {
      pkgPrefix: "example",
      module: "github.com/example/blobstore",
      api: { pkg: "api" },
    },
  });

  // The documented default: a new rule can never break an existing build. The input is
  // checked, the diagnostics come back, and generation happens anyway.
  it("should generate despite diagnostics when off", () => {
    const { diagnostics } = generate(apiProblem("lax"));

    expect(diagnostics.map((d) => d.code)).toEqual(["API001"]);
    expect(tree("lax")).toEqual(["lax/go/example/api/gen.go"]);
  });

  it("should abort on the same input when on", () => {
    expect(() => generate({ ...apiProblem("strict"), strict: true })).toThrow(
      /API001/,
    );
  });

  // A configuration problem is fatal before any generator runs, so nothing is written
  // even with `strict` off — the input was never read.
  it("should return early on a bad config without writing", () => {
    const { diagnostics, files } = generate({
      source: "examples/model.ts",
      outDir: `${out}/empty-go`,
      go: { module: "github.com/example/blobstore" },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["CFG011"]);
    expect(files).toEqual([]);
    expect(existsSync(join(out, "empty-go"))).toBe(false);
  });
});

// `go.cgo.init` is the one file genffi hands over: `InitLibrary` calls it and only the
// consumer knows what each getter returns, so it is written once and then left alone.
// Everything else in this file is asserted the other way round — regenerated on every run —
// which is exactly why this one needs its own tests.
describe("the factory scaffold", () => {
  const scaffoldCfg = (dir: string): Cfg => ({
    source: "examples/fold-model.ts",
    outDir: `${out}/${dir}`,
    go: {
      pkgPrefix: "example",
      module: "github.com/example/blobstore",
      api: {},
      cgo: { init: true },
      impl: {},
    },
  });

  const path = "go/example/internal/clib/init.go";

  it("should write the factory, wired to the generated stubs", () => {
    const { files } = generate(scaffoldCfg("scaffold"));
    const scaffold = files.find((f) => f.path.endsWith("init.go"));

    expect(scaffold).toEqual({
      path: join(out, "scaffold", path),
      status: "written",
      target: "go.cgo",
    });

    const content = readFileSync(join(out, "scaffold", path), "utf8");

    expect(content).toContain(
      "func (initStub) Stores() api.Stores { return impl.NewStores() }",
    );
    expect(content).toContain("func NewInit() initStub");
  });

  // The point of the whole feature: a consumer's edit survives, and does not read as staleness
  // either. The banner is kept, which is the realistic shape — the fingerprint in it is
  // compared against the scaffold genffi *would* write, never against the body below it, so
  // rewriting every line of that body is still `skipped`.
  it("should leave an edited scaffold alone, and say so", () => {
    const full = join(out, "scaffold-edited", path);

    generate(scaffoldCfg("scaffold-edited"));

    const mine = readFileSync(full, "utf8").replace(
      "return impl.NewStores()",
      "return myStores{}",
    );
    writeFileSync(full, mine);

    const { files } = generate(scaffoldCfg("scaffold-edited"));

    expect(files.find((f) => f.path.endsWith("init.go"))?.status).toBe(
      "skipped",
    );
    expect(readFileSync(full, "utf8")).toBe(mine);
  });

  // The other half of that: an edit is not drift, but the definitions moving *is*. Here the
  // factory name changes, so the scaffold genffi would write now differs from the one on
  // disk — reported, never rewritten, because the file is the consumer's.
  it("should report a scaffold the definitions have moved past", () => {
    const full = join(out, "scaffold-drift", path);

    generate(scaffoldCfg("scaffold-drift"));

    const before = readFileSync(full, "utf8");
    const moved = scaffoldCfg("scaffold-drift");

    const { files } = generate({
      ...moved,
      go: { ...moved.go!, cgo: { init: true, factory: "Bootstrap" } },
    });

    expect(files.find((f) => f.path.endsWith("init.go"))?.status).toBe(
      "drifted",
    );
    expect(readFileSync(full, "utf8")).toBe(before);
  });

  // A file genffi did not scaffold — the migration case, where a hand-written factory was
  // moved into place — carries no fingerprint, so there is nothing to compare and nothing is
  // claimed. Silence rather than a guess: reporting drift here would be reporting it against
  // a file whose original genffi never saw.
  it("should claim nothing about a file it did not scaffold", () => {
    const full = join(out, "scaffold-foreign", path);

    generate(scaffoldCfg("scaffold-foreign"));
    writeFileSync(full, "package clib\n\n// hand-written, no banner\n");

    const { files } = generate(scaffoldCfg("scaffold-foreign"));

    expect(files.find((f) => f.path.endsWith("init.go"))?.status).toBe(
      "skipped",
    );
  });

  // The banner is the file's own account of what it is, and every *other* generated file
  // says DO NOT EDIT — which `go vet`, `golangci-lint` and coverage tooling all key on to
  // skip a file. On a file whose purpose is to be edited it would be a lie told to the
  // reader and to the tooling at once.
  it("should not claim DO NOT EDIT", () => {
    const content = readFileSync(join(out, "scaffold", path), "utf8");

    expect(content.split("\n")[0]).toBe(
      "// Scaffolded by genffi. Yours to edit.",
    );
    expect(content).not.toContain("DO NOT EDIT");
  });

  // Off unless asked for: a project that already has its factory in that package under any
  // other filename would get a second declaration of `NewInit` and stop compiling.
  it("should not be written unless go.cgo.init is set", () => {
    generate({
      ...scaffoldCfg("no-scaffold"),
      go: { ...scaffoldCfg("no-scaffold").go!, cgo: {} },
    });

    expect(existsSync(join(out, "no-scaffold", path))).toBe(false);
  });
});

// The third scaffold, and the one that makes a fresh output tree a Go module at all rather
// than a directory the toolchain refuses to look at. `go-build.test.ts` compiles this exact
// file for every fixture, which is the only way to know that a banner inside a *structured*
// file is still something the toolchain accepts.
describe("the module scaffold", () => {
  const modCfg = (
    dir: string,
    module = "github.com/example/blobstore",
  ): Cfg => ({
    source: "examples/fold-model.ts",
    outDir: `${out}/${dir}`,
    go: { pkgPrefix: "example", module, mod: {}, api: {} },
  });

  const path = "go/go.mod";

  // At the Go target's own directory, not next to the packages: `go.module` names the module
  // root, and an import is `<module>/<pkgPrefix><pkg>`, so the tree hangs off exactly there.
  it("should write go.mod at the module root", () => {
    const { files } = generate(modCfg("mod"));

    expect(files.find((f) => f.target === "go.mod")).toEqual({
      path: join(out, "mod", path),
      status: "written",
      target: "go.mod",
    });

    const content = readFileSync(join(out, "mod", path), "utf8");

    expect(content).toContain("module github.com/example/blobstore");
    expect(content).toContain("go 1.24");
    // Two directives and nothing else: the emitted Go imports this module and the standard
    // library only, so a `require` would be an invention. Asserted per line, since the note
    // above talks *about* requires.
    expect(content.split("\n").filter((line) => /^[a-z]/.test(line))).toEqual([
      "module github.com/example/blobstore",
      "go 1.24",
    ]);
    expect(content.split("\n")[0]).toBe(
      "// Scaffolded by genffi. Yours to edit.",
    );
  });

  it("should take a go directive from the config", () => {
    generate({
      ...modCfg("mod-version"),
      go: { ...modCfg("mod-version").go!, mod: { version: "1.25" } },
    });

    expect(readFileSync(join(out, "mod-version", path), "utf8")).toContain(
      "go 1.25",
    );
  });

  // The point of it being a scaffold: `go mod tidy` and every `require` the consumer adds
  // survive, because genffi never writes the file a second time.
  it("should leave a tidied go.mod alone", () => {
    const full = join(out, "mod-tidied", path);

    generate(modCfg("mod-tidied"));

    const mine = `${readFileSync(full, "utf8")}\nrequire github.com/example/dep v1.2.3\n`;
    writeFileSync(full, mine);

    const { files } = generate(modCfg("mod-tidied"));

    expect(files.find((f) => f.target === "go.mod")?.status).toBe("skipped");
    expect(readFileSync(full, "utf8")).toBe(mine);
  });

  // The payoff of fingerprinting this one in particular. Renaming `go.module` rewrites every
  // generated import, and the frozen go.mod would go on declaring the old path — a build
  // failure that says nothing about the rename.
  it("should report drift when go.module is renamed", () => {
    generate(modCfg("mod-renamed"));

    const { files } = generate(
      modCfg("mod-renamed", "github.com/example/other"),
    );

    expect(files.find((f) => f.target === "go.mod")?.status).toBe("drifted");
    expect(readFileSync(join(out, "mod-renamed", path), "utf8")).toContain(
      "module github.com/example/blobstore",
    );
  });

  it("should not be written unless go.mod is configured", () => {
    generate({
      source: "examples/fold-model.ts",
      outDir: `${out}/no-mod`,
      go: {
        pkgPrefix: "example",
        module: "github.com/example/blobstore",
        api: {},
      },
    });

    expect(existsSync(join(out, "no-mod", path))).toBe(false);
  });
});

// `go.impl.scaffold` is the same treatment for the other fill-in-the-blanks file, with one
// difference that decides whether it is safe at all: the rewrite it replaces *did something*
// — it reported a method nobody had implemented — so the scaffolded form has to carry that
// job somewhere else. It carries it in the pins, which `go-build.test.ts` shows failing.
describe("the scaffolded stubs", () => {
  const implCfg = (dir: string, scaffold: boolean): Cfg => ({
    source: "examples/fold-model.ts",
    outDir: `${out}/${dir}`,
    go: {
      pkgPrefix: "example",
      module: "github.com/example/blobstore",
      api: {},
      impl: scaffold ? { scaffold: true } : {},
    },
  });

  const impl = "go/example/impl/impl.go";
  const gen = "go/example/impl/gen.go";

  it("should write impl.go, pinned to each interface, and no gen.go", () => {
    const { files } = generate(implCfg("stubs-scaffold", true));

    expect(files.find((f) => f.target === "go.impl")).toEqual({
      path: join(out, "stubs-scaffold", impl),
      status: "written",
      target: "go.impl",
    });
    expect(existsSync(join(out, "stubs-scaffold", gen))).toBe(false);

    const content = readFileSync(join(out, "stubs-scaffold", impl), "utf8");

    // One per interface, `@handle` and `@fold` included — those are the ones nothing else in
    // a generated tree ever uses as an `api.X`.
    for (const name of ["Stores", "Store", "BlobReader", "WritableBlob"]) {
      expect(content).toContain(`var _ api.${name} = (*${name})(nil)`);
    }

    expect(content.split("\n")[0]).toBe(
      "// Scaffolded by genffi. Yours to edit.",
    );
    expect(content).not.toContain("DO NOT EDIT");
    expect(content).not.toContain("rewritten on every");
  });

  // Implementing a method is what this file is for, so it must not read as staleness: the
  // fingerprint is compared against the scaffold genffi would write, not against the body.
  it("should leave a filled-in impl.go alone", () => {
    const full = join(out, "stubs-edited", impl);

    generate(implCfg("stubs-edited", true));

    const mine = readFileSync(full, "utf8").replaceAll(
      'panic("not implemented yet")',
      "return nil",
    );
    writeFileSync(full, mine);

    const { files } = generate(implCfg("stubs-edited", true));

    expect(files.find((f) => f.target === "go.impl")?.status).toBe("skipped");
    expect(readFileSync(full, "utf8")).toBe(mine);
  });

  // The case the pins cannot cover on their own. They stop the *compiler* on a method the
  // frozen file is missing, which is the important half — but a renamed or removed interface
  // leaves a pin naming a type nobody declares any more, and the error then talks about the
  // symbol rather than about the file being behind. This says it in genffi's own words.
  it("should report a scaffold the definitions have moved past", () => {
    const full = join(out, "stubs-drift", impl);

    generate(implCfg("stubs-drift", true));

    const before = readFileSync(full, "utf8");
    const { files } = generate({
      ...implCfg("stubs-drift", true),
      source: "examples/model.ts",
    });

    expect(files.find((f) => f.target === "go.impl")?.status).toBe("drifted");
    expect(readFileSync(full, "utf8")).toBe(before);
  });

  // Unset is the behavior every existing consumer has: `gen.go`, rewritten, banner and all.
  // Flipping that silently would freeze a file they have never treated as theirs.
  it("should keep rewriting gen.go when unset", () => {
    generate(implCfg("stubs-rewritten", false));

    const content = readFileSync(join(out, "stubs-rewritten", gen), "utf8");

    expect(existsSync(join(out, "stubs-rewritten", impl))).toBe(false);
    expect(content.split("\n")[0]).toBe(
      "// Code generated by genffi. DO NOT EDIT.",
    );
    expect(content).toContain("rewritten on every");
    expect(content).not.toContain("var _ api.");
  });
});

// Every file genffi writes says so, on its first line, in the form the language's own
// tooling recognizes. Asserted over the whole tree of a real run rather than per target,
// because the failure mode is a *new* emitter that forgets — which a per-target test by
// definition would not have.
describe("the generated banner", () => {
  const marker = "Code generated by genffi. DO NOT EDIT.";

  it("should open every file of every target", () => {
    const files = tree("all");

    // A guard on the guard: an empty tree would pass the loop vacuously.
    expect(files.length).toBeGreaterThan(20);

    for (const path of files) {
      const content = readFileSync(join(out, path), "utf8");

      // JSON has no comments, so the schema carries the same sentence as the one
      // annotation the format does have.
      if (path.endsWith(".json")) {
        expect(JSON.parse(content).$comment, path).toBe(marker);
        continue;
      }

      // The two files whose language does not have `//`: make and gitignore both take `#`.
      const prefix = /Makefile$|\.gitignore$/.test(path) ? "#" : "//";

      expect(content.split("\n")[0], path).toBe(`${prefix} ${marker}`);
    }
  });

  // Go's spelling is load-bearing: `go vet`, `golangci-lint` and coverage tooling skip a
  // file whose first non-comment line is preceded by exactly this pattern. A banner that
  // reads the same to a human but does not match is worth nothing to them.
  it("should match the pattern Go tooling keys on, ahead of the package clause", () => {
    for (const path of tree("all").filter((p) => p.endsWith(".go"))) {
      const lines = readFileSync(join(out, path), "utf8").split("\n");

      expect(lines[0], path).toMatch(/^\/\/ Code generated .* DO NOT EDIT\.$/);
      expect(
        lines.findIndex((line) => line.startsWith("package ")),
        `${path}: the banner has to come before the package clause`,
      ).toBeGreaterThan(0);
    }
  });

  // The stubs are the one target a consumer is invited to fill in, so the bare banner
  // would be half the story — while still being true, because the file is rewritten.
  it("should say more than DO NOT EDIT on the implementation stubs", () => {
    const stubs = readFileSync(join(out, "all/go/example/impl/gen.go"), "utf8");

    expect(stubs.split("\n")[0]).toBe(`// ${marker}`);
    expect(stubs).toContain("rewritten on every");
  });
});

// A file that does not typecheck is the one input that stops the pipeline outright: an
// unresolved type name is capitalized, so it passes the only test the emitters apply
// before treating a name as a declared struct, and every target downstream would emit a
// reference to something nobody declared. Unlike an API diagnostic, this one returns
// early whether or not `strict` is set.
//
// It also pins the *stage order*. `typescript-json-schema` builds its generator with
// `ignoreErrors` off, so running the schema pass first turns this input into
// `Failed to create schema generator` — no code, no file, no line — and this gate never
// runs at all. Move `analyzeSource` back below it and both tests below fail.
describe("a source that does not typecheck", () => {
  const badTs = (dir: string): Cfg => ({
    source: "src/common/__tests__/type-error.fixtures.ts",
    outDir: `${out}/${dir}`,
    go: {
      pkgPrefix: "example",
      module: "github.com/example/blobstore",
      api: { pkg: "api" },
    },
  });

  it("should report TS001 and write nothing, even with strict off", () => {
    const { diagnostics } = generate(badTs("ts-error"));

    expect(diagnostics.map((d) => d.code)).toEqual(["TS001"]);
    expect(diagnostics[0].message).toContain("StoreCfg");
    expect(existsSync(join(out, "ts-error"))).toBe(false);
  });

  it("should abort on the same input when on", () => {
    expect(() =>
      generate({ ...badTs("ts-error-strict"), strict: true }),
    ).toThrow(/TS001/);
    expect(existsSync(join(out, "ts-error-strict"))).toBe(false);
  });
});

// The emitted validator used to import a barrel that genffi never generates (#47) and
// a `./schema.json` that the schema target writes somewhere else entirely (#52), so it
// could not be executed. This is the outside check: every path it imports has to exist
// on disk once the run that emitted it is done.
describe("the emitted validator's imports", () => {
  const importsOf = (dir: string) =>
    [
      ...readFileSync(join(out, dir, "validate.ts"), "utf8").matchAll(
        /^import [^"]*from "([^"]*)"/gm,
      ),
    ].map((match) => match[1]);

  it("should import only paths that the same run wrote", () => {
    const dir = join(out, "all", "ts");
    const specifiers = importsOf(join("all", "ts"));

    // `ajv` is the one non-relative import, and it is a dependency of the generated
    // file rather than a file this run emits.
    expect(specifiers).toEqual(["ajv", "../schema/schema.json"]);

    for (const specifier of specifiers.filter((s) => s.startsWith("."))) {
      expect(existsSync(join(dir, specifier))).toBe(true);
    }
  });

  // Only `generate()` sees both `basePath`s, so only it can resolve one against the
  // other — and the three shapes it has to get right are a sibling directory (above), the
  // same directory, and a directory below. All three have to come out as a *relative*
  // specifier: a bare `schema.json` would resolve as a package.
  const layouts: [string, string, string, string][] = [
    ["the same directory", "same", "same", "./schema.json"],
    ["a directory below", "below", "below/schema", "./schema/schema.json"],
    ["a directory above", "above/ts", "above", "../schema.json"],
  ];

  it.each(layouts)(
    "should reach a schema target in %s",
    (_what, tsDir, schemaDir, expected) => {
      generate({
        source: "examples/model.ts",
        ts: { path: join(out, tsDir) },
        schema: { path: join(out, schemaDir) },
      });

      expect(importsOf(tsDir)).toEqual(["ajv", expected]);
      expect(existsSync(join(out, tsDir, expected))).toBe(true);
    },
  );
});
