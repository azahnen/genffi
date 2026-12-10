import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateNodeApi } from "../api.ts";

/**
 * String comparison over the Node binding, plus a strict `tsc` pass over it.
 *
 * Neither runs it — `node-build.test.ts` does that. The snapshot catches a change nobody
 * meant to make; the compile catches code a consumer's stricter `tsconfig` would reject.
 */
const generate = (source: string, modelImport?: string) =>
  generateNodeApi("ts", generateApi(source), "demo", modelImport);

const file = (files: { path: string; content: string }[], name: string) =>
  files.find((f) => f.path === name)?.content ?? "";

const binding = generate("src/java/__tests__/binding.fixtures.ts").files;
const full = generate("src/__tests__/ffm.fixtures.ts").files;

describe("generateNodeApi", () => {
  it("should leave out the worker and its runtime support when nothing is async", () => {
    expect(binding.map((f) => f.path)).toEqual([
      "api.ts",
      "ffi.ts",
      "runtime.ts",
    ]);
    expect(full.map((f) => f.path)).toEqual([
      "api.ts",
      "ffi.ts",
      "runtime.ts",
      "worker.ts",
    ]);
  });

  it("should match the snapshot", () => {
    for (const f of binding) {
      expect(f.content).toMatchSnapshot(f.path);
    }
  });

  // koffi's own async mode runs on the libuv threadpool, which a blocking upcall drain
  // would starve; the design moves every blocking call onto a worker instead.
  it("should never use koffi's async mode", () => {
    for (const f of full) {
      expect(f.content).not.toContain(".async(");
    }
  });

  it("should declare every native function by its C prototype", () => {
    const ffi = file(full, "ffi.ts");

    expect(ffi).toContain('lib.func("void InitLibrary(void)")');
    expect(ffi).toContain(
      'lib.func("int64_t Factory_Open(demo_Bundle bundle)")',
    );
    expect(ffi).toMatch(/lib\.func\("void \*\w+_Await\(int64_t/);
  });

  // A two-way listener answers through the main thread, so a downcall that can trigger one
  // must not block it.
  it("should make a downcall taking a two-way listener a Promise on a call worker", () => {
    const api = file(full, "api.ts");

    expect(api).toMatch(/runtime\$\.call\("\w+"/);
    expect(file(full, "ffi.ts")).toContain("export const blocking");
  });

  it("should overload a @scoped method to return a Promise when given a listener", () => {
    expect(file(full, "api.ts")).toContain("runtime$.scoped(");
  });

  it("should refuse an api with model types and nowhere to import them from", () => {
    expect(() => generate("src/go/__tests__/model-type.fixtures.ts")).toThrow(
      /GenModel/,
    );
  });
});

// Under node_modules so `koffi` and `@types/node` resolve from the generated files.
const cache = resolve("node_modules/.cache/genffi-node-api");

const STRICT: ts.CompilerOptions = {
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  allowImportingTsExtensions: true,
  noEmit: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  target: ts.ScriptTarget.ESNext,
  lib: ["lib.esnext.d.ts"],
  types: ["node"],
};

const compile = (name: string, source: string) => {
  const dir = join(cache, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "ts"), { recursive: true });
  copyFileSync(source, join(dir, "model.ts"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');

  for (const f of generate(join(dir, "model.ts"), "../model.ts").files) {
    writeFileSync(join(dir, "ts", f.path), f.content);
  }
  const program = ts.createProgram([join(dir, "ts", "api.ts")], STRICT);

  // The definitions file is the consumer's own, and a namespace with enums in it is not
  // erasable syntax; only it is exempt.
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file?.fileName !== join(dir, "model.ts"))
    .map((d) => {
      const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      if (!d.file || d.start === undefined) return message;
      const { line } = d.file.getLineAndCharacterOfPosition(d.start);
      return `${d.file.fileName.slice(dir.length + 1)}:${line + 1} ${message}`;
    });
};

describe("the generated binding under a strict tsconfig", () => {
  it.each([
    ["binding", "src/java/__tests__/binding.fixtures.ts"],
    ["ffm", "src/__tests__/ffm.fixtures.ts"],
    ["model-type", "src/go/__tests__/model-type.fixtures.ts"],
    ["arrays", "src/go/__tests__/arrays.fixtures.ts"],
    ["nested", "src/go/__tests__/nested.fixtures.ts"],
    ["int", "src/go/__tests__/int.fixtures.ts"],
    ["fold", "src/go/__tests__/fold.fixtures.ts"],
    ["async", "src/common/__tests__/async.fixtures.ts"],
    ["callback", "src/go/__tests__/callback.fixtures.ts"],
    ["examples-model", "examples/model.ts"],
    ["examples-fold", "examples/fold-model.ts"],
  ])("should compile %s without diagnostics", (name, source) => {
    expect(compile(name, source)).toEqual([]);
  });
});
