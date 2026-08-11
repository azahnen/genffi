import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";
import type { Generator } from "../common/index.js";
import {
  DataType,
  type Defs,
  defs,
  enumMembers,
  getDefault,
  getType,
  getValue,
  isConst,
  isEnum,
} from "../common/schema.js";

const identifiersPrefix = "Identifiers.";

const getLanguageTypeJava = (type: DataType, innerType?: string): string => {
  switch (type) {
    case DataType.STRING:
      return "String";
    case DataType.NUMBER:
      return "Double";
    case DataType.INTEGER:
      return "Integer";
    case DataType.INTEGER64:
      return "Long";
    case DataType.BOOLEAN:
      return "Boolean";
    case DataType.OBJECT:
      return "java.util.Map<String, Object>";
    case DataType.ARRAY:
      return `java.util.List<${innerType || "Object"}>`;
    case DataType.OPTIONAL:
      return `java.util.Optional<${innerType || "Object"}>`;
    // The top of the reference hierarchy, so it is what a Jackson `ObjectMapper` hands
    // back for an unconstrained value anyway: a `String`, `Double`, `Boolean`, `List` or
    // `Map` depending on the payload. Not `var` and not a type variable — a record
    // component needs a declared type.
    case DataType.ANY:
      return "Object";
    default:
      return "String";
  }
};

/**
 * A `@default` as a Java literal of the component's own type. `getDefault` is
 * language-neutral and renders the bare JSON value, so `@default 8080` against a
 * `Double` used to emit `requireNonNullElse(port, 8080)` — an `int` where the type
 * variable has to be `Double`, which does not compile (#59). Boolean and string
 * defaults already box to the right type; only the two numeric widths need the suffix.
 */
const javaDefault = (entry: Definition, key: string, type: string): string => {
  const value = getDefault(entry, key);

  if (typeof entry.default !== "number") {
    return value;
  }

  return type === "Long"
    ? `${value}L`
    : type === "Double"
      ? `${value}d`
      : value;
};

export const generateDataRecord =
  (schema: Definition, suffixNs: string[] = [], intface?: string): Generator =>
  (name: string, pkg: string): string => {
    const properties = schema.properties || {};
    const props = defs(properties);
    const toType = (entry: Definition) =>
      getType(entry, getLanguageTypeJava, suffixNs, identifiersPrefix);

    // A const property is a fixed accessor rather than a record component, so the
    // component list is the *remainder*. Built as a list and joined, because deriving
    // the separator from a running index over all properties put a trailing comma after
    // the last component whenever a const came after it (#58).
    const components = props.filter(([, entry]) => !isConst(entry));
    const parameters = (indent: string) =>
      components
        .map(([key, entry]) => `\n${indent}${toType(entry)} ${key}`)
        .join(",");

    let code = `
package ${pkg};

public record ${name}(${parameters("    ")}
  )${intface ? ` implements ${intface}` : ""} {

public ${name}(${parameters("  ")}
) {`;
    for (const [key, entry] of components) {
      if (Object.hasOwn(entry, "default")) {
        code += `
  this.${key} = java.util.Objects.requireNonNullElse(${key},${javaDefault(entry, key, toType(entry))});`;
      } else {
        code += `
  this.${key} = ${key};`;
      }
    }

    code += `
}
  `;

    for (const [key, entry] of props) {
      if (isConst(entry)) {
        code += `
public ${toType(entry)} ${key}() {
  return ${getValue(entry, identifiersPrefix, false, key)};
}
`;
      }
    }

    code += `
}

`;

    return code;
  };

/**
 * Where the Jackson annotations live when nobody says otherwise. The real package — this
 * emitter used to write one downstream project's *shaded* prefix
 * (`shadow.com.fasterxml.jackson`) unconditionally, which compiles only inside that
 * project (#18). Override with `java.jacksonPkg`.
 */
export const JACKSON = "com.fasterxml.jackson";

export const generateInterface =
  (
    schema: Definition,
    suffixNs: string[],
    discriminators: { [key: string]: string },
    discriminatorKey?: string,
    jacksonPkg: string = JACKSON,
  ): Generator =>
  (name: string, pkg: string): string => {
    const properties = schema.properties || {};
    const toType = (entry: DefinitionOrBoolean) =>
      getType(entry, getLanguageTypeJava, suffixNs, identifiersPrefix);

    let code = `
package ${pkg};
  `;

    if (discriminatorKey) {
      code += `
import ${jacksonPkg}.annotation.JsonSubTypes;
import ${jacksonPkg}.annotation.JsonTypeInfo;

@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, include = JsonTypeInfo.As.EXISTING_PROPERTY, property = "${discriminatorKey}", visible = true)
@JsonSubTypes({`;
      for (const [key, value] of Object.entries(discriminators)) {
        code += `
          @JsonSubTypes.Type(value = ${key}.class, name = "${value}"),`;
      }

      code += `
})`;
    }

    code += `
public interface ${name} {
  `;
    for (const [key, entry] of Object.entries(properties)) {
      code += `
${toType(entry)} ${key}();
  `;
    }

    code += `
}
  `;

    return code;
  };

export const generateIdentifiersClass =
  (consts: Defs, enums: Defs, suffixNs: string[]): Generator =>
  (name: string, pkg: string): string => {
    //const properties = schema.properties || {};
    const toType = (entry: Definition) =>
      getType(entry, getLanguageTypeJava, suffixNs, identifiersPrefix);

    let code = `
package ${pkg};

public interface ${name} {
    `;
    for (const [key, entry] of consts) {
      if (!isConst(entry)) {
        continue;
      }
      code += `
  ${toType(entry)} ${key} = ${getValue(entry, "", false, key)};`;
    }

    code += `
`;

    for (const [key, entry] of enums) {
      if (!isEnum(entry)) {
        continue;
      }
      code += `
  enum ${key} { ${enumMembers(entry, key).join(", ")} };`;
    }

    code += `
}
`;

    return code;
  };
