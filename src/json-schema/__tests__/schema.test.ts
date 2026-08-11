import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { constsNs, enumsNs } from "../../common/schema.ts";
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
    // float64 / Double and disagree with GenApi's int64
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

describe("generateJsonSchema namespace depth", () => {
  const result = generateJsonSchema("test", fixture("depth"));

  it("should only treat a type nested one namespace deep as a namespace member", () => {
    expect(result.namespaces).toEqual(["Config"]);
  });

  // The quiet part: `Flat` is in the schema, so nothing looks wrong, but every target
  // driven by `dataNs` skips it. Pinned so the docs can state it as a rule.
  it("should still emit a depth-2 type, outside any namespace", () => {
    expect(result.obj.definitions.Config.Nested.properties).toEqual({
      label: { type: "string" },
    });
    expect(result.obj.definitions.Flat.properties).toEqual({
      label: { type: "string" },
    });
    expect(result.namespaces).not.toContain("Flat");
  });
});

describe("generateJsonSchema reserved namespaces", () => {
  const result = generateJsonSchema("test", fixture("reserved"));

  it("should collect Consts and Enums like any other namespace", () => {
    expect(result.namespaces.sort()).toEqual([constsNs, "Data", enumsNs]);
  });

  // `generate()` filters these two out of `dataNs`, which is what routes them to the
  // dedicated Identifiers / consts.go / enums.go paths instead of a record per member.
  it("should leave exactly the data namespaces once the reserved two are removed", () => {
    const dataNs = result.namespaces.filter(
      (ns) => ns !== constsNs && ns !== enumsNs,
    );

    expect(dataNs).toEqual(["Data"]);
  });
});

describe("generateJsonSchema inheritance", () => {
  const schema = generateJsonSchema(
    "test",
    "src/common/__tests__/inherit.fixtures.ts",
  ).obj;
  const config = schema.definitions.Config;

  it("should record an `extends` clause", () => {
    expect(config.LocalStore.extends).toEqual(["Config/Store"]);
  });

  it("should record an intersection the same way", () => {
    expect(config.RemoteStore.extends).toEqual(["Config/Store"]);
  });

  it("should qualify a base declared in another namespace", () => {
    expect(schema.definitions.Command.OpenStore.extends).toEqual([
      "Meta/Envelope",
    ]);
  });

  it("should record nothing for a type that extends nothing", () => {
    expect(config.Store.extends).toBeUndefined();
    expect(schema.definitions.Command.Base.extends).toBeUndefined();
  });

  // The keyword is an annotation, not a composition: TJS resolved the inherited members
  // into the subtype and the definition still lists every one of them, so it validates
  // standalone and `allOf` — which `additionalProperties: false` would reject its own
  // inherited properties under — is not needed anywhere.
  it("should leave the subtype self-describing", () => {
    expect(Object.keys(config.LocalStore.properties).sort()).toEqual([
      "label",
      "path",
      "port",
      "src",
    ]);
    expect(config.LocalStore.allOf).toBeUndefined();
    expect(config.LocalStore.required.sort()).toEqual(["path", "src"]);
  });
});

describe("single-sided definitions files", () => {
  it("should produce an empty schema for an API-only file", () => {
    const result = generateJsonSchema("test", fixture("api-only"));

    expect(result.namespaces).toEqual([]);
    expect(result.obj.definitions).toEqual({});
  });

  it("should produce an empty api for a model-only file", () => {
    const api = generateApi(fixture("model-only"));

    expect(api).toEqual({ interfaces: [], structs: [], enums: [] });
  });
});
