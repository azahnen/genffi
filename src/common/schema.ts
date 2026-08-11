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

/**
 * The annotation carrying inheritance, written by the schema pass rather than by the
 * author: `typescript-json-schema` resolves an `extends` clause into the subtype's own
 * `properties` and keeps no record of where they came from, so the relation is read off
 * the AST and stamped back on. Its value is a list of `<Ns>/<Name>` references — the same
 * spelling a `$ref` uses, minus the `#/definitions/` prefix — and it is an annotation
 * only: the definition still lists every inherited property, so it validates on its own
 * and nothing but the emitters need to understand the keyword.
 */
export const extendsKeyword = "extends";

/** A `<Ns>/<Name>` reference, as `extends` and `$ref` both spell it. */
export type TypeRef = { ns: string; name: string; ref: string };

// A reference naming no namespace keeps its name and resolves to nothing, which is what
// makes it reportable (MDL006) rather than quietly dropped on the floor here.
const toRef = (ref: string): TypeRef | undefined => {
  const [ns, name, ...rest] = ref.split("/");

  if (rest.length > 0 || !ns) {
    return undefined;
  }

  return name ? { ns, name, ref } : { ns: "", name: ns, ref };
};

/**
 * The types a definition inherits from. Tolerates the bare string form as well as the
 * list, because the keyword is declared to `typescript-json-schema` and an author writing
 * `@extends Base` by hand gets a string through the same door.
 */
export const baseRefs = (schema: DefinitionOrBoolean): TypeRef[] => {
  if (typeof schema !== "object" || schema === null) {
    return [];
  }

  const value = (schema as { [key: string]: unknown })[extendsKeyword];
  const refs = typeof value === "string" ? [value] : value;

  if (!Array.isArray(refs)) {
    return [];
  }

  return refs
    .filter((ref): ref is string => typeof ref === "string")
    .map(toRef)
    .filter((ref): ref is TypeRef => ref !== undefined);
};

/**
 * Every type some other type extends. Such a type is **abstract**: it is a Java interface
 * rather than a record — which is the only way a Java subtype can be one of its supertype
 * *and* keep the record shape — so it has no constructor to call, and it is left out of
 * the namespace's `@interface` marker for the same reason.
 */
export const baseTypes = (definitions: {
  [ns: string]: unknown;
}): Set<string> => {
  const bases = new Set<string>();

  for (const entries of Object.values(definitions)) {
    if (!entries || typeof entries !== "object") {
      continue;
    }
    for (const def of Object.values(entries as { [key: string]: unknown })) {
      baseRefs(def as DefinitionOrBoolean).forEach(({ ref }) => {
        bases.add(ref);
      });
    }
  }

  return bases;
};

/** The definition a `<Ns>/<Name>` reference names, if the schema declares one. */
export const lookupRef = (
  definitions: { [ns: string]: unknown },
  { ns, name }: TypeRef,
): Definition | undefined => {
  const entries = definitions[ns];

  if (!entries || typeof entries !== "object") {
    return undefined;
  }

  const def = (entries as { [key: string]: unknown })[name];

  return def && typeof def === "object" ? (def as Definition) : undefined;
};

/**
 * A property's schema, with object keys sorted at every level so two of them can be
 * compared as strings. Which is what decides whether a property of a subtype is the one
 * it inherited or one it redeclared — a narrowed `kind: "OpenStore"` is not the base's
 * `kind: string`, and the Go emitter has to keep the subtype's own field for it.
 */
export const sameSchema = (
  a: DefinitionOrBoolean | undefined,
  b: DefinitionOrBoolean | undefined,
): boolean =>
  a !== undefined && b !== undefined && canonical(a) === canonical(b);

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val).sort(([a], [b]) => a.localeCompare(b)),
        )
      : val,
  );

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
  /**
   * A value with no constraints at all — `any` in Go, `Object` in Java. Both TypeScript
   * `any` and `unknown` land here: `typescript-json-schema` has no keyword for either and
   * emits the empty schema `{}`, which is also what JSON Schema's `true` means.
   */
  ANY = "any",
}

/**
 * Keywords that say something about the *shape* of a value, as opposed to genffi's own
 * annotations (`optional`, `hide`, …) and the documentation ones (`description`, `title`).
 * A schema carrying none of them describes every value and is therefore `ANY`.
 *
 * A schema is `ANY` only when it carries **none** of them, which is the deliberate way
 * round. Deciding it the other way — anything `getType` could not read is `any` — would
 * render a union (`anyOf`), or any keyword added later, as a plausible `any` rather than
 * leaving the field visibly unrendered, which is what `""` does.
 */
const shapeKeywords = [
  "type",
  "$ref",
  "properties",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "allOf",
  "oneOf",
  "not",
];

/** Whether a schema constrains nothing, i.e. describes `any`. */
const isAny = (schema: Definition): boolean =>
  !shapeKeywords.some((keyword) => Object.hasOwn(schema, keyword));

/**
 * Fields worth emitting. An index signature (`{[key: string]: T}`) has no `properties` at
 * all, and TypeScript's `object` and `{}` have an *empty* one — TJS writes `properties: {}`
 * for both. Either way there is no field to render, so it is the free-form map rather than
 * a record with no components.
 */
const hasProperties = (schema: Definition): boolean =>
  schema.properties !== undefined && Object.keys(schema.properties).length > 0;

export const defs = (entry: DefinitionOrBoolean): Defs => {
  return typeof entry !== "boolean" ? Object.entries(entry as Definition) : [];
};

export const getType = (
  schema: DefinitionOrBoolean,
  getLanguageType: (type: DataType, innerType?: string) => string,
  suffixNs: string[] = [],
  identifiersPrefix: string = "",
): string => {
  // A *schema* that is `true`, which accepts every value — not a schema describing a
  // boolean. It reads `{"items": true}` rather than `{"items": {"type": "boolean"}}`, and
  // rendering `bool` for it was a guess at the one type the keyword rules out least.
  if (typeof schema === "boolean") {
    return getLanguageType(DataType.ANY);
  }

  // `@optional` wraps *whichever* type the property turned out to have — a scalar, a
  // `$ref`, a container, `any` alike — so it is applied on the way out of every branch
  // rather than repeated inside the ones that happened to remember it. The array and
  // map branches used to return before the check and rendered `[]T` / `map[string]any`
  // for an `@optional` field, which is the documented `*T` silently missing.
  //
  // `schema` is aliased because the narrowing above does not survive into a closure.
  const def = schema;
  const optional = (type: string) =>
    Object.hasOwn(def, "optional")
      ? getLanguageType(DataType.OPTIONAL, type)
      : type;

  if (schema.type) {
    if (schema.type === "object" && !hasProperties(schema)) {
      return optional(getLanguageType(DataType.OBJECT));
    }
    if (schema.type === "array" && schema.items) {
      return optional(
        getLanguageType(
          DataType.ARRAY,
          getType(
            schema.items as DefinitionOrBoolean,
            getLanguageType,
            suffixNs,
          ),
        ),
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

    return optional(getLanguageType(type));
  }
  if (schema.$ref) {
    // Not wrapped: a `Consts` reference is a fixed accessor rather than a field, so
    // there is no place for the wrapper to go.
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

    return optional(type);
  }

  // Last, because every keyword above is one that would have made this false. `any` and
  // `unknown` arrive as the empty schema, and an `@optional any` as `{"optional": true}` —
  // which names no type either, so the wrapper has to be applied here as well.
  if (isAny(schema)) {
    return optional(getLanguageType(DataType.ANY));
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
