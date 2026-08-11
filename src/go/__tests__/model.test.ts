import { describe, expect, it } from "vitest";
import { constsNs, enumsNs } from "../../common/schema.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";
import { generateGoModel } from "../model.ts";

// resolved against the repo root, which is vitest's root
const schema = generateJsonSchema("test", "src/go/__tests__/model.fixtures.ts");

// what `generate()` passes: every namespace except the two reserved ones
const dataNs = schema.namespaces.filter(
  (ns) => ns !== constsNs && ns !== enumsNs,
);

const run = (filePrefixes: Record<string, string> = {}) =>
  generateGoModel("go", schema.obj, "example/model", dataNs, filePrefixes);

const result = run();
const fileOf = (name: string) =>
  result.files.find((file) => file.path === `example/model/${name}.go`)
    ?.content as string;

/** The field lines of a `type X struct { … }` block. */
const fieldsOf = (name: string, type: string) =>
  fileOf(name)
    .match(new RegExp(`type ${type} struct \\{([^}]*)\\}`))?.[1]
    .trim()
    .split("\n")
    .map((line) => line.trim());

describe("generateGoModel", () => {
  it("should emit one lowercased file per type, plus json, consts, enums and util", () => {
    expect(result.name).toBe("go");
    expect(result.files.map((file) => file.path)).toEqual([
      "example/model/storeconfig.go",
      "example/model/daemonconfig.go",
      // the namespace's interface comes before the structs that implement it
      "example/model/base.go",
      "example/model/openstore.go",
      "example/model/either.go",
      "example/model/left.go",
      "example/model/right.go",
      "example/model/json.go",
      "example/model/consts.go",
      "example/model/enums.go",
      "example/model/util.go",
    ]);
  });

  it("should prefix a namespace's files when asked", () => {
    expect(run({ Command: "cmd_" }).files.map((file) => file.path)).toContain(
      "example/model/cmd_openstore.go",
    );
  });

  it("should name the package after the last path element", () => {
    expect(fileOf("storeconfig")).toContain("package model");
  });

  it("should not emit a struct for a member of a reserved namespace", () => {
    expect(fileOf("version")).toBeUndefined();
    expect(fileOf("loglevel")).toBeUndefined();
  });
});

describe("generateDataStruct", () => {
  it("should map every shape and tag it with the JSON name", () => {
    expect(fieldsOf("daemonconfig", "DaemonConfig")).toEqual([
      'Host string `json:"host"`',
      'Port float64 `json:"port"`',
      'Capacity int64 `json:"capacity"`',
      'Tags []string `json:"tags"`',
      'Primary StoreConfig `json:"primary"`',
      'Stores []StoreConfig `json:"stores"`',
    ]);
  });

  it("should reference an enum by its Go type name", () => {
    expect(fieldsOf("storeconfig", "StoreConfig")).toContain(
      'Level LogLevel `json:"level"`',
    );
  });

  // A `@default` makes the constructor parameter a pointer so that "absent" is
  // distinguishable from the zero value; the field itself stays a plain value.
  it("should take a @default as a pointer and fill it in", () => {
    expect(fileOf("storeconfig")).toContain("enabled *bool,");
    expect(fileOf("storeconfig")).toContain(
      "if enabled == nil { enabled = ptr[bool](true) }",
    );
    expect(fileOf("storeconfig")).toContain("Enabled: *enabled,");
    expect(fieldsOf("storeconfig", "StoreConfig")).toContain(
      'Enabled bool `json:"enabled"`',
    );
  });

  it("should set a const property in the literal instead of taking it", () => {
    expect(fileOf("openstore")).toContain(
      "func NewOpenStore(\n  src string,\n)",
    );
    expect(fileOf("openstore")).toContain('Kind: "OpenStore",');
  });

  it("should emit the ptr helper the defaults rely on", () => {
    expect(fileOf("util")).toContain("func ptr[T any](t T) *T { return &t }");
  });
});

describe("generateInterface", () => {
  // A marker `@interface` becomes a real Go interface, and every struct in its namespace
  // both implements it and is constructed as it — that is how a discriminated union is
  // carried in Go, which has no union type.
  it("should emit a marker interface and wire its namespace's structs to it", () => {
    expect(fileOf("base")).toContain(
      "type Base interface {\n  IsBase() bool\n}",
    );
    expect(fileOf("openstore")).toContain(
      "func (self *OpenStore) IsBase() bool {\n  return true\n}",
    );
    expect(fileOf("openstore")).toContain(") Base {");
  });

  // An `@interface` over a *union* arrives as `anyOf` and takes the other branch:
  // embedded pointers, one per member. There is no method to implement, so the members
  // stay plain structs returning themselves.
  it("should emit embedded pointers for an anyOf interface", () => {
    expect(fileOf("either")).toContain(
      "type Either struct {\n  *Left\n  *Right\n}",
    );
    expect(fileOf("left")).not.toContain("IsEither");
    expect(fileOf("left")).toContain(") *Left {");
  });
});

describe("generateConsts and generateEnums", () => {
  it("should render a const with its type", () => {
    expect(fileOf("consts")).toContain('const Version string = "1"');
  });

  // Enum members are named `<Enum><Member>` so that two enums can share a member name.
  it("should render an enum as a string type plus one const per member", () => {
    expect(fileOf("enums")).toContain("type LogLevel string");
    expect(fileOf("enums")).toContain('LogLevelDEBUG LogLevel = "DEBUG"');
    expect(fileOf("enums")).toContain('LogLevelERROR LogLevel = "ERROR"');
  });
});

