import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";
import type { Generator } from "../common/index.js";
import type { Result } from "../common/io.js";
import {
  constsNs,
  DataType,
  type Defs,
  defs,
  enumMembers,
  enumsNs,
  firstLetterUpperCase,
  getDefault,
  getType,
  getValue,
  isConst,
  isEnum,
} from "../common/schema.js";
import { generateFile } from "./shared.js";

export const generateGoModel = (
  name: string,
  schema: Definition,
  pkg: string,
  dataNs: string[],
  filePrefixes: Record<string, string> = {},
) => {
  const definitions = schema.definitions || {};
  let consts: Defs = [];
  let enums: Defs = [];
  const result: Result = { name, files: [] };

  for (const [ns, entries] of Object.entries(definitions)) {
    if (ns === constsNs) {
      consts = defs(entries);
      continue;
    }
    if (ns === enumsNs) {
      enums = defs(entries);
      continue;
    }
    let nsInterface: string | undefined;

    for (const [key, def] of Object.entries(entries)) {
      if (dataNs.includes(ns) && def?.interface) {
        const intface = key;

        if (!def.anyOf) {
          nsInterface = intface;
        }

        result.files.push(
          generateFile(intface, ns, pkg, filePrefixes, generateInterface(def)),
        );
      }
    }

    for (const [key, def] of Object.entries(entries)) {
      if (dataNs.includes(ns) && def && !def.interface) {
        result.files.push(
          generateFile(
            key,
            ns,
            pkg,
            filePrefixes,
            generateDataStruct(def, nsInterface),
          ),
        );
      }
    }
  }

  result.files.push(
    generateFile("consts", "", pkg, filePrefixes, generateConsts(consts)),
  );

  result.files.push(
    generateFile("enums", "", pkg, filePrefixes, generateEnums(enums)),
  );

  result.files.push(
    generateFile("util", "", pkg, filePrefixes, generateUtil()),
  );

  return result;
};

const getLanguageType = (type: DataType, innerType?: string): string => {
  switch (type) {
    case DataType.STRING:
      return "string";
    case DataType.NUMBER:
      return "float64";
    case DataType.INTEGER:
      return "int";
    case DataType.INTEGER64:
      return "int64";
    case DataType.BOOLEAN:
      return "bool";
    case DataType.OBJECT:
      return innerType || "map[string]interface{}";
    case DataType.ARRAY:
      return `[]${innerType || "interface{}"}`;
    case DataType.OPTIONAL:
      return `*${innerType || "interface{}"}`;
  }
};

const generateDataStruct =
  (schema: Definition, intface?: string): Generator =>
  (nam: string, pkg: string): string => {
    const properties = schema.properties || {};
    const props = defs(properties);
    const toType = (entry: Definition) => getType(entry, getLanguageType);
    const name = firstLetterUpperCase(nam);

    let code = `
package ${pkg}

type ${name} struct {`;
    for (const [key, entry] of props) {
      code += `
  ${firstLetterUpperCase(key)} ${toType(entry)} \`json:"${key}"\``;
    }

    code += `
}
`;

    if (intface) {
      code += `
func (self *${name}) Is${firstLetterUpperCase(intface)}() bool {
  return true
}
`;
    }

    code += `
func New${name}(`;
    for (const [key, entry] of props) {
      if (isConst(entry)) {
        continue;
      }
      const pointer = Object.hasOwn(entry, "default") ? "*" : "";
      code += `
  ${key} ${pointer}${toType(entry)},`;
    }

    code += `
) ${intface ? firstLetterUpperCase(intface) : `*${name}`} {`;

    for (const [key, entry] of props) {
      if (Object.hasOwn(entry, "default")) {
        // Instantiated explicitly rather than left to inference: `ptr(8080)` infers
        // `*int` against a `*float64` field, because every TypeScript `number` is a
        // `float64` (#56). `ptr[T]` converts the untyped constant instead, and works the
        // same way for a named type — `ptr[LogLevel]("DEBUG")`.
        code += `
  if ${key} == nil { ${key} = ptr[${toType(entry)}](${getDefault(entry, key)}) }`;
      }
    }

    code += `

  return &${name}{`;
    for (const [key, entry] of props) {
      if (isConst(entry)) {
        code += `
    ${firstLetterUpperCase(key)}: ${getValue(entry, "", false, key).replace(".", "")},`;
        continue;
      }
      const pointer = Object.hasOwn(entry, "default") ? "*" : "";
      code += `
    ${firstLetterUpperCase(key)}: ${pointer}${key},`;
    }

    code += `
  }
}
  `;

    return code;
  };

const generateUtil =
  (): Generator =>
  (_name: string, pkg: string): string => {
    const code = `
package ${pkg}  

func ptr[T any](t T) *T { return &t }
      `;

    return code;
  };

const generateInterface =
  (schema: Definition): Generator =>
  (nam: string, pkg: string): string => {
    const toType = (entry: DefinitionOrBoolean) =>
      getType(entry, getLanguageType);
    const name = firstLetterUpperCase(nam);

    let code = `
package ${pkg}  
    `;

    if (schema.anyOf) {
      code += `
type ${name} struct {`;

      for (const def of schema.anyOf) {
        code += `
  *${toType(def)}`;
      }

      code += `
}
    `;
    } else {
      code += `
type ${name} interface {
  Is${name}() bool
}
    `;
    }

    return code;
  };

const generateConsts =
  (consts: Defs): Generator =>
  (_name: string, pkg: string): string => {
    const toType = (entry: Definition) => getType(entry, getLanguageType);

    let code = `
package ${pkg}
      `;

    for (const [key, entry] of consts) {
      if (!isConst(entry)) {
        continue;
      }
      code += `
const ${key} ${toType(entry)} = ${getValue(entry, "", false, key)}`;
    }

    code += `
  `;

    return code;
  };

const generateEnums =
  (enums: Defs): Generator =>
  (_name: string, pkg: string): string => {
    const _toType = (entry: Definition) => getType(entry, getLanguageType);

    let code = `
package ${pkg}  
        `;

    for (const [key, entry] of enums) {
      if (!isEnum(entry)) {
        continue;
      }
      code += `
type ${key} string
  
const (
  ${enumMembers(entry, key)
    .map((name) => `${key}${name} ${key} = "${name}"`)
    .join("\n  ")}
)
    `;
    }

    return code;
  };
