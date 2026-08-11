import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";
import type { Generator } from "../common/index.js";
import type { Result } from "../common/io.js";
import {
  baseRefs,
  baseTypes,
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
  lookupRef,
  sameSchema,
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
  const bases = baseTypes(definitions);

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
        // A type something extends is abstract: it is embedded rather than constructed,
        // and it is not one of the namespace's marker implementations — giving it
        // `Is<Marker>()` would put a type nothing ever instantiates into the dispatch.
        const abstract = bases.has(`${ns}/${key}`);
        const base = baseRefs(def)
          .map((ref) => {
            const schema = lookupRef(definitions, ref);

            return schema && { name: ref.name, schema };
          })
          .find((found) => found !== undefined);

        result.files.push(
          generateFile(
            key,
            ns,
            pkg,
            filePrefixes,
            generateDataStruct(def, abstract ? undefined : nsInterface, base),
          ),
        );
      }
    }
  }

  result.files.push(
    generateFile(
      "json",
      "",
      pkg,
      filePrefixes,
      generateJson(definitions, dataNs),
    ),
  );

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

/**
 * The unconstrained type, and the element type of every container that lost track of its
 * own. `any` rather than the `interface{}` that stood here: they are the same type — `any`
 * is an alias for it since Go 1.18, well under the `go` directive `go.mod` is scaffolded
 * with — and it is the spelling `gofmt`, `go vet` and the standard library have all used
 * since. A hand-written struct in the same package would not say `interface{}`.
 */
const ANY = "any";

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
      return innerType || `map[string]${ANY}`;
    case DataType.ARRAY:
      return `[]${innerType || ANY}`;
    case DataType.OPTIONAL:
      return `*${innerType || ANY}`;
    case DataType.ANY:
      return ANY;
  }
};

/** A base type, resolved to the definition its subtype embeds. */
type Base = { name: string; schema: Definition };

/**
 * The properties a subtype gets from its base rather than declaring itself.
 *
 * By name **and** schema, not by name alone. A subtype may narrow an inherited property —
 * `kind: string` to `kind: "OpenStore"` is the whole of how the discriminated shapes work
 * — and Go cannot override an embedded field, only shadow it with one of its own at the
 * shallower depth. Which is exactly what `encoding/json` prefers too, so the narrowed
 * field keeps its place in the struct and on the wire.
 */
const inherited = (
  properties: { [key: string]: DefinitionOrBoolean },
  base?: Base,
): Set<string> =>
  new Set(
    Object.entries(base?.schema.properties ?? {})
      .filter(([key, entry]) => sameSchema(entry, properties[key]))
      .map(([key]) => key),
  );

