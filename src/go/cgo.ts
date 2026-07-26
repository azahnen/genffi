import type {
  ApiType,
  FunctionType,
  InterfaceType,
  StructType,
  VarType,
} from "../common/api.ts";
import { typeToC } from "../common/c.ts";
import type { Generator } from "../common/index.ts";
import type { Result } from "../common/io.ts";
import {
  type BridgeMapping,
  bridgeToLang,
  needsLength,
  type Special,
} from "../common/lang.ts";
import {
  firstLetterToLowerCase,
  firstLetterUpperCase,
} from "../common/schema.ts";
import { cgo, go } from "./lang.ts";
import { generateFile } from "./shared.ts";

/** `github.com/example/blobstore` → `blobstore`, the conventional library name. */
export const libraryName = (module: string): string =>
  module.split("/").filter(Boolean).pop() ?? "genffi";

/**
 * The one command that turns the generated wrapper into something a foreign caller can
 * load. `write()` cannot set an executable bit, so a Makefile rather than a shell script.
 *
 * The library name has to match what the caller asks for: Java's
 * `System.mapLibraryName("blobstore")` is `libblobstore.dylib`, `libblobstore.so` or
 * `blobstore.dll` depending on the platform, and this produces exactly that.
 */
const makefile = (lib: string): string => `# Generated — do not edit.
#
# Builds the CGo wrapper as a C shared library. Run from this directory:
#
#   make shared              # -> ./lib${lib}.{so,dylib} (or ${lib}.dll) plus its header
#   make shared OUT=../../..  # somewhere else
#
# The name is what a foreign caller resolves: it matches Java's
# System.mapLibraryName("${lib}") on every platform below.

PKG ?= .
LIB ?= ${lib}
OUT ?= .

UNAME := $(shell uname -s)

ifeq ($(OS),Windows_NT)
  SONAME := $(LIB).dll
else ifeq ($(UNAME),Darwin)
  SONAME := lib$(LIB).dylib
else
  SONAME := lib$(LIB).so
endif

.PHONY: shared clean

shared:
\tgo build -buildmode=c-shared -o $(OUT)/$(SONAME) $(PKG)

clean:
\trm -f $(OUT)/$(SONAME) $(OUT)/lib$(LIB).h
`;

export const generateCgoWrapper = (
  name: string,
  api: ApiType,
  pkg: string,
  pkgApi: string,
  module: string,
  _dataNs: string[],
  filePrefixes: Record<string, string> = {},
  lib: string = libraryName(module),
) => {
  const result: Result = { name, files: [] };

  const specialTypes = {
    handle: api.interfaces.filter((i) => i.handle).map((i) => i.name),
    fold: api.interfaces.filter((i) => i.fold).map((i) => i.name),
    folded: {},
  };

  result.files.push(
    generateFile(
      "clib",
      "",
      `${pkg}/main`,
      filePrefixes,
      generateClib(api, module, pkg, pkgApi, specialTypes),
    ),
    { path: `${pkg}/main/Makefile`, content: makefile(lib) },
  );

  return result;
};

export const generateClib =
  (
    api: ApiType,
    module: string,
    pkgClib: string,
    pkgApi: string,
    special: Special,
  ): Generator =>
  (_name: string, _pkg: string): string => {
    const body = `func main() {}

//=== INIT ===

${api.interfaces
  .filter((i) => i.singleton)
  .map(intfaceToVar)
  .join("\n")}
	

${api.interfaces
  .filter((i) => i.handle)
  .map(intfaceToHandles)
  .join("\n")}

type cInit interface {
	${api.interfaces
    .filter((i) => i.singleton)
    .map(intfaceToGetter)
    .join("\n    ")}
}

//export InitLibrary
func InitLibrary() {
	var init cInit = clib.NewInit()

	${api.interfaces
    .filter((i) => i.singleton)
    .map(intfaceToInit)
    .join("\n    ")}
}

${api.interfaces.map(intfaceToGo(special)).join("\n")}

//=== ENUMS ===

${api.enums.map(enumMapper).join("\n")}

//=== STRUCTS ===

${api.structs.map(structMapper).join("\n")}

//=== FREE ===

${freeUtil}

${api.structs.map(structFreer(api.enums)).join("\n")}

//=== UTIL ===

${util}
    `;

    // Go rejects an unused import, so the import list is derived from the body rather
    // than fixed. `fmt` is only reached from the enum mappers, and `api` only from a
    // signature naming a custom type — so a definitions file with no enums, or one
    // whose whole surface is `(Uint8Array) => Uint8Array`, would not compile with an
    // unconditional list. Deriving it also means a new emitter cannot forget to
    // declare what it uses.
    const imports = [
      `import "C"`,
      ...(body.includes("fmt.") ? [`import "fmt"`] : []),
      ...(body.includes("unsafe.") ? [`import "unsafe"`] : []),
      ...(body.includes("api.") ? [`import api "${module}/${pkgApi}"`] : []),
      ...(body.includes("clib.") ? [`import clib "${module}/${pkgClib}"`] : []),
    ];

    return `package main

/*
#include <string.h>
#include <stdlib.h>
${api.enums.map(enumToC).join("\n")}
${api.structs.map(structToC).join("\n")}
*/
${imports.join("\n")}

${body}`;
  };

