import { modelTypeOf } from "../common/api.ts";
import {
  langMapper,
  type TypeMapper,
  type ValueMapper,
} from "../common/lang.ts";
import { firstLetterUpperCase } from "../common/schema.ts";

/**
 * The alias every generated Go file imports the model package under, whatever
 * `go.model.pkg` calls it — the same trick `api` and `clib` already use, and what keeps
 * the type mapping below a pure function of the declared name. `model` is reserved as a
 * parameter name for exactly this reason (API009).
 */
export const MODEL_PKG = "model";

/** `GenModel.Command.Base` → `model.Base`, the Go model package's spelling of it. */
export const modelToGo = (type: string): string => {
  const ref = modelTypeOf(type);

  if (!ref) {
    throw new Error(`Not a GenModel type: ${type}`);
  }

  return `${MODEL_PKG}.${firstLetterUpperCase(ref.name)}`;
};

/** The `Marshal<T>` / `Unmarshal<T>` pair `src/go/model.ts` emitted for `type`. */
export const modelFunc = (prefix: "Marshal" | "Unmarshal", type: string) =>
  `${MODEL_PKG}.${prefix}${modelToGo(type).slice(MODEL_PKG.length + 1)}`;

const typeMapperGo: TypeMapper = {
  boolean: "bool",
  number: "float64",
  bigint: "int64",
  int: "int32",
  string: "string",
  Uint8Array: "[]byte",
  void: "",
  toArray: (type: string) => `[]${type}`,
  toModel: modelToGo,
};

/**
 * The per-element converter `GoMapSlice` / `CMapSlice` is handed for an array of
 * `type`. A custom element names the converter the struct and enum mappers generate for
 * it (`GoSource` / `CSource`); a *basic* element has none to name — which is why arrays
 * of basic types never worked (#43) — so it names one of the fixed `…Elem…` helpers in
 * `util`, spelled after the Go type rather than the TypeScript one.
 */
const elementNames: Record<string, string> = {
  boolean: "ElemBool",
  number: "ElemFloat64",
  bigint: "ElemInt64",
  int: "ElemInt32",
  string: "ElemString",
};

const elementConverter = (prefix: "Go" | "C", type: string): string =>
  `${prefix}${elementNames[type] ?? type}`;

const valueMapperGo: ValueMapper = {
  boolean: (value) => `bool(${value} == 1)`,
  number: (value) => `float64(${value})`,
  bigint: (value) => `int64(${value})`,
  int: (value) => `int32(${value})`,
  string: (value) => `C.GoString(${value})`,
  Uint8Array: (value) =>
    `C.GoBytes(unsafe.Pointer(${value}), C.int(${value}_length))`,
  void: (value) => value,
  toArray: (type: string, value: string) =>
    `GoMapSlice(${value}, int(${value}_length), ${elementConverter("Go", type)})`,
  toCustom: (type: string, value: string) => `Go${type}(&${value})`,
};

export const go = langMapper(typeMapperGo, valueMapperGo);

const typeMapperCgo: TypeMapper = {
  boolean: "C.short",
  number: "C.double",
  bigint: "C.longlong",
  int: "C.int",
  string: "*C.char",
  Uint8Array: "*C.char",
  void: "",
  toArray: (type: string) => `*${type}`,
  toCustom: (type: string) => `C.${type}`,
  // Its JSON encoding, so the same C shape as a `Uint8Array` and — unlike `toCustom`
  // above — nothing declared in the header for it to name.
  toModel: () => "*C.char",
};

const valueMapperCgo: ValueMapper = {
  boolean: (value) => `CBool(${value})`,
  number: (value) => `C.double(${value})`,
  bigint: (value) => `C.longlong(${value})`,
  int: (value) => `C.int(${value})`,
  string: (value) => `C.CString(${value})`,
  Uint8Array: (value) => `(*C.char)(C.CBytes(${value}))`,
  void: (value) => value,
  toArray: (type: string, value: string) =>
    `CMapSlice(${value}, ${elementConverter("C", type)})`,
  toCustom: (type: string, value: string) => `C${type}(${value})`,
  // `value` is already the JSON bytes: `bridgeToLang` runs the marshal as a statement
  // ahead of the return, because `*clen` has to measure the encoding rather than the Go
  // value it came from. From here on it is a `[]byte` like any other.
  toModel: (_type: string, value: string) => `(*C.char)(C.CBytes(${value}))`,
};

export const cgo = langMapper(typeMapperCgo, valueMapperCgo);
