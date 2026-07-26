import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiType, generateApi } from "../common/api.ts";
import type { File } from "../common/io.ts";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoModel,
  generateGoStubs,
} from "../go/index.ts";
import { generateJsonSchema } from "../json-schema/index.ts";

/**
 * Compiles the generated Go. Nothing did before, and two defects (#55, #56) sat in the
 * flagship example unnoticed because the snapshots compare strings and a plausible-looking
 * string is all a broken emitter produces. A third (#43) emitted marshaling that
 * contradicted the C signatures it sat next to.
 *
 * This is a *build*, not a run, plus one round-trip test for the slice helpers — where
 * the pointer arithmetic lives and where the type checker has nothing to say.
 */
const module = "github.com/example/blobstore";
const pkg = "example";

const go = (() => {
  try {
    return execFileSync("go", ["version"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
})();

// Warm across runs — a cold cgo build is slow, and the default `~/Library/Caches` is not
// always writable from a sandboxed test runner. Override with GOCACHE to use your own.
const cache = process.env.GOCACHE ?? join(tmpdir(), "genffi-go-cache");

const root = mkdtempSync(join(tmpdir(), "genffi-go-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (dir: string, files: File[]) => {
  for (const { path, content } of files) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

/**
 * The one file a consumer is expected to write by hand: `InitLibrary` asks
 * `clib.NewInit()` for every singleton, and the generated stubs are what it hands back.
 * Derived from the api rather than hardcoded, so a fixture with different singletons
 * needs no test change.
 */
const initStub = (api: ApiType): string => {
  const singletons = api.interfaces.filter((i) => i.singleton);

  return `package clib

import (
	api "${module}/${pkg}/api"
	impl "${module}/${pkg}/impl"
)

type initStub struct{}

${singletons
  .map(
    (i) =>
      `func (initStub) ${i.name}() api.${i.name} { return impl.New${i.name}() }`,
  )
  .join("\n")}

func NewInit() initStub { return initStub{} }
`;
};

type Case = {
  /** directory name under the temp root, and the test's label */
  name: string;
  source: string;
  /** also generate the Go **model** target, i.e. the source declares a `GenModel` */
  model?: boolean;
};

const cases: Case[] = [
  { name: "example", source: "examples/model.ts", model: true },
  { name: "fold", source: "examples/fold-model.ts" },
  { name: "arrays", source: "src/go/__tests__/arrays.fixtures.ts" },
  { name: "nested", source: "src/go/__tests__/nested.fixtures.ts" },
  { name: "int", source: "src/go/__tests__/int.fixtures.ts" },
  // Async, which brings the future registry, the goroutine dispatch and the mutex-guarded
  // handle accessors — none of which the emitters can be shown to have got right by any
  // amount of string matching. Only the compiler settles it.
  { name: "async", source: "src/common/__tests__/async.fixtures.ts" },
];

const build = ({ name, source, model }: Case) => {
  const dir = join(root, name);
  const api = generateApi(source);

  write(dir, [
    ...generateGoApi("api", api, `${pkg}/api`, [], {}).files,
    ...generateCgoWrapper(
      "cgo",
      api,
      `${pkg}/internal/clib`,
      `${pkg}/api`,
      module,
      [],
      {},
    ).files,
    ...generateGoStubs("impl", api, `${pkg}/impl`, `${pkg}/api`, module, [], {})
      .files,
  ]);

  if (model) {
    const schema = generateJsonSchema("schema", source);

    write(
      dir,
      generateGoModel(
        "model",
        schema.obj,
        `${pkg}/model`,
        schema.namespaces.filter((ns) => ns !== "Consts" && ns !== "Enums"),
        {},
      ).files,
    );
  }

  writeFileSync(join(dir, "go.mod"), `module ${module}\n\ngo 1.24\n`);
  writeFileSync(join(dir, pkg, "internal/clib/init.go"), initStub(api));

  return dir;
};

const run = (dir: string, args: string[]) => {
  try {
    execFileSync("go", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GOCACHE: cache },
      stdio: "pipe",
    });
    return "";
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return `${stdout ?? ""}${stderr ?? ""}`.trim();
  }
};

// The suite skips when there is no toolchain, so that `npm test` works on a machine
// without one. CI sets this to turn the skip into a failure — otherwise a broken
// toolchain step would leave the whole check silently green.
const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find a Go toolchain", () => {
  expect(
    go,
    "GENFFI_REQUIRE_COMPILERS is set but `go` is not on PATH",
  ).toBeDefined();
});

describe.skipIf(!go)(`go build (${go})`, () => {
  it.each(cases)(
    "should compile the output of $source",
    (target) => {
      expect(run(build(target), ["build", "./..."])).toBe("");
    },
    120_000,
  );

  // A build proves the converters *type*-check. It cannot see a missing dereference or a
  // slice walked at the wrong stride, which is the half of #43 that would still have been
  // wrong with the signatures right — so the element converters are exercised for real.
  it("should round-trip every basic element type through the slice helpers", () => {
    const dir = build(cases[2]);

    writeFileSync(
      join(dir, pkg, "internal/clib/main/roundtrip_test.go"),
      roundTrip,
    );

    expect(run(dir, ["test", `./${pkg}/internal/clib/main/`])).toBe("");
  }, 120_000);
});

// `package main` is the generated wrapper's own package, so the helpers are in scope.
const roundTrip = `package main

import "testing"

func TestStringRoundTrip(t *testing.T) {
	in := []string{"a", "", "cc", "ddd"}
	out := GoMapSlice(CMapSlice(in, CElemString), len(in), GoElemString)
	if len(out) != len(in) {
		t.Fatalf("length %d, want %d", len(out), len(in))
	}
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %q, want %q", i, out[i], in[i])
		}
	}
}

func TestFloat64RoundTrip(t *testing.T) {
	in := []float64{0, -1.5, 3.25}
	out := GoMapSlice(CMapSlice(in, CElemFloat64), len(in), GoElemFloat64)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

// Above 2^53, i.e. the range that is the whole point of int64 over float64.
func TestInt64RoundTrip(t *testing.T) {
	in := []int64{0, -9007199254740993, 42}
	out := GoMapSlice(CMapSlice(in, CElemInt64), len(in), GoElemInt64)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

func TestBoolRoundTrip(t *testing.T) {
	in := []bool{true, false, true}
	out := GoMapSlice(CMapSlice(in, CElemBool), len(in), GoElemBool)
	for i := range in {
		if out[i] != in[i] {
			t.Errorf("element %d: %v, want %v", i, out[i], in[i])
		}
	}
}

// The empty case is a nil pointer rather than a zero-length allocation, so a caller
// reading it back has to rely on the length rather than on the pointer.
func TestEmptySliceIsNil(t *testing.T) {
	if CMapSlice([]string{}, CElemString) != nil {
		t.Error("want nil for an empty slice")
	}
}
`;
