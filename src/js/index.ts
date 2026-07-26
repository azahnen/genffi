import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";

import { banner } from "../common/generated.js";
import {
  validationKeywordsBoolean,
  validationKeywordsString,
} from "../json-schema/index.js";

/**
 * The namespace whose members get a `validate<Ns>` dispatcher, and the base type inside it
 * that is excluded from the branches. Defaults, because they used to be written into the
 * emitter as one downstream project's vocabulary (#18) — see `TsCfg.commandNs`.
 */
export const COMMAND = { ns: "Command", base: "Base" };

/**
 * @param schemaImport module specifier the emitted file reads `schema.json` from,
 *   relative to its own directory. `generate()` derives it from the two `basePath`s,
 *   which is the only place that knows where the schema target actually wrote (#52).
 * @param command which namespace the dispatcher is generated for, and which member of it
 *   is the base rather than a case.
 */
export const generateJsValidators = (
  schema: Definition,
  name: string,
  fileName: string = "validate",
  schemaImport: string = "./schema.json",
  command: { ns: string; base: string } = COMMAND,
) => {
  const code = generateValidators(schema, schemaImport, command);

  return {
    name,
    files: [{ path: `${fileName}.ts`, content: code }],
  };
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

const generateValidators = (
  schema: Definition,
  schemaImport: string,
  command: { ns: string; base: string },
) => {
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

  for (const [ns, entries] of Object.entries(definitions)) {
    if (ns !== command.ns) {
      continue;
    }

    // `discriminator` is one of genffi's own annotations, so it is not on `Definition`.
    const base = (
      entries as Record<
        string,
        (Definition & { discriminator?: unknown }) | undefined
      >
    )[command.base];

    // The command types are TypeScript *type aliases* — `export type OpenStore = {…}` —
    // so there is no runtime value to put on the right of `instanceof`, and the emitted
    // dispatcher threw before it validated anything (#48). Dispatch on the discriminator
    // the model already declares instead; `validateModel` reports a base without one
    // (MDL005), so the dispatcher is simply not emitted in that case.
    const discriminator =
      typeof base === "object" ? base?.discriminator : undefined;

    if (typeof discriminator !== "string") {
      continue;
    }

    code += `
export const validate${ns} = (data: { ${discriminator}: ${discriminatorType(base, discriminator)} }) => {
            `;
    for (const [key, def] of Object.entries(entries)) {
      if (key === command.base) {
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
