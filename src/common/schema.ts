import type {
  Definition,
  DefinitionOrBoolean,
  PrimitiveType,
} from "typescript-json-schema";

export type Defs = [string, Definition][];

export const constsNs = "Consts";
export const enumsNs = "Enums";
export const constsPath = "/Consts/";
export const enumsPath = "/Enums/";

export enum DataType {
  STRING = "string",
  NUMBER = "number",
  INTEGER = "integer",
  /** `type: "integer"` carrying `format: "int64"`, e.g. from a TS `bigint`. */
  INTEGER64 = "integer64",
  BOOLEAN = "boolean",
  OBJECT = "object",
  ARRAY = "array",
  OPTIONAL = "optional",
}

export const defs = (entry: DefinitionOrBoolean): Defs => {
  return typeof entry !== "boolean" ? Object.entries(entry as Definition) : [];
};

export const getType = (
  schema: DefinitionOrBoolean,
  getLanguageType: (type: DataType, innerType?: string) => string,
  suffixNs: string[] = [],
  identifiersPrefix: string = "",
): string => {
  if (typeof schema === "boolean") {
    return getLanguageType(DataType.BOOLEAN);
  }
  if (schema.type) {
    if (schema.type === "object" && !schema.properties) {
      return getLanguageType(DataType.OBJECT);
    }
    if (schema.type === "array" && schema.items) {
      return getLanguageType(
        DataType.ARRAY,
        getType(schema.items as DefinitionOrBoolean, getLanguageType, suffixNs),
      );
    }
    const type =
      schema.type === "integer"
        ? schema.format === "int64"
          ? DataType.INTEGER64
          : DataType.INTEGER
        : schema.type === "number"
          ? DataType.NUMBER
          : schema.type === "boolean"
            ? DataType.BOOLEAN
            : DataType.STRING;
    if (Object.hasOwn(schema, "optional")) {
      return getLanguageType(DataType.OPTIONAL, getLanguageType(type));
    }
    return getLanguageType(type);
  }
  if (schema.$ref) {
    if (schema.$ref.includes(constsPath)) {
      return getLanguageType(DataType.STRING);
    }
    let type = schema.$ref.substring(schema.$ref.lastIndexOf("/") + 1);
    if (type.includes(".")) {
      type = type.substring(0, type.lastIndexOf("."));
    }
    const prefix = schema.$ref.includes(enumsPath) ? identifiersPrefix : "";
    const suffix =
      suffixNs.find((ns) => type !== ns && schema.$ref?.includes(`/${ns}/`)) ||
      "";
    type = `${prefix}${type}${suffix}`;

    if (Object.hasOwn(schema, "optional")) {
      return getLanguageType(DataType.OPTIONAL, type);
    }
    return type;
  }

  return "";
};

/**
 * Narrow a schema value to a JSON scalar. `const` and `default` are typed
 * `JSONSchema7Type`, which admits objects and arrays — and those have no representation in
 * the emitted literal syntax, so they used to stringify to `[object Object]` straight into
 * the generated source. `getValue` / `getDefault` are language-neutral string emitters
 * shared by every target, so there is no hook here for a Go composite literal or a Java
 * `List.of(...)`; reject rather than emit code that cannot compile.
 */
export const scalarValue = (
  value: Definition["const"],
  keyword: string,
  key?: string,
): PrimitiveType => {
  if (typeof value === "object" && value !== null) {
    throw new Error(
      `Unsupported "${keyword}" value${key ? ` for "${key}"` : ""}: ${JSON.stringify(value)} — only string, number, boolean and null are supported.`,
    );
  }
  return value ?? null;
};

/**
 * Enum members become identifiers in the generated code (`const ModeA Mode = "A"` in Go,
 * `enum Mode { A }` in Java), so only strings can be rendered — a numeric member alone
 * makes the Java form a syntax error. Yields `[]` for a definition that is an enum by
 * `$ref` only, rather than interpolating the text `undefined` into the output.
 */
export const enumMembers = (schema: Definition, key: string): string[] =>
  (schema.enum ?? []).map((member) => {
    if (typeof member !== "string") {
      throw new Error(
        `Unsupported "enum" member in "${key}": ${JSON.stringify(member)} — only string members are supported.`,
      );
    }
    return member;
  });

export const getValue = (
  schema: DefinitionOrBoolean,
  prefix: string = "",
  ignoreQualifier?: boolean,
  key?: string,
): string => {
  if (typeof schema === "boolean") {
    return schema ? "true" : "false";
  }
  // `Object.hasOwn`, not truthiness: `isConst` gates the same properties that way, so a
  // `const: false` / `0` / `""` used to be routed down the const path and then get no
  // value at all — `const Foo string = ` (#44). Quoting follows `schema.type` exactly as
  // `getDefault` does, so a numeric or boolean const no longer emits `"42"` into a typed
  // declaration (#45); a `const` carrying no `type` falls back to the value itself.
  if (Object.hasOwn(schema, "const")) {
    const value = scalarValue(schema.const, "const", key);
    const quoted =
      schema.type === undefined
        ? typeof value === "string"
        : schema.type === "string";

    return quoted ? `"${value}"` : `${value}`;
  }
  if (Object.hasOwn(schema, "hide")) {
    return `null`;
  }
  if (
    schema.$ref &&
    (schema.$ref.includes(constsPath) || schema.$ref.includes(enumsPath))
  ) {
    const name =
      ignoreQualifier && schema.$ref.includes(".")
        ? schema.$ref.substring(schema.$ref.lastIndexOf(".") + 1)
        : schema.$ref.substring(schema.$ref.lastIndexOf("/") + 1);
    return `${prefix}${name}`;
  }
  return "";
};

export const getDefault = (
  schema: DefinitionOrBoolean,
  key?: string,
): string => {
  if (typeof schema === "object" && Object.hasOwn(schema, "default")) {
    const value = scalarValue(schema.default, "default", key);
    if (schema.type === "string") {
      return `"${value}"`;
    }
    return `${value}`;
  }
  return "";
};

export const isConst = (schema: DefinitionOrBoolean) => {
  return (
    typeof schema === "object" &&
    (Object.hasOwn(schema, "const") ||
      Object.hasOwn(schema, "hide") ||
      (Object.hasOwn(schema, "$ref") &&
        schema.$ref &&
        (schema.$ref.includes(constsPath) ||
          (schema.$ref.includes(enumsPath) && schema.$ref.includes(".")))))
  );
};

export const isEnum = (schema: DefinitionOrBoolean) => {
  return (
    typeof schema === "object" &&
    (Object.hasOwn(schema, "enum") ||
      (Object.hasOwn(schema, "$ref") && schema.$ref?.includes(enumsPath)))
  );
};

export const firstLetterUpperCase = (str: string) => {
  return str.charAt(0).toUpperCase() + str.slice(1);
};

export const firstLetterToLowerCase = (str: string) => {
  return str.charAt(0).toLowerCase() + str.slice(1);
};
