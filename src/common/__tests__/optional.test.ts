import { describe, expect, it } from "vitest";
import { generateGoModel } from "../../go/model.ts";
import { generateJava } from "../../java/index.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";

/**
 * `@optional` on a `GenModel` property, from the schema through both model targets.
 *
 * One file rather than an assertion in each target's own suite, for the same reason
 * `any.test.ts` is one file: the mapping is decided once, in `getType`, and what is worth
 * pinning is that one annotation reaches `*T` in Go and `Optional<T>` in Java from *every*
 * position — including the two it used to be lost in. See `optional.fixtures.ts` for which
 * shape covers which half.
 */
const schema = generateJsonSchema(
  "test",
  "src/common/__tests__/optional.fixtures.ts",
);

const entry = schema.obj.definitions.Data.Entry;

const go = generateGoModel("go", schema.obj, "example/model", ["Data"]);
const goEntry = go.files.find((file) => file.path === "example/model/entry.go")
  ?.content as string;

const java = generateJava(
  "java",
  schema.obj,
  "com.example.model",
  ["Data"],
  [],
);
const javaEntry = java.files.find(
  (file) => file.path === "com/example/model/Entry.java",
)?.content as string;

/** The field lines of the emitted Go struct. */
const goFields = goEntry
  .match(/type Entry struct \{([^}]*)\}/)?.[1]
  .trim()
  .split("\n")
  .map((line) => line.trim());

/** The record components, whitespace collapsed. */
const javaComponents = javaEntry
  .match(/public record Entry\(([^)]*)\)/)?.[1]
  .replace(/\s+/g, " ")
  .trim();

describe("the annotation in the schema", () => {
  it("should be there for a scalar, a container and an unconstrained property", () => {
    expect(entry.properties.label.optional).toBe(true);
    expect(entry.properties.tags.optional).toBe(true);
    expect(entry.properties.extras.optional).toBe(true);
    expect(entry.properties.payload.optional).toBe(true);
  });

  // The half `typescript-json-schema` drops: a property rebuilt as `{$ref, ...}` keeps
  // only TJS's own annotation keywords, so these have to be restored from the AST.
  it("should be restored on a property that is a reference", () => {
    // Exact, so a `$ref` property is pinned as carrying the annotation *and* nothing
    // invented alongside it. No `description`: the fixture puts the tag in a second
    // comment block, and TypeScript keeps only the last one.
    expect(entry.properties.sub).toEqual({
      $ref: "#/definitions/Data/Nested",
      optional: true,
    });
    expect(entry.properties.level).toEqual({
      $ref: "#/definitions/Enums/Level",
      optional: true,
    });
  });

  it("should be restored on an inherited reference, declared on the base", () => {
    expect(entry.properties.origin.optional).toBe(true);
    expect(schema.obj.definitions.Data.Base.properties.origin.optional).toBe(
      true,
    );
  });

  it("should not appear on a property that does not declare it", () => {
    expect(entry.properties.kind).not.toHaveProperty("optional");
  });
});

describe("the Go model", () => {
  it("should render every optional property as a pointer", () => {
    expect(goFields).toEqual([
      "Base",
      'Label *string `json:"label"`',
      'Sub *Nested `json:"sub"`',
      'Level *Level `json:"level"`',
      'Tags *[]string `json:"tags"`',
      'Extras *map[string]any `json:"extras"`',
      'Payload *any `json:"payload"`',
      'History *[]Nested `json:"history"`',
      'Kind string `json:"kind"`',
    ]);
  });

  it("should take them as constructor parameters of the same type", () => {
    expect(goEntry).toContain("sub *Nested,");
    expect(goEntry).toContain("level *Level,");
    expect(goEntry).toContain("tags *[]string,");
    expect(goEntry).toContain("origin *Nested,");
    expect(goEntry).toContain("kind string,");
  });
});

describe("the Java records", () => {
  it("should render every optional property as an Optional", () => {
    expect(javaComponents).toBe(
      "java.util.Optional<String> note, " +
        "java.util.Optional<Nested> origin, " +
        "java.util.Optional<String> label, " +
        "java.util.Optional<Nested> sub, " +
        "java.util.Optional<Identifiers.Level> level, " +
        "java.util.Optional<java.util.List<String>> tags, " +
        "java.util.Optional<java.util.Map<String, Object>> extras, " +
        "java.util.Optional<Object> payload, " +
        "java.util.Optional<java.util.List<Nested>> history, " +
        "String kind",
    );
  });
});
