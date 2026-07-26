import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
      "all/go/example/internal/clib/main/Makefile",
      "all/go/example/internal/clib/main/clib.go",
      "all/go/example/model/consts.go",
      "all/go/example/model/daemonconfig.go",
      "all/go/example/model/enums.go",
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
      "all/schema/schema.json",
      "all/ts/validate.ts",
    ]);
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

      const prefix = path.endsWith("Makefile") ? "#" : "//";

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
