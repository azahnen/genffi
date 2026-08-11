import { describe, expect, it } from "vitest";
import { generateGoModel } from "../../go/model.ts";
import { generateJava } from "../../java/index.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";

/**
 * `any` and `unknown` in a `GenModel` type, from the schema through both model targets.
 *
 * One file rather than an assertion in each target's own suite, because the mapping is
 * decided in one place — `getType` in `src/common/schema.ts` — and the thing worth pinning
 * is that the *same* schema comes out as `any` in Go and `Object` in Java. `int.test.ts`
 * covers the `GenApi` half of the numeric story the same way.
 */
const schema = generateJsonSchema(
  "test",
  "src/common/__tests__/any.fixtures.ts",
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

/**
 * A property's schema without the JSDoc TJS carried into it. `description` is not a shape
 * keyword — documenting an `any` must not stop it being one — and dropping it here is what
 * lets the assertions below say "nothing else is there".
 */
const shapeOf = (name: string) => {
  const { description: _description, ...shape } = entry.properties[name];

  return shape;
};

describe("an unconstrained property in the schema", () => {
  // The premise of the whole mapping: TJS has no keyword for either type and writes the
  // empty schema, so there is no `type` to dispatch on and both spellings are one case.
  it("should be the empty schema for any and for unknown alike", () => {
    expect(shapeOf("payload")).toEqual({});
    expect(shapeOf("meta")).toEqual({});
  });

  it("should carry nothing but the annotation when @optional", () => {
    expect(shapeOf("extra")).toEqual({ optional: true });
  });

  it("should leave the element of an array of any empty too", () => {
    expect(shapeOf("values")).toEqual({ type: "array", items: {} });
  });
});

describe("the Go model", () => {
  it("should map every unconstrained shape to any", () => {
    expect(goFields).toEqual([
      'Version int `json:"version"`',
      'Payload any `json:"payload"`',
      'Meta any `json:"meta"`',
      'Extra *any `json:"extra"`',
      'Values []any `json:"values"`',
      'Attributes map[string]any `json:"attributes"`',
      'Raw map[string]any `json:"raw"`',
    ]);
  });

  it("should take them as constructor parameters of the same type", () => {
    expect(goEntry).toContain("payload any,");
    expect(goEntry).toContain("extra *any,");
    expect(goEntry).toContain("values []any,");
  });

  // `interface{}` is the same type and would compile; `any` is what a hand-written struct
  // in the same package would say, and what the rest of the emitted tree looks like.
  it("should spell it any rather than interface{}", () => {
    expect(goEntry).not.toContain("interface{}");
  });
});

describe("the Java records", () => {
  it("should map every unconstrained shape to Object", () => {
    expect(javaComponents).toBe(
      "Integer version, Object payload, Object meta, " +
        "java.util.Optional<Object> extra, java.util.List<Object> values, " +
        "java.util.Map<String, Object> attributes, " +
        "java.util.Map<String, Object> raw",
    );
  });
});