const util = `
func CBool(flag bool) C.short {
	if flag {
		return C.short(1)
	}
	return C.short(0)
}

func GoMapSlice[T, U any](source *T, length int, f func(*T) U) []U {
	target := make([]U, 0, length)
	for _, t := range unsafe.Slice(source, length) {
		target = append(target, f(&t))
	}
	return target
}

// The result is C-allocated and owned by the caller, who must release it with
// the generated Free* functions.
func CMapSlice[T, U any](source []T, f func(T) U) *U {
	if len(source) == 0 {
		return nil
	}
	var zero U
	target := (*U)(C.malloc(C.size_t(len(source)) * C.size_t(unsafe.Sizeof(zero))))
	slice := unsafe.Slice(target, len(source))
	for i, t := range source {
		slice[i] = f(t)
	}
	return target
}

// Per-element converters for arrays of basic types. GoMapSlice and CMapSlice are handed
// one converter per element, and only custom types have one generated for them
// (GoSource / CSource); these serve the basic elements. Each C-allocated string in a
// returned array is owned by the caller, exactly as a bare string return is.
func GoElemString(fromC **C.char) string { return C.GoString(*fromC) }

func CElemString(fromGo string) *C.char { return C.CString(fromGo) }

func GoElemFloat64(fromC *C.double) float64 { return float64(*fromC) }

func CElemFloat64(fromGo float64) C.double { return C.double(fromGo) }

func GoElemInt64(fromC *C.longlong) int64 { return int64(*fromC) }

func CElemInt64(fromGo int64) C.longlong { return C.longlong(fromGo) }

func GoElemInt32(fromC *C.int) int32 { return int32(*fromC) }

func CElemInt32(fromGo int32) C.int { return C.int(fromGo) }

func GoElemBool(fromC *C.short) bool { return *fromC == 1 }

func CElemBool(fromGo bool) C.short { return CBool(fromGo) }
`;

const freeUtil = `
//export FreeString
func FreeString(str *C.char) {
	C.free(unsafe.Pointer(str))
}

//export FreeBytes
func FreeBytes(bytes *C.char) {
	C.free(unsafe.Pointer(bytes))
}

// FreeArray releases the backing storage of a *returned* array — the single C.malloc
// CMapSlice made for it. The elements are not touched: an element that owns memory has to
// be released first, one at a time, because only the caller knows how many there are.
//
// It is C.free like the two above, and takes *C.char only because every pointer converts
// to one; the array may just as well be a **C.char or a *C.Source. Named separately all
// the same, since a returned array has no Free<Struct> of its own to hang this off and a
// caller reaching for FreeString on a **C.char has to stop and wonder whether that is
// right.
//export FreeArray
func FreeArray(array *C.char) {
	C.free(unsafe.Pointer(array))
}
`;

export const intfaceToGo =
  (special: Special) =>
  (i: InterfaceType): string => {
    const funcs = i.functions.map((f) => funcToGo(i, f, special)).join("\n\n");

    return `
//=== ${i.name} ===

${funcs}
`;
  };

export const intfaceToVar = (i: InterfaceType): string => {
  return `var ${firstLetterToLowerCase(i.name)} api.${i.name}`;
};

export const intfaceToGetter = (i: InterfaceType): string => {
  return `${firstLetterUpperCase(i.name)}() api.${firstLetterUpperCase(
    i.name,
  )}`;
};

export const intfaceToInit = (i: InterfaceType): string => {
  return `${firstLetterToLowerCase(i.name)} = init.${firstLetterUpperCase(
    i.name,
  )}()`;
};

export const intfaceToHandles = (i: InterfaceType): string => {
  return `var ${firstLetterToLowerCase(i.name)}_handles []api.${i.name}`;
};