// The two defects that made `examples/gen/` fail `go build` until 2026-07-26. Kept as
// named regression tests rather than folded into the assertions above, because both were
// invisible to a string-comparing snapshot — the output looked perfectly plausible.
// `src/__tests__/go-build.test.ts` is the standing check.
describe("regressions (#55, #56)", () => {
  // #55. `generateFile` lowercases for the *file* name, and used to hand the lowercased
  // name to the generator as well — so the struct was declared `Storeconfig` while every
  // `$ref` to it rendered the schema's own casing and did not resolve.
  it("should declare a struct under the name it is referenced by", () => {
    expect(fileOf("storeconfig")).toContain("type StoreConfig struct");
    expect(fieldsOf("daemonconfig", "DaemonConfig")).toContain(
      'Primary StoreConfig `json:"primary"`',
    );
    // the lowercasing is still the file naming convention, just not the type's
    expect(result.files.map((file) => file.path)).toContain(
      "example/model/storeconfig.go",
    );
  });

  // #56. `ptr(8080)` infers `*int` against a `*float64` field — every TypeScript `number`
  // is a `float64`. Instantiating `ptr` explicitly converts the untyped constant instead,
  // and does the same job for a named type.
  it("should instantiate ptr with the field's own type", () => {
    expect(fileOf("daemonconfig")).toContain("port *float64,");
    expect(fileOf("daemonconfig")).toContain(
      "if port == nil { port = ptr[float64](8080) }",
    );
  });
});

describe("the generated package", () => {
  it("should match the snapshot", () => {
    expect(
      result.files
        .map((file) => `----- ${file.path}\n${file.content}`)
        .join(""),
    ).toMatchSnapshot();
  });
});

/**
 * `extends` / `A & {…}`, which the schema pass records as the `extends` keyword and this
 * target renders as an embedded struct. The fixture is shared with the Java target and
 * with both compile suites, because the question each one answers is different: here it
 * is *what* is emitted, and in `src/__tests__/go-build.test.ts` that it builds.
 */
describe("generateGoModel inheritance", () => {
  const inherited = generateJsonSchema(
    "test",
    "src/common/__tests__/inherit.fixtures.ts",
  );
  const result = generateGoModel(
    "go",
    inherited.obj,
    "example/model",
    inherited.namespaces.filter((ns) => ns !== constsNs && ns !== enumsNs),
  );
  const fileOf = (name: string) =>
    result.files.find((file) => file.path === `example/model/${name}.go`)
      ?.content as string;
  const fields = (name: string, type: string) =>
    fileOf(name)
      .match(new RegExp(`type ${type} struct \\{([^}]*)\\}`))?.[1]
      .trim()
      .split("\n")
      .map((line) => line.trim());

  it("should embed the base and declare only its own fields", () => {
    expect(fields("localstore", "LocalStore")).toEqual([
      "Store",
      'Path string `json:"path"`',
    ]);
  });

  it("should embed the base of an intersection the same way", () => {
    expect(fields("remotestore", "RemoteStore")).toEqual([
      "Store",
      'Host string `json:"host"`',
      'Retries int `json:"retries"`',
    ]);
  });

  // No `json` tag on the embedded field: an anonymous struct field is one `encoding/json`
  // inlines, so the payload is the same object it was when the subtype carried every
  // inherited property itself.
  it("should leave the embedded field untagged", () => {
    expect(fileOf("localstore")).not.toContain("Store `json:");
  });

  // The subtype cannot override an embedded field, only shadow it — which is what
  // `encoding/json` prefers too, so the narrowed `kind` keeps its place on the wire.
  it("should keep a redeclared property as the subtype's own field", () => {
    expect(fields("openstore", "OpenStore")).toEqual([
      "Envelope",
      'Kind string `json:"kind"`',
      'Src string `json:"src"`',
    ]);
  });

  // Two relations at once: `Envelope` carries the fields, the `@interface` base carries
  // dispatch, and a member of a discriminated namespace can be in both.
  it("should implement the namespace marker while embedding its base", () => {
    expect(fileOf("openstore")).toContain(
      "func (self *OpenStore) IsBase() bool",
    );
  });

  // A base is abstract. Giving it `IsBase()` would enter a type nothing instantiates
  // into the dispatch the marker interface exists for.
  it("should not implement the marker for an abstract base", () => {
    expect(fileOf("envelope")).not.toContain("IsBase");
  });

  // The parameter list stays flat — an inherited property is a parameter of the subtype's
  // own constructor — so only where the value is assigned changes.
  it("should assign inherited values into the embedded literal", () => {
    const code = fileOf("localstore");

    expect(code).toContain(
      "func NewLocalStore(\n  path string,\n  src string,",
    );
    expect(code).toContain("Store: Store{");
    expect(code).toContain("      Src: src,");
    expect(code).toContain("    Path: path,");
  });

  // `@default` and `@optional` are read off the property, not off the type that declares
  // it: the `ptr` prelude belongs to the subtype's constructor and the value it produces
  // belongs to the base's literal.
  it("should apply an inherited default in the subtype's constructor", () => {
    const code = fileOf("localstore");

    expect(code).toContain("if port == nil { port = ptr[float64](8080) }");
    expect(code).toContain("      Port: *port,");
    expect(code).toContain("      Label: label,");
  });
});
