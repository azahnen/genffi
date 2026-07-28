import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";

import { banner } from "../common/generated.js";
import {
  validationKeywordsBoolean,
  validationKeywordsString,
} from "../json-schema/index.js";

/**
 * `COMMAND = { ns: "Command", base: "Base" }` stood here and is gone, along with the
 * `command` parameter that carried `ts.commandNs` / `ts.commandBase` down to the emitter.
 * A dispatcher used to be generated for exactly one namespace, picked by name; it is now
 * generated for every namespace that declares a discriminated base, which is the property
 * the dispatcher actually needs. Naming the namespace something else no longer omits it.
 *
 * @param schemaImport module specifier the emitted file reads `schema.json` from,
 *   relative to its own directory. `generate()` derives it from the two `basePath`s,
 *   which is the only place that knows where the schema target actually wrote (#52).
 */
export const generateJsValidators = (
  schema: Definition,
  name: string,
  fileName: string = "validate",
  schemaImport: string = "./schema.json",
) => {
  const code = generateValidators(schema, schemaImport);

  return {
    name,
    files: [{ path: `${fileName}.ts`, content: code }],
  };
};

/**
 * The member of a namespace annotated `@interface`, and the property its `@discriminator`
 * names — the two things a dispatcher needs, and the only two. A namespace with no such
 * member, or a base with no discriminator, has nothing to branch on and gets no
 * dispatcher; that is an ordinary shape, not a mistake, which is why nothing reports it.
 */
const discriminatedBase = (
  entries: Record<string, unknown>,
): { base: Definition; name: string; discriminator: string } | undefined => {
  for (const [name, def] of Object.entries(
    entries as Record<
      string,
      | (Definition & { interface?: unknown; discriminator?: unknown })
      | undefined
    >,
  )) {
    if (
      typeof def === "object" &&
      def?.interface &&
      typeof def.discriminator === "string"
    ) {
      return { base: def, name, discriminator: def.discriminator };
    }
  }

  return undefined;
};

/**
 * The literal a concrete command is recognized by: the `const` its discriminator
 * property carries, falling back to the type's own name when the model declares the
 * property without pinning it — which is what the type name means anyway.
 */
const discriminatorValue = (
  def: DefinitionOrBoolean,
  discriminator: string,
  key: string,
): string => {
  const prop =
    typeof def === "object" ? def.properties?.[discriminator] : undefined;
  const value =
    typeof prop === "object" && prop !== null ? prop.const : undefined;

  return JSON.stringify(
    typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
      ? value
      : key,
  );
};

/** The TypeScript spelling of the discriminator, for the dispatcher's parameter. */
const discriminatorType = (
  base: DefinitionOrBoolean | undefined,
  discriminator: string,
): string => {
  const prop =
    typeof base === "object" ? base?.properties?.[discriminator] : undefined;
  const type =
    typeof prop === "object" && prop !== null ? prop.type : undefined;

  return type === "number" || type === "integer"
    ? "number"
    : type === "boolean"
      ? "boolean"
      : "string";
};

const generateValidators = (schema: Definition, schemaImport: string) => {
  const definitions = schema.definitions || {};

  // No `import { … } from "../index.ts"`: genffi emits no TypeScript model types, so
  // that barrel never existed and the import only ever made the file unresolvable
  // (#47). Nothing needs it — the validators take `any`, and the dispatcher's parameter
  // is described structurally below.
  let code = `${banner()}
import { Ajv, ValidateFunction } from "ajv";
import schema from "${schemaImport}" with { type: "json" };

const ajv = new Ajv();`;

  // Declared *without* a `type`, which is not the same as declaring the type of the
  // value the keyword carries. `addKeyword({type: "boolean"})` says "this keyword
  // applies to schemas describing boolean **data**" — but `interface` and
  // `discriminator` annotate object schemas, and `optional` / `hide` annotate properties
  // of every type. Ajv checks that when it compiles, so every import of the generated
  // file printed `strict mode: missing type "boolean" for keyword "interface" at "#"
  // (strictTypes)` — a warning under the default logger, an exception under
  // `new Ajv({strict: true})`.
  //
  // These are genffi's own annotations: the emitters read them, ajv never should. The
  // bare declaration is what says exactly that. (`metaSchema` is the field that would
  // describe the value, but the boolean ones would register several identical
  // meta-schemas and ajv rejects the second as a duplicate.)
  //
  // Before `addSchema`, because a vocabulary has to exist before the schemas that use
  // it — the default configuration compiles lazily and tolerates either order.
  for (const keyword of [
    ...validationKeywordsBoolean,
    ...validationKeywordsString,
  ]) {
    code += `
ajv.addKeyword({keyword: "${keyword}"});`;
  }

  code += `

ajv.addSchema(schema);

const validate = (
  validator: ValidateFunction,
  data: any,
  type: string = "object"
) => {
  const valid = validator(data);

  if (!valid) {
    const message = "not a valid " + type;
    const cause: string[] = [];

    for (const error of validator.errors || []) {
      if (error.keyword === "additionalProperties") {
        cause.push(
          \`unexpected property '\${error.params.additionalProperty}' in \${
            error.instancePath || "root"
          }\`
        );
      } else {
        cause.push(JSON.stringify(error, null, 2));
      }
    }

    throw new Error(message, { cause });
  }
};

const getSchema = (ref: string): ValidateFunction => {
  const schema = ajv.getSchema(ref);

  if (!schema) {
    throw new Error(\`schema not found: \${ref}\`);
  }

  return schema;
};

const validators: { [key: string]: ValidateFunction } = {
  `;

  for (const [ns, entries] of Object.entries(definitions)) {
    for (const [key, _def] of Object.entries(entries)) {
      code += `
  '${ns}/${key}': getSchema("#/definitions/${ns}/${key}"),
        `;
    }
  }

  code += `
};

        `;

  for (const [ns, entries] of Object.entries(definitions)) {
    for (const [key, _def] of Object.entries(entries)) {
      code += `
export const validate${ns}${key} = (data: any) => validate(validators['${ns}/${key}'], data, '${ns}.${key}');
              `;
    }
  }

  // The union types are TypeScript *type aliases* — `export type OpenStore = {…}` — so
  // there is no runtime value to put on the right of `instanceof`, and the emitted
  // dispatcher threw before it validated anything (#48). Dispatch on the discriminator the
  // model already declares instead. The base is never one of the branches: it describes
  // what the members have in common, and validating against it would accept every one of
  // them.
  for (const [ns, entries] of Object.entries(definitions)) {
    const found = discriminatedBase(entries as Record<string, unknown>);

    if (!found) {
      continue;
    }

    const { base, name: baseName, discriminator } = found;

    code += `
export const validate${ns} = (data: { ${discriminator}: ${discriminatorType(base, discriminator)} }) => {
            `;
    for (const [key, def] of Object.entries(entries)) {
      if (key === baseName) {
        continue;
      }
      code += `
  if (data.${discriminator} === ${discriminatorValue(def, discriminator, key)}) {validate${ns}${key}(data); return;}
              `;
    }

    code += `
  throw new Error("invalid ${ns}");
};
            `;
  }

  return code;
};
