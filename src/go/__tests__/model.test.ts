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
  it("should emit one lowercased file per type, plus consts, enums and util", () => {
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
    expect(fieldsOf("daemonconfig", "Daemonconfig")).toEqual([
      'Host string `json:"host"`',
      'Port float64 `json:"port"`',
      'Capacity int64 `json:"capacity"`',
      'Tags []string `json:"tags"`',
      'Primary StoreConfig `json:"primary"`',
      'Stores []StoreConfig `json:"stores"`',
    ]);
  });

  it("should reference an enum by its Go type name", () => {
    expect(fieldsOf("storeconfig", "Storeconfig")).toContain(
      'Level LogLevel `json:"level"`',
    );
  });

  // A `@default` makes the constructor parameter a pointer so that "absent" is
  // distinguishable from the zero value; the field itself stays a plain value.
  it("should take a @default as a pointer and fill it in", () => {
    expect(fileOf("storeconfig")).toContain("enabled *bool,");
    expect(fileOf("storeconfig")).toContain(
      "if enabled == nil { enabled = ptr(true) }",
    );
    expect(fileOf("storeconfig")).toContain("Enabled: *enabled,");
    expect(fieldsOf("storeconfig", "Storeconfig")).toContain(
      'Enabled bool `json:"enabled"`',
    );
  });

  it("should set a const property in the literal instead of taking it", () => {
    expect(fileOf("openstore")).toContain(
      "func NewOpenstore(\n  src string,\n)",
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
      "func (self *Openstore) IsBase() bool {\n  return true\n}",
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

// Both assertions pin *broken* output — update them when the emitter is fixed rather
// than adjusting the emitter to them. Measured, not inferred: building the emitted
// package fails with exactly these five errors, four of the first kind and one of the
// second.
describe("known defects (#55, #56)", () => {
  // #55. `generateFile` lowercases the whole name before handing it to the generator,
  // which then re-capitalizes only the first letter — so the struct is *declared*
  // `Storeconfig` while every `$ref` to it renders the schema's own casing,
  // `StoreConfig`. Enums escape it because `generateEnums` reads its keys directly.
  it("should declare a struct under a different name than it is referenced by", () => {
    expect(fileOf("storeconfig")).toContain("type Storeconfig struct");
    expect(fileOf("storeconfig")).not.toContain("type StoreConfig struct");
    expect(fieldsOf("daemonconfig", "Daemonconfig")).toContain(
      'Primary StoreConfig `json:"primary"`',
    );
  });

  // #56. The default literal is emitted untyped, so `ptr(8080)` is a `*int` assigned to
  // a `*float64` — every TypeScript `number` is `float64`. The boolean above is fine only
  // because `ptr(true)` infers the field's own type.
  it("should emit a numeric default with the wrong pointer type", () => {
    expect(fileOf("daemonconfig")).toContain("port *float64,");
    expect(fileOf("daemonconfig")).toContain(
      "if port == nil { port = ptr(8080) }",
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
