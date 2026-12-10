import type { ApiType, BasicType, StructType, Type } from "../common/api.ts";
import { isModelType, modelTypeOf } from "../common/api.ts";
import type { Shape } from "./shapes.ts";

/**
 * The spellings of one type on the Node side of the boundary.
 *
 * - **type** — what the public binding says: a handle is its class, a listener its
 *   `Registration`, a model type the definitions file's own.
 * - **raw** — what a function in `ffi.ts` takes and returns, where a handle and a listener
 *   are still the `int64` they cross as. The split is what lets a call worker run a raw
 *   function and post the result back: a number survives `postMessage`, a class does not.
 * - **cIn** / **cOut** — the C type in a koffi prototype. Everything the library allocates is
 *   `void *` on the way out, because koffi decodes a `char *` by itself and the Go
 *   allocation behind it would leak. On the way in koffi's own conversion is exactly right:
 *   it copies strings, arrays and nested structs into memory that lives for the call.
 */
export type NodeLang = {
  type: (t: Type) => string;
  raw: (t: Type) => string;
  cIn: (t: Type) => string;
  cOut: (t: Type) => string;
  /** The koffi name a struct is registered under, `in` or `out` shaped. */
  struct: (name: string, direction: "in" | "out") => string;
  isArray: (t: Type) => boolean;
  elem: (t: Type) => Type;
  isStruct: (t: Type) => boolean;
  isEnum: (t: Type) => boolean;
  isHandle: (t: Type) => boolean;
  isModel: (t: Type) => boolean;
  isCallback: (t: Type) => boolean;
  /** For a model type holding a `bigint`, its key in `bigintShapes`. */
  bigintShape: (t: Type) => string | undefined;
};

const types: Record<BasicType, string> = {
  boolean: "boolean",
  number: "number",
  bigint: "bigint",
  int: "number",
  string: "string",
  Uint8Array: "Uint8Array",
  void: "void",
};

/** Matches `cTypeMapping` in `common/c.ts`, in koffi's spelling of the fixed widths. */
const scalars: Partial<Record<BasicType, string>> = {
  boolean: "int16_t",
  number: "double",
  bigint: "int64_t",
  int: "int",
};

const basic = (t: Type): t is BasicType => Object.hasOwn(types, t);

/** `T *`, written the way C writes it when `T` is itself a pointer: `char **`. */
export const pointerTo = (c: string): string =>
  c.endsWith("*") ? `${c}*` : `${c} *`;

export const nodeLang = (
  api: ApiType,
  lib: string,
  shapes: Map<string, Shape> = new Map(),
): NodeLang => {
  const structs = new Set(api.structs.map((s) => s.name));
  const enums = new Set(api.enums.map((e) => e.name));
  const handles = new Set(
    api.interfaces.filter((i) => i.handle).map((i) => i.name),
  );
  const callbacks = new Set(
    api.interfaces.filter((i) => i.callback).map((i) => i.name),
  );

  const isArray = (t: Type) => t.endsWith("[]");
  const elem = (t: Type) => t.slice(0, -2) as Type;
  const isStruct = (t: Type) => structs.has(t);
  const isEnum = (t: Type) => enums.has(t);
  const isHandle = (t: Type) => handles.has(t);
  const isModel = (t: Type) => isModelType(t);
  const isCallback = (t: Type) => callbacks.has(t);
  const bigintShape = (t: Type) => {
    const ref = modelTypeOf(t);
    const key = ref && `${ref.ns}/${ref.name}`;

    return key && shapes.has(key) ? key : undefined;
  };

  // koffi keeps one registry of type names per thread, so two bindings loaded into one
  // process would both register an `Item` and the second would throw. The library name is
  // what keeps them apart.
  const prefix = lib.replace(/[^A-Za-z0-9_]/g, "_");
  const struct = (name: string, direction: "in" | "out") =>
    direction === "in" ? `${prefix}_${name}` : `${prefix}_${name}_out`;

  const model = (t: Type): string => {
    const ref = modelTypeOf(t);

    if (!ref) {
      throw new Error(`Not a GenModel type: ${t}`);
    }

    return `GenModel.${ref.ns}.${ref.name}`;
  };

  const spell =
    (ids: boolean) =>
    (t: Type): string => {
      if (isArray(t)) {
        return `${spell(ids)(elem(t))}[]`;
      }
      if (basic(t)) {
        return types[t];
      }
      if (isModel(t)) {
        return model(t);
      }
      if (isHandle(t)) {
        return ids ? "number" : t;
      }
      if (isCallback(t)) {
        return ids ? "number" : `Registration<${t}>`;
      }

      return ids ? `api.${t}` : t;
    };

  const cIn = (t: Type): string => {
    if (isArray(t)) {
      const inner = cIn(elem(t));

      return pointerTo(inner.startsWith("const ") ? inner : `const ${inner}`);
    }
    if (t === "string") {
      return "const char *";
    }
    if (t === "Uint8Array" || isModel(t)) {
      return "const uint8_t *";
    }
    if (isEnum(t)) {
      return "int";
    }
    if (isHandle(t) || isCallback(t)) {
      return "int64_t";
    }
    if (isStruct(t)) {
      return struct(t, "in");
    }

    return scalars[t as BasicType] ?? "void";
  };

  const cOut = (t: Type): string => {
    if (isArray(t) || t === "string" || t === "Uint8Array" || isModel(t)) {
      return "void *";
    }
    if (isStruct(t)) {
      return struct(t, "out");
    }

    return cIn(t);
  };

  return {
    type: spell(false),
    raw: spell(true),
    cIn,
    cOut,
    struct,
    isArray,
    elem,
    isStruct,
    isEnum,
    isHandle,
    isModel,
    isCallback,
    bigintShape,
  };
};

/**
 * Structs ordered so that every struct a field names — by value or as an array element — is
 * registered first. koffi resolves a type name when the struct naming it is declared, so
 * unlike C, where a pointer member may name a struct declared later, the element of an
 * array field has to exist already too.
 */
export const registrationOrder = (structs: StructType[]): StructType[] => {
  const byName = new Map(structs.map((s) => [s.name, s]));
  const ordered: StructType[] = [];
  const done = new Set<string>();

  const visit = (s: StructType, seen: string[]) => {
    if (done.has(s.name) || seen.includes(s.name)) {
      return;
    }

    for (const p of s.properties) {
      const inner = byName.get(p.type.replace(/\[\]$/, ""));

      if (inner) {
        visit(inner, [...seen, s.name]);
      }
    }

    done.add(s.name);
    ordered.push(s);
  };

  for (const s of structs) {
    visit(s, []);
  }

  return ordered;
};
