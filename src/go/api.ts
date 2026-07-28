import type {
  ApiType,
  InterfaceType,
  StructType,
  VarType,
} from "../common/api.ts";
import { isStringEnum } from "../common/api.ts";
import type { Generator } from "../common/index.ts";
import type { Result } from "../common/io.ts";
import { firstLetterUpperCase } from "../common/schema.ts";
import { go, MODEL_PKG } from "./lang.ts";
import { funcHeader, generateFile } from "./shared.ts";

export const generateGoApi = (
  name: string,
  api: ApiType,
  pkg: string,
  _dataNs: string[],
  filePrefixes: Record<string, string> = {},
  /**
   * The Go model package, when `GenApi` names a `GenModel` type — the interface methods
   * then take and return `model.<T>` and this package has to import it. Unset for a
   * definitions file that names none, which is what keeps the import list empty for every
   * api that had one before.
   */
  model?: { module: string; pkg: string },
) => {
  const result: Result = { name, files: [] };

  result.files.push(
    generateFile("gen", "", pkg, filePrefixes, generateApi(api, model)),
  );

  return result;
};

const generateApi =
  (api: ApiType, model?: { module: string; pkg: string }): Generator =>
  (_name: string, pkg: string): string => {
    const body = `
${api.enums.map(enumToGo).join("\n")}

${api.structs.map(structToGo).join("\n")}

${api.interfaces.map(intfaceToGo).join("\n")}
      `;

    // Derived from the emitted body, as the wrapper and the stubs derive theirs: Go
    // rejects an unused import, and an api that declares a model type in one method and
    // not in another still imports the package exactly once.
    const imports =
      model && body.includes(`${MODEL_PKG}.`)
        ? `\nimport ${MODEL_PKG} "${model.module}/${model.pkg}"\n`
        : "";

    return `package ${pkg}
${imports}${body}`;
  };

const intfaceToGo = (i: InterfaceType): string => {
  const funcs = i.functions.map(funcHeader).join("\n  ");

  return `
type ${i.name} interface {
  ${funcs}
}
`;
};

const structToGo = (i: StructType): string => {
  const props = i.properties.map(propToGo).join("\n  ");

  return `
type ${i.name} struct {
  ${props}
}
  `;
};

/**
 * A string-valued enum becomes a Go `string` type whose constants are the member names; a
 * numeric one becomes an `int` type whose constants are the ordinals. The declared type and
 * the constants have to agree — emitting the ordinal under `type <E> string` is `cannot use
 * 0 (untyped int constant) as <E> value`, which is what every non-string enum used to
 * produce (#63). `enumMapper` in `src/go/cgo.ts` branches on the same predicate.
 */
const enumToGo = (s: StructType): string => {
  const stringValued = isStringEnum(s);

  const props = s.properties
    .map(
      (p, i) =>
        `${s.name}${p.name} ${s.name} = ${stringValued ? `"${p.name}"` : i}`,
    )
    .join("\n  ");

  return `
type ${s.name} ${stringValued ? "string" : "int"}
	
const (
	${props}
)
		`;
};

const propToGo = (v: VarType): string => {
  return `${firstLetterUpperCase(v.name)} ${go.type(v.type)}`;
};