export const structMapper = (i: StructType): string => {
  const propsGo = i.properties.map(propFromC).join(",\n  ");
  const propsC = i.properties
    .flatMap((p) => {
      // Every field crosses by value: `propToC` declares a custom-typed field as
      // `Source typ;` (no `toCustom` in the C mapping) and `typeMapperCgo.toCustom`
      // renders it `C.Source`, while `C<Type>` returns a `C.Type`. Taking the address
      // of that conversion — `&CSource(fromGo.Typ)` — was both a type mismatch and not
      // valid Go, since `&f(x)` is never addressable (#12).
      const prop = propFromGo(p);
      return needsLength(p.type) ? [prop, propLengthFromGo(p)] : [prop];
    })
    .join(",\n  ");

  return `
func Go${i.name}(fromC *C.${i.name}) api.${i.name} {
	return api.${i.name}{
		${propsGo},
	}
}

func C${i.name}(fromGo api.${i.name}) C.${i.name} {
	return C.${i.name}{
		${propsC},
	}
}
	`;
};

/**
 * Statements releasing the C memory reachable from `expr`, a C value of `type`.
 * Scalars and enums own nothing; strings and byte arrays are freed directly;
 * arrays release their elements before their own backing storage.
 */
const freeValue = (
  type: string,
  expr: string,
  enums: StructType[],
): string[] => {
  if (type.endsWith("[]")) {
    const element = freeValue(type.substring(0, type.length - 2), "e", enums);
    const loop =
      element.length === 0
        ? []
        : [
            `for _, e := range unsafe.Slice(${expr}, int(${expr}_length)) {`,
            ...element.map((s) => `  ${s}`),
            `}`,
          ];

    return [...loop, `C.free(unsafe.Pointer(${expr}))`];
  }

  if (type === "string" || type === "Uint8Array") {
    return [`C.free(unsafe.Pointer(${expr}))`];
  }

  // enums cross as plain C enum values, scalars as plain C scalars
  if (!cgo.isCustom(type) || enums.some((e) => e.name === type)) {
    return [];
  }

  return [`Free${type}(&${expr})`];
};

export const structFreer =
  (enums: StructType[]) =>
  (s: StructType): string => {
    const body = s.properties
      .flatMap((p) => freeValue(p.type, `fromC.${p.name}`, enums))
      .join("\n  ");

    return `
//export Free${s.name}
func Free${s.name}(fromC *C.${s.name}) {
  ${body}
}
	`;
  };

export const enumMapper = (s: StructType): string => {
  const propsGo = s.properties
    .map((p, i) => `if *fromC == ${i} { return "${p.name}" }`)
    .join("\n  ");

  const propsC = s.properties
    .map((p, i) => `if fromGo == "${p.name}" { return ${i} }`)
    .join("\n  ");

  return `
func Go${s.name}(fromC *C.${s.name}) api.${s.name} {
  ${propsGo}

  panic(fmt.Sprintf("Unknown ordinal for ${s.name}: %d", *fromC))
}

func C${s.name}(fromGo api.${s.name}) C.${s.name} {
  ${propsC}

  panic(fmt.Sprintf("Unknown value for ${s.name}: %s", fromGo))
}
	`;
};

export const propFromC = (v: VarType): string => {
  return `${firstLetterUpperCase(v.name)}: ${valueToGo(
    v.type,
    `fromC.${v.name}`,
  )}`;
};

export const propFromGo = (v: VarType): string => {
  return `${v.name}: ${valueToCgoParam(
    v.type,
    `fromGo.${firstLetterUpperCase(v.name)}`,
  )}`;
};

export const propLengthFromGo = (v: VarType): string => {
  return `${v.name}_length: C.size_t(len(fromGo.${firstLetterUpperCase(
    v.name,
  )}))`;
};

export const propFromGoPointer = (v: VarType): string => {
  return `${v.name}: ${valueToCgoParam(
    v.type,
    `fromGo.${firstLetterUpperCase(v.name)}`,
    true,
  )}`;
};

export const structToC = (s: StructType): string => {
  const props = s.properties.map(propToC).join(";\n  ");

  return `
typedef struct ${s.name} {
  ${props};
} ${s.name};
	`;
};

export const enumToC = (s: StructType): string => {
  const props = s.properties.map((p) => p.name).join(",\n  ");

  return `	  
typedef enum ${s.name} {
  ${props}
} ${s.name};
		  `;
};

export const propToC = (v: VarType): string => {
  const result = `${typeToC(v.type)} ${v.name}`;

  if (needsLength(v.type)) {
    return `${result}; size_t ${v.name}_length`;
  }

  return result;
};

