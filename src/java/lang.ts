import type { ApiType, BasicType, Type } from "../common/api.ts";
import { isModelType, modelTypeOf } from "../common/api.ts";
import { getName } from "./index.ts";

/**
 * The `GenModel` half of the Java target, as the `GenApi` binding needs to see it: the
 * package the records were emitted into and the `classSuffixes` that shaped their names.
 * Both come from the same `java` config, and taking them rather than re-deriving them is
 * what keeps the binding and the records agreeing on what a class is called.
 */
export type JavaModel = { pkg: string; classSuffixes: string[] };

/**
 * The three parallel spellings of one type on the Java side of the boundary.
 *
 * Unlike `src/go/lang.ts` this is not a `TypeMapper`/`ValueMapper` pair. Those describe a
 * conversion as *one expression*, which is all cgo needs — `C.CString(x)` is the whole of
 * it. FFM marshaling is not one expression: a string argument has to be allocated into an
 * arena first, and a struct has to be laid out field by field, so the emitters here work
 * in statements and take the pieces below rather than a rendered conversion.
 *
 * - **type** — what the *public* wrapper method says. Primitives, `String`, `byte[]`,
 *   `T[]`, a generated record, a generated enum, a generated handle class.
 * - **layout** — the FFM constant naming the type's *C* representation, used to build the
 *   `FunctionDescriptor` and to read and write struct fields.
 * - **carrier** — the Java type that layout binds to. `invokeExact` is
 *   signature-polymorphic and matches on the *static* types at the call site, so a carrier
 *   that is off by one (`int` where the layout says `short`) is a `WrongMethodTypeException`
 *   at runtime, not a compile error. Every generated call site is typed from here.
 */
export type JavaLang = {
  type: (t: Type) => string;
  /** The return type of an `@optional` method: `OptionalLong`, `Optional<Source>`, … */
  optional: (t: Type) => string;
  layout: (t: Type) => string;
  carrier: (t: Type) => string;
  /** Bytes one element of `T[]` occupies in the C backing array. */
  stride: (elem: Type) => number;
  isArray: (t: Type) => boolean;
  elem: (t: Type) => Type;
  isStruct: (t: Type) => boolean;
  isEnum: (t: Type) => boolean;
  isHandle: (t: Type) => boolean;
  isModel: (t: Type) => boolean;
  /**
   * A `@listener`, which crosses as its registration id — see `docs/guide/callbacks.md`.
   */
  isCallback: (t: Type) => boolean;
};

/**
 * `int64` on the Go side of an exported function, i.e. `long long`.
 *
 * A `@listener` id crosses the same way, and deliberately shares the constants: both are an
 * opaque `int64` naming an object one side of the boundary owns, differing only in which
 * side that is.
 */
const HANDLE_LAYOUT = "C_LONG_LONG";
const HANDLE_CARRIER = "long";

const types: Record<BasicType, string> = {
  boolean: "boolean",
  number: "double",
  bigint: "long",
  int: "int",
  string: "String",
  Uint8Array: "byte[]",
  void: "void",
};

const boxes: Record<BasicType, string> = {
  boolean: "Boolean",
  number: "Double",
  bigint: "Long",
  int: "Integer",
  string: "String",
  Uint8Array: "byte[]",
  void: "Void",
};

/**
 * The primitive Optional specializations exist and are what a Java caller expects back from a
 * numeric `@optional`; everything else boxes.
 */
const optionals: Partial<Record<BasicType, string>> = {
  number: "java.util.OptionalDouble",
  bigint: "java.util.OptionalLong",
  int: "java.util.OptionalInt",
};

const layouts: Record<BasicType, string> = {
  boolean: "C_SHORT",
  number: "C_DOUBLE",
  bigint: "C_LONG_LONG",
  int: "C_INT",
  string: "C_POINTER",
  Uint8Array: "C_POINTER",
  void: "",
};

const carriers: Record<BasicType, string> = {
  boolean: "short",
  number: "double",
  bigint: "long",
  int: "int",
  string: "MemorySegment",
  Uint8Array: "MemorySegment",
  void: "void",
};

