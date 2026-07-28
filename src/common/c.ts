import { type TypeMapper, typeToLang } from "./lang.ts";

const cTypeMapping: TypeMapper = {
  boolean: "short",
  number: "double",
  // `long long`, not `longlong`: this mapping names *C* types, and only the cgo
  // mapping spells it `C.longlong`. A `bigint` struct field emitted an undeclared type
  // into the header — found by the `int` fixture, which was the first to put one there.
  bigint: "long long",
  int: "int",
  string: "char*",
  //"string[]": "char**",
  Uint8Array: "char*",
  void: "",
  toArray: (type: string) => `${type}*`,
  // A `GenModel` type crosses as its JSON encoding, so C sees the same bytes-plus-length
  // shape as a `Uint8Array` and nothing is declared for it in the header.
  toModel: () => "char*",
};

export const typeToC = (type: string): string => typeToLang(type, cTypeMapping);