const cgoToGoBridge: BridgeMapping = {
  handle: "handle int64",
  closer: "void",
  paramIn: (p: VarType) =>
    needsLength(p.type)
      ? `${p.name} ${typeToCgo(p.type)}, ${p.name}_length C.size_t`
      : `${p.name} ${typeToCgo(p.type)}`,
  paramOut: (p: VarType) => valueToGo(p.type, p.name),
  handles: (type: string) => `${type}_handles`,
  handleValue: (type: string) => `${type}_handles[handle]`,
  typeToName: (type: string) => firstLetterToLowerCase(type),
  cleanup: (handle: string) => `\n  ${handle} = nil`,
  wrapper: (iname: string, fname: string) =>
    `${firstLetterUpperCase(iname)}_${firstLetterUpperCase(fname)}`,
  wrapped: (_iname: string, fname: string) => `${firstLetterUpperCase(fname)}`,
  folded: (obj: string) => `folded := ${obj}`,
  obj(type: string, handle: boolean, fold: boolean) {
    const name = this.typeToName(type);
    return handle ? `${name}_handles[handle]` : fold ? "folded" : name;
  },
  call: (obj: string, func: string, params: string[]) =>
    `${obj}.${func}(${params.join(", ")})`,
  body1(handleType: string, obj: string, func: string, params: string[]) {
    const handleName = this.typeToName(handleType);
    const handle = this.call(obj, func, params);
    return [
      `${handleName}_handles = append(${handleName}_handles, ${handle})`,
      `return int64(len(${handleName}_handles) - 1)`,
    ];
  },
  body2(f: FunctionType, obj: string, func: string, params: string[]) {
    const returnsNew = [];
    const vars = [];
    if (f.returnType !== "void") {
      vars.push("result");
    }
    if (f.returnOptional) {
      vars.push("ok");
    }
    if (f.throws) {
      vars.push("err");
    }

    const handle = this.call(obj, func, params);
    returnsNew.push(`${vars.join(", ")} := ${handle}`);

    if (f.returnOptional) {
      // Both branches: writing only the `1` made an absent value indistinguishable
      // from a caller variable that happened to be non-zero, so the contract had to
      // require zero-initialization (#51). It does not any more.
      returnsNew.push(`if ok { *cok = 1 } else { *cok = 0 }`);
    }
    if (f.throws) {
      returnsNew.push(`if err != nil { *cerr = C.CString(err.Error()) }`);
    }
    if (f.returnType !== "void") {
      if (needsLength(f.returnType)) {
        returnsNew.push(`*clen = C.size_t(len(result))`);
      }
      returnsNew.push(valueToCgoReturn(f.returnType, "result"));
    }
    return returnsNew;
  },
  body3(returnType: string, obj: string, func: string, params: string[]) {
    const call = this.call(obj, func, params);

    if (!needsLength(returnType)) {
      return [valueToCgoReturn(returnType, call)];
    }

    return [
      `result := ${call}`,
      `*clen = C.size_t(len(result))`,
      valueToCgoReturn(returnType, "result"),
    ];
  },
  paramRet: (f: FunctionType) => {
    const newParams = [];
    if (needsLength(f.returnType)) {
      newParams.push("clen *C.size_t");
    }
    if (f.returnOptional) {
      newParams.push("cok *C.short");
    }
    if (f.throws) {
      newParams.push("cerr **C.char");
    }
    return newParams;
  },
  return: (type: string, handle: boolean, fold: boolean) =>
    handle ? `int64` : fold ? `api.${type}` : typeToCgo(type),
  funcDef: (
    name: string,
    params: string,
    returns: string,
    body: string,
  ) => `//export ${name}
	func ${name}(${params}) ${returns} {
		${body}
	}`,
};

export const valueToGo = (type: string, value: string): string => {
  return go.value(type, value);
};

export const funcToGo = (
  i: InterfaceType,
  f: FunctionType,
  special: Special,
): string => bridgeToLang(i, f, special, cgoToGoBridge);

export const typeToCgo = (type: string): string => {
  return cgo.type(type);
};

export const valueToCgo = (
  type: string,
  value: string,
  prefix: string,
  pointer?: boolean,
): string => {
  return (
    (pointer && cgo.isCustom(type) && !cgo.isArray(type) ? "&" : "") +
    cgo.value(type, value, prefix)
  );
};

export const valueToCgoParam = (
  type: string,
  value: string,
  pointer?: boolean,
): string => valueToCgo(type, value, "", pointer);

export const valueToCgoReturn = (type: string, value: string): string =>
  valueToCgo(type, value, "return ");

// return byte array: https://stackoverflow.com/questions/70531497/how-to-return-a-byte-slice-in-go-to-c
