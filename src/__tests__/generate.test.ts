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

const cfg = (dir: string, source = "examples/model.ts"): Cfg => ({
  source,
  schema: { basePath: `${out}/${dir}/schema` },
  ts: { basePath: `${out}/${dir}/ts` },
  java: { basePath: `${out}/${dir}/java`, pkg: "com.example.model", api: {} },
  go: {
    basePath: `${out}/${dir}/go`,
    pkg: "example",
    module: "github.com/example/blobstore",
    filePrefixes: {},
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
      "all/java/com/example/model/api/BlobReader.java",
      "all/java/com/example/model/api/CommandHandler.java",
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
      schema: { basePath: `${out}/schema-only/schema` },
    });

    expect(tree("schema-only")).toEqual(["schema-only/schema/schema.json"]);
  });
});

describe("write", () => {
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
    go: {
      basePath: `${out}/${dir}/go`,
      pkg: "example",
      module: "github.com/example/blobstore",
      filePrefixes: {},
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
  // even with `strict` off — there is nowhere to write it to.
  it("should return early on a bad config without writing", () => {
    const { diagnostics } = generate({
      source: "examples/model.ts",
      schema: { basePath: "" },
    });

    expect(diagnostics.map((d) => d.code)).toEqual(["CFG005"]);
  });
});

// The emitted validator used to import a barrel that genffi never generates (#47) and
// a `./schema.json` that the schema target writes somewhere else entirely (#52), so it
// could not be executed. This is the outside check: every path it imports has to exist
// on disk once the run that emitted it is done.
describe("the emitted validator's imports", () => {
  it("should import only paths that the same run wrote", () => {
    const dir = join(out, "all", "ts");
    const content = readFileSync(join(dir, "validate.ts"), "utf8");
    const specifiers = [
      ...content.matchAll(/^import [^"]*from "([^"]*)"/gm),
    ].map((match) => match[1]);

    // `ajv` is the one non-relative import, and it is a dependency of the generated
    // file rather than a file this run emits.
    expect(specifiers).toEqual(["ajv", "../schema/schema.json"]);

    for (const specifier of specifiers.filter((s) => s.startsWith("."))) {
      expect(existsSync(join(dir, specifier))).toBe(true);
    }
  });
});
