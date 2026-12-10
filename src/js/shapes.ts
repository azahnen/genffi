import type { Definition, DefinitionOrBoolean } from "typescript-json-schema";
import { constsPath, enumsPath } from "../common/schema.ts";

/**
 * Where the `bigint`s sit inside a model type: `JSON.parse` turns every JSON number into a
 * `number`, so a received model type is walked along its shape and the `int64` fields are
 * turned back into `bigint`s. Only the paths that lead to one are kept.
 */
export type Shape =
  | "bigint"
  | { fields: { [name: string]: Shape } }
  | { items: Shape }
  | { values: Shape }
  | { ref: string }
  | { tag: string; cases: { [literal: string]: Shape } }
  | { anyOf: Shape[] };

type Definitions = { [ns: string]: { [name: string]: Definition } };

const refName = (ref: string): string | undefined =>
  ref.startsWith("#/definitions/") &&
  !ref.includes(constsPath) &&
  !ref.includes(enumsPath)
    ? ref.substring("#/definitions/".length)
    : undefined;

/** The members a marker `@interface` dispatches to, by the literal its discriminator holds. */
const membersOf = (
  definitions: Definitions,
  ns: string,
  base: Definition,
  discriminator: string,
): [string, string][] =>
  Object.entries(definitions[ns] ?? {})
    .filter(([, def]) => def !== base)
    .map(([key, def]) => {
      const literal = def.properties?.[discriminator];

      return [
        typeof literal === "object" && typeof literal.const === "string"
          ? literal.const
          : key,
        `${ns}/${key}`,
      ];
    });

const isUnionBase = (
  def: Definition,
): def is Definition & { discriminator: string } =>
  (def as { interface?: unknown }).interface === true &&
  !def.anyOf &&
  typeof (def as { discriminator?: unknown }).discriminator === "string";

/**
 * The shape of every model type that holds a `bigint` somewhere, keyed `<Ns>/<Name>` the
 * way a `$ref` names it. A type refers to others by `{ ref }`, which is what lets a
 * recursive type have a shape at all.
 */
export const bigintShapes = (definitions: Definitions): Map<string, Shape> => {
  const all = Object.entries(definitions).flatMap(([ns, entries]) =>
    Object.entries(entries ?? {}).map(
      ([name, def]) => [`${ns}/${name}`, ns, def] as const,
    ),
  );

  // Grown until nothing changes, because a type holds a `bigint` when one it refers to does and
  // references may run in a cycle.
  const holding = new Set<string>();

  const shapeOf = (
    schema: DefinitionOrBoolean | undefined,
  ): Shape | undefined => {
    if (typeof schema !== "object" || schema === null) {
      return undefined;
    }
    if (schema.$ref) {
      const ref = refName(schema.$ref);

      return ref && holding.has(ref) ? { ref } : undefined;
    }
    if (schema.type === "integer" && schema.format === "int64") {
      return "bigint";
    }
    if (schema.type === "array") {
      const items = shapeOf(schema.items as DefinitionOrBoolean);

      return items && { items };
    }
    if (schema.anyOf) {
      const shapes = schema.anyOf
        .map(shapeOf)
        .filter((shape) => shape !== undefined);

      return shapes.length > 0 ? { anyOf: shapes } : undefined;
    }

    const fields = Object.entries(schema.properties ?? {}).flatMap(
      ([name, field]) => {
        const shape = shapeOf(field);

        return shape ? [[name, shape] as const] : [];
      },
    );
    if (fields.length > 0) {
      return { fields: Object.fromEntries(fields) };
    }

    const values = shapeOf(schema.additionalProperties);

    return values && { values };
  };

  const definitionShape = (ns: string, def: Definition): Shape | undefined => {
    if (!isUnionBase(def)) {
      return shapeOf(def);
    }

    const cases = membersOf(definitions, ns, def, def.discriminator).filter(
      ([, ref]) => holding.has(ref),
    );

    return cases.length > 0
      ? {
          tag: def.discriminator,
          cases: Object.fromEntries(cases.map(([lit, ref]) => [lit, { ref }])),
        }
      : undefined;
  };

  for (let grew = true; grew;) {
    grew = false;
    for (const [ref, ns, def] of all) {
      if (!holding.has(ref) && definitionShape(ns, def)) {
        holding.add(ref);
        grew = true;
      }
    }
  }

  return new Map(
    all.flatMap(([ref, ns, def]) => {
      const shape = holding.has(ref) ? definitionShape(ns, def) : undefined;

      return shape ? [[ref, shape] as const] : [];
    }),
  );
};
