import {
  langMapper,
  type TypeMapper,
  type ValueMapper,
} from "../common/lang.ts";

const typeMapperGo: TypeMapper = {
  boolean: "bool",
  number: "float64",
  bigint: "int64",
  int: "int32",
  string: "string",
  Uint8Array: "[]byte",
  void: "",
  toArray: (type: string) => `[]${type}`,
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
};

export const cgo = langMapper(typeMapperCgo, valueMapperCgo);