const generateDataStruct =
  (schema: Definition, intface?: string, base?: Base): Generator =>
  (nam: string, pkg: string): string => {
    const properties = schema.properties || {};
    const props = defs(properties);
    const toType = (entry: Definition) => getType(entry, getLanguageType);
    const name = firstLetterUpperCase(nam);
    const fromBase = inherited(properties, base);
    const embedded = base && firstLetterUpperCase(base.name);

    let code = `
package ${pkg}

type ${name} struct {`;

    // Embedded, and deliberately without a `json` tag: an anonymous struct field is one
    // `encoding/json` inlines, so the payload is the same object it was when every
    // inherited property stood here in full.
    if (embedded) {
      code += `
  ${embedded}`;
    }

    for (const [key, entry] of props) {
      if (fromBase.has(key)) {
        continue;
      }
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

    // The parameter list stays flat — an inherited property is a parameter of the
    // subtype's own constructor, as it was before there was a base to put it in — so only
    // where the value is *assigned* changes: into the embedded literal rather than
    // alongside it.
    const assignments = props.map(([key, entry]) => {
      const value = isConst(entry)
        ? getValue(entry, "", false, key).replace(".", "")
        : `${Object.hasOwn(entry, "default") ? "*" : ""}${key}`;

      return [key, `${firstLetterUpperCase(key)}: ${value},`] as const;
    });

    code += `

  return &${name}{`;

    if (embedded) {
      code += `
    ${embedded}: ${embedded}{`;
      for (const [key, assignment] of assignments) {
        if (fromBase.has(key)) {
          code += `
      ${assignment}`;
        }
      }
      code += `
    },`;
    }

    for (const [key, assignment] of assignments) {
      if (fromBase.has(key)) {
        continue;
      }
      code += `
    ${assignment}`;
    }

    code += `
  }
}
  `;

    return code;
  };

/**
 * The JSON boundary of the model package: one `Marshal<T>` / `Unmarshal<T>` pair per type.
 *
 * They exist because a `GenApi` method may name a model type, and a model type crosses the
 * C barrier as JSON — so *something* has to encode and decode it, and the CGo wrapper is
 * the wrong place: it is `package main` and cannot declare methods on these types, and a
 * decode is two-valued where the wrapper's marshaling is one expression per parameter.
 *
 * They are emitted for **every** model type rather than only the referenced ones, and for
 * a model with no `GenApi` at all. The polymorphic half is the reason: `Unmarshal<Base>`
 * is the Go counterpart of the `@JsonSubTypes` Java already gets and the `validate<Ns>`
 * TypeScript already gets, and a consumer writing the Go side by hand needed it just as
 * much before any of this crossed a boundary.
 */
const generateJson =
  (definitions: Record<string, any>, dataNs: string[]): Generator =>
  (_name: string, pkg: string): string => {
    const bodies: string[] = [];

    for (const [ns, entries] of Object.entries(definitions)) {
      if (!dataNs.includes(ns)) {
        continue;
      }

      // `interface` and `discriminator` are genffi's own schema annotations, so neither is
      // on `Definition`.
      const members = Object.entries(
        entries as Record<
          string,
          Definition & { interface?: unknown; discriminator?: unknown }
        >,
      );
      const base = members.find(([, def]) => def?.interface);
      const discriminator = base?.[1]?.discriminator;

      for (const [key, def] of members) {
        const name = firstLetterUpperCase(key);

        // The `!anyOf` test is the same one `generateGoModel` applies above, and for the
        // same reason: an `@interface` over a *union* arrives as `anyOf` and is emitted as
        // a struct of embedded pointers, which decodes like any other struct. Only the
        // marker-interface form is a Go `interface`, and that is the one `json.Unmarshal`
        // cannot fill in — it fails at run time with `cannot unmarshal object into Go
        // value of type model.Base`. Read the discriminator off the payload first, then
        // decode into the member it names.
        if (def === base?.[1] && !def.anyOf) {
          // Without a discriminator there is nothing to read, so no pair is emitted and
          // API013 refuses the type in a `GenApi` signature.
          if (typeof discriminator !== "string") {
            continue;
          }

          bodies.push(
            unionJson(
              name,
              discriminator,
              members.filter(([, member]) => member !== def),
            ),
          );
          continue;
        }

        // Concrete types are decoded into a value. A union member's `Is<Base>()` has a
        // pointer receiver, so `Unmarshal<Base>` hands back `&v` — but the type named
        // directly in a signature is the value, and both spellings are wanted.
        bodies.push(`
// Unmarshal${name} decodes a ${name} from its JSON representation.
func Unmarshal${name}(data []byte) (${name}, error) {
	var value ${name}
	err := json.Unmarshal(data, &value)
	return value, err
}

// Marshal${name} encodes a ${name} as JSON. It panics rather than returning an error:
// every field of a generated type is JSON-representable by construction, so a failure
// here is a bug in genffi and not a condition a caller can act on.
func Marshal${name}(value ${name}) []byte {
	data, err := json.Marshal(value)
	if err != nil {
		panic(fmt.Sprintf("marshaling ${name}: %v", err))
	}
	return data
}`);
      }
    }

    // Go rejects an unused import, and a model with no data namespaces — one that is all
    // `Consts` and `Enums` — emits no body at all.
    const imports =
      bodies.length === 0 ? "" : `\nimport (\n\t"encoding/json"\n\t"fmt"\n)\n`;

    return `
package ${pkg}
${imports}${bodies.join("\n")}
`;
  };

/** The `Marshal`/`Unmarshal` pair for a polymorphic base and the members it dispatches to. */
const unionJson = (
  name: string,
  discriminator: string,
  members: [string, Definition][],
): string => {
  const cases = members
    .map(([key, def]) => {
      const member = firstLetterUpperCase(key);
      // The literal the member is recognized by: the `const` its discriminator property
      // carries, falling back to the type's own name when the model declares the property
      // without pinning it — the same rule the TypeScript dispatcher applies.
      const literal = def.properties?.[discriminator]
        ? getValue(
            def.properties[discriminator],
            "",
            true,
            `${key}.${discriminator}`,
          )
        : `"${key}"`;

      return `	case ${literal}:
		value := &${member}{}
		if err := json.Unmarshal(data, value); err != nil {
			return nil, err
		}
		return value, nil`;
    })
    .join("\n");

  return `
// Unmarshal${name} decodes a ${name} from JSON, dispatching on its "${discriminator}"
// discriminator. A ${name} is an interface, so there is no concrete type for
// json.Unmarshal to fill in until the discriminator has been read.
func Unmarshal${name}(data []byte) (${name}, error) {
	var probe struct {
		Discriminator string \`json:"${discriminator}"\`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return nil, err
	}

	switch probe.Discriminator {
${cases}
	}

	return nil, fmt.Errorf("unknown ${name} ${discriminator}: %q", probe.Discriminator)
}

// Marshal${name} encodes a ${name} as JSON, or nil for a nil value — which is what a
// method that returned an error left behind, and what the caller reads as a zero-length
// payload rather than the four bytes of a JSON "null".
func Marshal${name}(value ${name}) []byte {
	if value == nil {
		return nil
	}

	data, err := json.Marshal(value)
	if err != nil {
		panic(fmt.Sprintf("marshaling ${name}: %v", err))
	}
	return data
}`;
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
