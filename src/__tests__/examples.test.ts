import { readFileSync } from "node:fs";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateApi } from "../common/api.ts";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoMod,
  generateGoStubs,
} from "../go/index.ts";
import { generateJsonSchema } from "../json-schema/index.ts";

// resolved against the repo root, which is vitest's root
const example = (name: string) => `examples/${name}.ts`;

const examples = [
  "model",
  "command-model",
  "fold-model",
  "data-model",
  "callback-model",
];

describe.each(examples)("examples/%s.ts", (name) => {
  const source = example(name);

  // Both passes run over every example on `npm run example*`, so a file that only one
  // of them tolerates is a broken example. `fold-model` declares no `GenModel`,
  // `data-model` no `GenApi` at all, and `command-model` no `GenApi` structs — none of
  // them may throw.
  it("should survive both extraction passes", () => {
    expect(() => generateApi(source)).not.toThrow();
    expect(() => generateJsonSchema("test", source)).not.toThrow();
  });

  // A compact shape rather than the generated code: this is a regression guard on the
  // files the docs quote, and a full snapshot would churn on every emitter tweak.
  it("should extract the documented shape", () => {
    const api = generateApi(source);

    expect({
      interfaces: api.interfaces.map((i) => ({
        name: i.name,
        tags: [
          i.singleton && "singleton",
          i.handle && "handle",
          i.fold && "fold",
          i.callback && "listener",
        ].filter(Boolean),
        functions: i.functions.map((f) =>
          [
            f.name,
            f.async && "async",
            f.throws && "throws",
            f.returnOptional && "optional",
          ]
            .filter(Boolean)
            .join(" "),
        ),
      })),
      structs: api.structs.map((s) => s.name),
      enums: api.enums.map((e) => e.name),
      namespaces: generateJsonSchema("test", source).namespaces,
    }).toMatchSnapshot();
  });

  // The examples are outside `tsconfig.json`'s `include`, and they cannot simply be
  // added to it: they declare a *global* `namespace GenApi` in non-module files, so
  // one project containing all three would report duplicate members. Checking each in
  // its own program is the isolation that makes it work at all.
  it("should typecheck on its own", () => {
    const program = ts.createProgram([source], { strictNullChecks: true });
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file?.fileName.endsWith(`${name}.ts`))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));

    expect(diagnostics).toEqual([]);
  });
});

// `examples/gen-fold/` is committed, unlike the other two output directories, because
// the docs link into it by line. That only stays honest if a stale checkout fails the
// build rather than quietly disagreeing with the prose.
describe("examples/gen-fold is up to date", () => {
  const api = generateApi(example("fold-model"));
  const module = "github.com/example/blobstore";

  // mirrors the config inside examples/fold-model.ts, including the `example/` package
  // prefix that generate() prepends
  const results = [
    generateGoMod("mod", module),
    generateGoApi("api", api, "example/api", [], {}),
    generateCgoWrapper(
      "cgo",
      api,
      "example/internal/clib",
      "example/api",
      module,
      [],
      {},
      undefined,
      undefined,
      // `cgo: { init: true }` in the example's own config: the committed tree includes the
      // scaffolded factory, so the tree is a Go module that actually builds.
      { pkgImpl: "example/impl" },
    ),
    generateGoStubs("impl", api, "example/impl", "example/api", module, [], {}),
  ];

  for (const result of results) {
    for (const file of result.files) {
      it(`should match ${file.path}`, () => {
        const committed = readFileSync(
          `examples/gen-fold/${file.path}`,
          "utf8",
        );

        expect(
          file.content,
          "examples/gen-fold is stale — run `npm run example:fold` and commit the result",
        ).toBe(committed);
      });
    }
  }
});
