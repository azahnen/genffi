import { describe, expect, it } from "vitest";
import { generateJsonSchema } from "../index.ts";

// resolved against the repo root, which is vitest's root
const fixture = (name: string) =>
  `src/json-schema/__tests__/${name}.fixtures.ts`;

describe("generateJsonSchema cross-type references", () => {
  const schema = generateJsonSchema("test", fixture("cross-reference")).obj;
  const config = schema.definitions.Config;

  it("should not leak anonymous definitions", () => {
    expect(Object.keys(schema.definitions).sort()).toEqual(["Config", "Enums"]);
  });

  it("should keep the body of a directly referenced type", () => {
    // TJS hoists it into `__type` and leaves a bare $ref behind, which renders as
    // a record/struct with no fields at all
    expect(Object.keys(config.StoreConfig.properties)).toEqual([
      "src",
      "level",
    ]);
    expect(config.StoreConfig.$ref).toBeUndefined();
  });

  it("should keep two hoisted types apart", () => {
    // `__type` and `__type_1` collide once the `_1` suffix is stripped, which used
    // to give both types the *second* one's fields
    expect(Object.keys(config.Extra.properties)).toEqual(["note"]);
    expect(config.StoreConfig.properties).not.toEqual(config.Extra.properties);
  });

  it("should reference the named type from an array", () => {
    // here the extra direct reference means TJS refs the *hoisted* definition from
    // the array rather than inlining, so this covers following that indirection
    // home. `description` is TJS's own annotation on the items node and is left
    // alone rather than discarding the author's JSDoc.
    expect(config.DaemonConfig.properties.stores.type).toBe("array");
    expect(config.DaemonConfig.properties.stores.items.$ref).toBe(
      "#/definitions/Config/StoreConfig",
    );
    expect(
      config.DaemonConfig.properties.stores.items.properties,
    ).toBeUndefined();
  });

  it("should leave a direct reference as a plain $ref", () => {
    expect(config.DaemonConfig.properties.primary).toEqual({
      $ref: "#/definitions/Config/StoreConfig",
    });
  });

  it("should leave enum references untouched", () => {
    expect(config.StoreConfig.properties.level).toEqual({
      $ref: "#/definitions/Enums/LogLevel",
    });
  });
});

describe("generateJsonSchema numeric types", () => {
  const schema = generateJsonSchema("test", fixture("numbers")).obj;
  const props = schema.definitions.Config.Numbers.properties;

  it("should leave a plain number alone", () => {
    expect(props.plain).toEqual({ type: "number" });
    expect(props.plains).toEqual({ type: "array", items: { type: "number" } });
  });

  it("should keep a plain integer distinct from a 64-bit one", () => {
    expect(props.counted).toEqual({ type: "integer" });
  });

  it("should map bigint to a 64-bit integer", () => {
    // TJS emits `type: "number"` for bigint, which would silently become
    // float64 / Double and disagree with Ts2xApi's int64
    expect(props.big).toEqual({ type: "integer", format: "int64" });
    expect(props.bigs).toEqual({
      type: "array",
      items: { type: "integer", format: "int64" },
    });
  });

  it("should treat an explicit int64 annotation the same as bigint", () => {
    expect(props.explicit).toEqual(props.big);
  });
});

describe("generateJsonSchema array-only references", () => {
  const schema = generateJsonSchema("test", fixture("array-only")).obj;
  const config = schema.definitions.Config;

  it("should replace an inlined array element body with a reference", () => {
    // without an additional direct reference TJS inlines the whole body as `items`,
    // and consumers that only understand $ref render it as List<String> / []string
    expect(config.DaemonConfig.properties.stores).toEqual({
      type: "array",
      items: { $ref: "#/definitions/Config/StoreConfig" },
    });
  });

  it("should keep the named definition it now references", () => {
    expect(config.StoreConfig.properties).toEqual({ src: { type: "string" } });
  });
});