/** Matches `clayout.ts` — the two have to agree or a generated array walk mis-strides. */
const strides: Record<BasicType, number> = {
  boolean: 2,
  number: 8,
  bigint: 8,
  int: 4,
  string: 8,
  Uint8Array: 8,
  void: 0,
};

const basic = (t: Type): t is BasicType => Object.hasOwn(types, t);

export const javaLang = (api: ApiType, model?: JavaModel): JavaLang => {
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

  /**
   * The fully-qualified record a `GenModel` type was emitted as. Qualified because the
   * two halves of the Java target land in different packages by construction — CFG010
   * keeps them apart — so the binding cannot refer to a record by its simple name.
   */
  const modelClass = (t: Type): string => {
    const ref = modelTypeOf(t);

    if (!ref || !model) {
      throw new Error(`No Java model package for: ${t}`);
    }

    return `${model.pkg}.${getName(ref.name, ref.ns, model.classSuffixes)}`;
  };

  // A `@listener` is named by its registration token rather than by the interface itself:
  // what a method takes is a live registration with an id, and the interface is only what
  // the consumer implements to obtain one.
  const type = (t: Type): string =>
    isArray(t)
      ? `${type(elem(t))}[]`
      : basic(t)
        ? types[t]
        : isModel(t)
          ? modelClass(t)
          : isCallback(t)
            ? `${t}.Registration`
            : t;

  const boxed = (t: Type): string =>
    isArray(t)
      ? `${type(elem(t))}[]`
      : basic(t)
        ? boxes[t]
        : isModel(t)
          ? modelClass(t)
          : t;

  const layout = (t: Type): string => {
    if (isArray(t)) {
      return "C_POINTER";
    }
    if (basic(t)) {
      return layouts[t];
    }
    if (isEnum(t)) {
      return "C_INT";
    }
    if (isHandle(t) || isCallback(t)) {
      return HANDLE_LAYOUT;
    }
    // Its JSON encoding, so the same `char*` a `Uint8Array` is — and, unlike a struct, no
    // `$LAYOUT` of its own, because nothing declared it in C.
    if (isModel(t)) {
      return "C_POINTER";
    }

    return `${t}$LAYOUT`;
  };

  const carrier = (t: Type): string => {
    if (isArray(t)) {
      return "MemorySegment";
    }
    if (basic(t)) {
      return carriers[t];
    }
    if (isEnum(t)) {
      return "int";
    }
    if (isHandle(t) || isCallback(t)) {
      return HANDLE_CARRIER;
    }

    // A struct crosses by value; FFM binds a GroupLayout to a MemorySegment either way,
    // and so does the pointer a model type's payload arrives through.
    return "MemorySegment";
  };

  const stride = (t: Type): number => {
    if (isArray(t)) {
      return 8;
    }
    if (basic(t)) {
      return strides[t];
    }
    if (isEnum(t)) {
      return 4;
    }

    // Struct elements are laid out contiguously by value, so the stride is `sizeof`. The
    // emitter substitutes the computed layout size; this is only the fallback shape.
    return 0;
  };

  return {
    type,
    optional: (t: Type) =>
      t === "void"
        ? "boolean"
        : !isArray(t) && basic(t) && optionals[t]
          ? (optionals[t] as string)
          : `java.util.Optional<${boxed(t)}>`,
    layout,
    carrier,
    stride,
    isArray,
    elem,
    isStruct,
    isEnum,
    isHandle,
    isModel,
    isCallback,
  };
};

/**
 * Reserved in Java but not in TypeScript, so a definitions file can legally declare one
 * and only the generated Java would fail to compile. Reported as JAVA001 rather than
 * emitted — the same treatment `API009` gives the CGo wrapper's reserved names.
 */
export const javaReserved = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "void",
  "volatile",
  "while",
  // literals, which are equally not identifiers
  "true",
  "false",
  "null",
  // introduced into the scope of every generated wrapper body
  "arena",
  "ret",
  "err",
  "ok",
  "len",
  "handle",
]);
