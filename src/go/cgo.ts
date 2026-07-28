import type {
  ApiType,
  FunctionType,
  InterfaceType,
  StructType,
  VarType,
} from "../common/api.ts";
import { isModelType, isStringEnum } from "../common/api.ts";
import { typeToC } from "../common/c.ts";
import { GENERATED } from "../common/generated.ts";
import type { Generator } from "../common/index.ts";
import type { Result } from "../common/io.ts";
import {
  type BridgeMapping,
  bridgeToLang,
  foldOrder,
  needsLength,
  type Special,
} from "../common/lang.ts";
import {
  firstLetterToLowerCase,
  firstLetterUpperCase,
} from "../common/schema.ts";
import { cgo, go, MODEL_PKG, modelFunc } from "./lang.ts";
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
const makefile = (lib: string): string => `# ${GENERATED}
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

/**
 * What `make shared` leaves in this directory, ignored by name.
 *
 * The three library names are the same platform triple the Makefile computes, and the header
 * is what `-buildmode=c-shared` writes beside it — so all four are derived from `lib` and
 * none of them is a guess. Every one is build output that a consumer would otherwise notice
 * only by finding a 4 MB `.dylib` in a diff.
 *
 * **Rewritten**, not scaffolded, unlike the two files next to it: every line follows from
 * `go.cgo.lib`, so renaming the library has to rename these with it. There is nothing here a
 * consumer would want to add — this directory holds the wrapper, the Makefile and their
 * products, and nothing else.
 */
const gitignore = (lib: string): string => `# ${GENERATED}
#
# The products of \`make shared\`, which land here unless OUT says otherwise — with
# \`make shared OUT=…\` they are yours to ignore wherever you sent them.

lib${lib}.so
lib${lib}.dylib
${lib}.dll
lib${lib}.h
`;

/**
 * The factory `InitLibrary` asks for every `@singleton`, in the `cgo` package — the one
 * function a consumer writes by hand. The name used to be written unconditionally, which
 * made it an unstated requirement on the consumer's own code (#18); `go.cgo.factory`
 * overrides it.
 */
export const FACTORY = "NewInit";

/**
 * Whether — and how — to scaffold the factory file. `pkgImpl` wires each getter to the
 * generated stubs' `New<Interface>()`; without it the getters `panic`, because genffi then
 * has no constructor to name at all.
 */
export type InitCfg = { pkgImpl?: string };

export const generateCgoWrapper = (
  name: string,
  api: ApiType,
  pkg: string,
  pkgApi: string,
  module: string,
  _dataNs: string[],
  filePrefixes: Record<string, string> = {},
  lib: string = libraryName(module),
  factory: string = FACTORY,
  /** Omitted means the consumer writes the factory, which is what genffi always did. */
  init?: InitCfg,
  /**
   * The Go model package, when `GenApi` names a `GenModel` type. Only the wrapper decodes
   * and encodes them, so it is the one target that imports both — and a definitions file
   * that names none leaves this unset and the import unwritten. CFG013 is what reports a
   * `go.api` that would need it with no `go.model` configured.
   */
  pkgModel?: string,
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
      generateClib(api, module, pkg, pkgApi, specialTypes, factory, pkgModel),
    ),
    { path: `${pkg}/main/Makefile`, content: makefile(lib) },
    { path: `${pkg}/main/.gitignore`, content: gitignore(lib) },
  );

  if (init) {
    result.files.push(
      generateFile(
        "init",
        "",
        pkg,
        filePrefixes,
        generateInit(api, module, pkgApi, factory, init.pkgImpl),
        `The factory \`InitLibrary\` calls, in the package next to the wrapper. genffi
writes the shape — one getter per \`@singleton\`, which is what the generated
\`cInit\` in \`main/clib.go\` requires — and stops there, because which
implementation each one returns is yours to say.

Written only when it is absent, so it is safe to edit: every later run finds
it and leaves it alone. Delete it to get this scaffold back.

The fingerprint below is how a later run tells that the definitions have moved
on from what is here — it says so and still leaves the file alone. Keep the
line to keep being told; remove it and nothing is reported.`,
        true,
      ),
    );
  }

  return result;
};

/**
 * The scaffold for the one file genffi cannot finish: `<cgo.pkg>/init.go`.
 *
 * It exists because the wiring is the only place that names the consumer's **own**
 * constructors. `go.impl` rewrites its stubs on every run, so a factory generated
 * unconditionally would either be overwritten the moment it stopped pointing at
 * `impl.New<X>()` or stay pointing at a method that panics. Written once and never again,
 * it can be both: a compiling starting point and the consumer's file.
 */
export const generateInit =
  (
    api: ApiType,
    module: string,
    pkgApi: string,
    factory: string = FACTORY,
    pkgImpl?: string,
  ): Generator =>
  (_name: string, pkg: string): string => {
    const singletons = api.interfaces.filter((i) => i.singleton);

    const getter = (i: InterfaceType) => {
      const name = firstLetterUpperCase(i.name);
      const header = `func (${INIT_STUB}) ${name}() api.${name}`;

      // With no `impl` package to name, the same words `go.impl`'s stubs use, since it is
      // the same state: a shape that compiles and a body nobody has written yet. Over two
      // lines, because a trailing `//` comment on a one-line body would comment out the
      // closing brace.
      return pkgImpl
        ? `${header} { return impl.New${name}() }`
        : `${header} {
	// TODO: return your api.${name} implementation
	panic("not implemented yet")
}`;
    };

    const body = `type ${INIT_STUB} struct{}

${singletons.map(getter).join("\n\n")}

func ${factory}() ${INIT_STUB} { return ${INIT_STUB}{} }`;

    // Same derivation as `generateClib`, for the same reason: an api with no `@singleton`
    // at all still needs the factory — `InitLibrary` calls it unconditionally — and it
    // then references neither package.
    const imports = [
      ...(body.includes("api.") ? [`\tapi "${module}/${pkgApi}"`] : []),
      ...(body.includes("impl.") ? [`\timpl "${module}/${pkgImpl}"`] : []),
    ];

    return `package ${pkg}
${imports.length > 0 ? `\nimport (\n${imports.join("\n")}\n)\n` : ""}
${body}
`;
  };

/**
 * The type the scaffolded factory returns. Named for what it is: the getters are the
 * consumer's to fill in, and the name is the first thing telling them so.
 */
const INIT_STUB = "initStub";

export const generateClib =
  (
    api: ApiType,
    module: string,
    pkgClib: string,
    pkgApi: string,
    special: Special,
    factory: string = FACTORY,
    pkgModel?: string,
  ): Generator =>
  (_name: string, _pkg: string): string => {
    const body = `func main() {}

//=== INIT ===

${api.interfaces
  .filter((i) => i.singleton)
  .map(intfaceToVar)
  .join("\n")}
	

${[
  ...(api.interfaces.some((i) => i.handle) ? [handlesMutex] : []),
  ...api.interfaces.filter((i) => i.handle).map(intfaceToHandles),
].join("\n\n")}

type cInit interface {
	${api.interfaces
    .filter((i) => i.singleton)
    .map(intfaceToGetter)
    .join("\n    ")}
}

//export InitLibrary
func InitLibrary() {
	var init cInit = clib.${factory}()

	${api.interfaces
    .filter((i) => i.singleton)
    .map(intfaceToInit)
    .join("\n    ")}
}

${
  api.interfaces.some((i) => i.functions.some((f) => f.async))
    ? `//=== FUTURES ===
${futuresUtil}`
    : ""
}

${foldOrder(api.interfaces).map(intfaceToGo(special)).join("\n")}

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
      ...(body.includes("sync.") ? [`import "sync"`] : []),
      ...(body.includes("api.") ? [`import api "${module}/${pkgApi}"`] : []),
      ...(body.includes("clib.") ? [`import clib "${module}/${pkgClib}"`] : []),
      ...(pkgModel && body.includes(`${MODEL_PKG}.`)
        ? [`import ${MODEL_PKG} "${module}/${pkgModel}"`]
        : []),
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

/**
 * The registry every async method's `_Start` and `_Await` go through. Emitted once, when
 * the api declares at least one async method.
 *
 * The C ABI is synchronous and the operation is not, so the call has to be split in two and
 * something has to hold the result in between. That is all a future is here: a slot, a
 * readiness signal, and an id small enough to cross as an `int64`.
 */
const futuresUtil = `
// A pending asynchronous operation.
//
// \`done\` is both the readiness signal and the only synchronization the payload needs: the
// goroutine writes result/ok/err *before* closing it, and an awaiting thread reads them
// *after* receiving from it, so the close is the happens-before edge. Adding a lock around
// the fields would be redundant, not safer.
type futureSlot struct {
	done   chan struct{}
	result any
	ok     bool
	err    error
}

// A map with a monotonic counter, unlike the handle tables, which are slices that only
// grow. The difference is lifetime: a handle index stays valid for the life of the process,
// while a future is consumed by the Await that collects it and its slot has to go back, or
// every call leaks one.
var (
	futures_mu   sync.Mutex
	futures      = map[int64]*futureSlot{}
	futures_next int64
)

func newFuture() (*futureSlot, int64) {
	futures_mu.Lock()
	defer futures_mu.Unlock()
	futures_next++
	slot := &futureSlot{done: make(chan struct{})}
	futures[futures_next] = slot
	return slot, futures_next
}

func lookupFuture(id int64) *futureSlot {
	futures_mu.Lock()
	defer futures_mu.Unlock()
	return futures[id]
}

// takeFuture blocks until the operation completes, then releases the slot. An id is good
// for exactly one await.
//
// An unknown id panics rather than blocking, which is the same policy the handle tables
// apply to a closed slot: the consumer-side wrapper is what guarantees each id is awaited
// once, and a panic crossing the FFI boundary takes the process — far easier to place than
// a thread parked forever on a channel nothing will ever close.
func takeFuture(id int64) *futureSlot {
	slot := lookupFuture(id)
	if slot == nil {
		panic(fmt.Sprintf("no pending operation with id %d: it was already awaited, or freed", id))
	}

	<-slot.done

	futures_mu.Lock()
	defer futures_mu.Unlock()
	delete(futures, id)
	return slot
}

// Future_Poll reports whether an operation has finished, without waiting for it. 1 when the
// result is ready to be awaited, 0 while it is still running.
//
// This is what a caller on an event loop uses instead of blocking a thread in the Await.
//export Future_Poll
func Future_Poll(future int64) C.short {
	slot := lookupFuture(future)
	if slot == nil {
		panic(fmt.Sprintf("no pending operation with id %d: it was already awaited, or freed", future))
	}

	select {
	case <-slot.done:
		return C.short(1)
	default:
		return C.short(0)
	}
}

// Future_Free detaches the caller from an operation and discards its result. Safe before or
// after completion, and safe to call on an id that no longer exists.
//
// It does not *cancel* anything: the goroutine runs to completion and its result is dropped
// on the floor. Any side effect the operation has still happens.
//export Future_Free
func Future_Free(future int64) {
	futures_mu.Lock()
	defer futures_mu.Unlock()
	delete(futures, future)
}

// Future_Count is how many operations have been started and neither awaited nor freed. For
// tests and diagnostics: a count that does not come back to zero is a leak.
//export Future_Count
func Future_Count() int64 {
	futures_mu.Lock()
	defer futures_mu.Unlock()
	return int64(len(futures))
}
`;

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

/**
 * The one mutex guarding every handle table. Emitted once, when the api has at least one
 * `@handle` interface.
 *
 * One lock for all the tables rather than one each: a handle operation is a slice index
 * or an append, so the critical section is a few instructions, and contention between two
 * different handle types is not worth three more package-level variables to reason about.
 */
export const handlesMutex = "var handles_mu sync.RWMutex";

/**
 * A `@handle` table and the three accessors every reference to it goes through.
 *
 * The table is shared mutable state, and the *slice header* is the part that matters: an
 * append that outgrows the backing array rewrites the header, and reading it unsynchronized
 * while that happens is a data race — not a stale read that resolves itself, but undefined
 * behavior. That was already reachable by a consumer calling from two threads; an async
 * `_Await` registering a handle from a goroutine makes concurrent access the normal case
 * rather than the unlucky one.
 *
 * Slots are still never reused and the table still only grows, so an index stays valid for
 * the life of the process. The lock is about the header, not the lifetime.
 */
export const intfaceToHandles = (i: InterfaceType): string => {
  const name = firstLetterToLowerCase(i.name);
  const upper = firstLetterUpperCase(i.name);

  return `var ${name}_handles []api.${i.name}

func get${upper}Handle(handle int64) api.${i.name} {
	handles_mu.RLock()
	defer handles_mu.RUnlock()
	return ${name}_handles[handle]
}

func add${upper}Handle(value api.${i.name}) int64 {
	handles_mu.Lock()
	defer handles_mu.Unlock()
	${name}_handles = append(${name}_handles, value)
	return int64(len(${name}_handles) - 1)
}

func clear${upper}Handle(handle int64) {
	handles_mu.Lock()
	defer handles_mu.Unlock()
	${name}_handles[handle] = nil
}`;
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

/**
 * The Go↔C conversion for an enum. C is the ordinal either way; what differs is the Go
 * value, and it has to match what `enumToGo` declared — the member's own name for a
 * string-valued enum, the ordinal constant for a numeric one (#63). Comparing an `int`-typed
 * enum against `"RAW"` would not compile any more than declaring it wrong did.
 *
 * Both directions keep their `panic`: an ordinal the enum does not declare is a boundary
 * violation, and mapping it to *some* member silently would be worse than stopping.
 */
export const enumMapper = (s: StructType): string => {
  const stringValued = isStringEnum(s);
  const value = (p: VarType) =>
    stringValued ? `"${p.name}"` : `api.${s.name}${p.name}`;

  const propsGo = s.properties
    .map((p, i) => `if *fromC == ${i} { return ${value(p)} }`)
    .join("\n  ");

  const propsC = s.properties
    .map((p, i) => `if fromGo == ${value(p)} { return ${i} }`)
    .join("\n  ");

  return `
func Go${s.name}(fromC *C.${s.name}) api.${s.name} {
  ${propsGo}

  panic(fmt.Sprintf("Unknown ordinal for ${s.name}: %d", *fromC))
}

func C${s.name}(fromGo api.${s.name}) C.${s.name} {
  ${propsC}

  panic(fmt.Sprintf("Unknown value for ${s.name}: ${stringValued ? "%s" : "%d"}", fromGo))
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

// `propFromGoPointer` stood here, taking the address of a custom-typed struct field
// instead of copying it. Deleted with the `pointer` flag it was the only caller of
// (#60): **every struct field crosses by value**, which is what `structToC` declares, so
// there was no shape it would have been correct for. `structMapper` uses `propFromGo` for
// every property, custom types included (#12).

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

/**
 * The local a decoded `GenModel` parameter is bound to. Named after the parameter rather
 * than reusing its name, because the parameter is still in scope holding the `*C.char` —
 * and the `Go`-typed value has to be a second identifier for the goroutine in an async
 * `_Start` to take it as an argument. Claims `<name>_value` alongside `<name>_err`, the
 * same way a length-carrying parameter claims `<name>_length` (API009).
 */
const modelLocal = (name: string) => `${name}_value`;

/**
 * The expression `*clen` measures and `C.CBytes` copies, plus whatever statement produces
 * it. A `GenModel` result is encoded first, into a local of its own; everything else is
 * already the value the caller returns.
 */
const returnBytes = (type: string, result: string): [string, ...string[]] =>
  isModelType(type)
    ? ["result_json", `result_json := ${modelFunc("Marshal", type)}(${result})`]
    : [result];

const cgoToGoBridge: BridgeMapping = {
  handle: "handle int64",
  future: "future int64",
  futureReturn: "int64",
  closer: "void",
  paramIn: (p: VarType) =>
    needsLength(p.type)
      ? `${p.name} ${typeToCgo(p.type)}, ${p.name}_length C.size_t`
      : `${p.name} ${typeToCgo(p.type)}`,
  // A `GenModel` parameter was decoded by `paramPre` below, into a local named after it.
  // Nothing is converted here, and `valueMapperGo` declares no `toModel` on purpose: the
  // conversion is two-valued, so anything reaching it would be a caller that skipped the
  // prologue, and throwing beats emitting Go that does not compile.
  paramOut: (p: VarType) =>
    isModelType(p.type) ? modelLocal(p.name) : valueToGo(p.type, p.name),
  paramPre(p: VarType, f: FunctionType, zero: string) {
    if (!isModelType(p.type)) {
      return [];
    }

    const err = `${p.name}_err`;
    const decode = `${modelLocal(p.name)}, ${err} := ${modelFunc("Unmarshal", p.type)}(${valueToGo("Uint8Array", p.name)})`;

    // `@throws` is the only shape with somewhere to put the failure. Without it the
    // wrapper panics, which is the policy an unknown handle and a twice-awaited future
    // already get: bytes that are not the declared type are a boundary violation, and
    // calling the method with a zero value would be worse than stopping.
    if (!f.throws) {
      return [
        decode,
        `if ${err} != nil { panic(fmt.Sprintf("${p.name}: %v", ${err})) }`,
      ];
    }

    // An async `_Start` has no `cerr` — it belongs to the `_Await` that has not been
    // called yet — so the failure is handed over as a future that is already done. The
    // caller awaits it exactly as it would any other and reads the error there.
    if (f.async) {
      return [
        decode,
        `if ${err} != nil {`,
        `  fut, future := newFuture()`,
        `  fut.err = ${err}`,
        `  close(fut.done)`,
        `  return future`,
        `}`,
      ];
    }

    // The zero value is **declared** rather than written as a literal, because there is no
    // one literal that fits every return type: `nil` for a pointer, `0` for a scalar or an
    // enum, `C.X{}` for a struct crossing by value. `var zero T` is all three at once and
    // needs to know which it is — so a return shape added later cannot be got wrong here.
    // Declared inside the `if`, so two model parameters do not collide over the name.
    return [
      decode,
      `if ${err} != nil {`,
      ...(zero ? [`  var zero ${zero}`] : []),
      `  *cerr = C.CString(${err}.Error())`,
      `  return${zero ? " zero" : ""}`,
      `}`,
    ];
  },
  /** The rendered return type, which `paramPre` declares a zero value of. */
  zero(type: string, handle: boolean, fold: boolean) {
    return this.return(type, handle, fold);
  },
  handles: (type: string) => `${type}_handles`,
  handleValue: (type: string) =>
    `get${firstLetterUpperCase(type)}Handle(handle)`,
  typeToName: (type: string) => firstLetterToLowerCase(type),
  cleanup: (type: string) =>
    `\n  clear${firstLetterUpperCase(type)}Handle(handle)`,
  wrapper: (iname: string, fname: string) =>
    `${firstLetterUpperCase(iname)}_${firstLetterUpperCase(fname)}`,
  wrapped: (_iname: string, fname: string) => `${firstLetterUpperCase(fname)}`,
  folded: (obj: string) => `folded := ${obj}`,
  obj(type: string, handle: boolean, fold: boolean) {
    return handle
      ? `get${firstLetterUpperCase(type)}Handle(handle)`
      : fold
        ? "folded"
        : this.typeToName(type);
  },
  call: (obj: string, func: string, params: string[]) =>
    `${obj}.${func}(${params.join(", ")})`,
  body1(handleType: string, obj: string, func: string, params: string[]) {
    return [
      `return add${firstLetterUpperCase(handleType)}Handle(${this.call(obj, func, params)})`,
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
      // A `GenModel` result is a struct or an interface: `len()` does not apply to it, so
      // the encoding has to exist before `*clen` can measure anything. `Marshal<T>` of a
      // nil interface is nil, which is what the `@throws` branch above just left behind —
      // so a failed call writes `*clen = 0` and returns a null pointer, exactly as one
      // returning `Uint8Array` does.
      const [value, ...marshal] = returnBytes(f.returnType, "result");

      returnsNew.push(...marshal);
      if (needsLength(f.returnType)) {
        returnsNew.push(`*clen = C.size_t(len(${value}))`);
      }
      returnsNew.push(valueToCgoReturn(f.returnType, value));
    }
    return returnsNew;
  },
  body3(returnType: string, obj: string, func: string, params: string[]) {
    const call = this.call(obj, func, params);

    if (!needsLength(returnType)) {
      return [valueToCgoReturn(returnType, call)];
    }

    // The marshal wraps the *call*, so the one local this shape declares still holds the
    // bytes `*clen` measures and `C.CBytes` copies.
    return [
      `result := ${isModelType(returnType) ? `${modelFunc("Marshal", returnType)}(${call})` : call}`,
      `*clen = C.size_t(len(result))`,
      valueToCgoReturn(returnType, "result"),
    ];
  },
  asyncStart(
    i: InterfaceType,
    f: FunctionType,
    recv: string,
    paramsIn: string[],
  ) {
    // Closure *parameters*, not captured variables. The Go spec evaluates a `go`
    // statement's function value and its arguments in the calling goroutine, so every
    // C→Go conversion below happens while `_Start` is still on the stack — which is the
    // whole reason the caller's existing memory contract survives async unchanged: it
    // still only has to keep its arguments alive for the duration of the call.
    //
    // Capturing them instead would defer the conversions into the goroutine, where they
    // would read pointers the caller has by then been told it may release.
    const params = [
      `recv api.${firstLetterUpperCase(i.name)}`,
      ...f.params.map((p) => `${p.name} ${typeToGo(p.type)}`),
    ];

    const vars = [
      ...(f.returnType === "void" ? [] : ["result"]),
      ...(f.returnOptional ? ["ok"] : []),
      ...(f.throws ? ["err"] : []),
    ];

    const call = this.call(
      "recv",
      this.wrapped(i.name, f.name),
      f.params.map((p) => p.name),
    );

    return [
      `fut, future := newFuture()`,
      `go func(${params.join(", ")}) {`,
      ...(vars.length === 0
        ? [`  ${call}`]
        : [
            `  ${vars.join(", ")} := ${call}`,
            ...vars.map((v) => `  fut.${v} = ${v}`),
          ]),
      `  close(fut.done)`,
      `}(${[recv, ...paramsIn].join(", ")})`,
      `return future`,
    ];
  },
  asyncAwait(f: FunctionType, returnsHandle: boolean) {
    // `Promise<void>` with neither tag has nothing to read off the slot — it only has to
    // *wait* — and Go rejects a local that is declared and never used. So the wait is a
    // bare statement in that one case, and a binding in every other.
    const reads = f.returnType !== "void" || f.returnOptional || f.throws;
    const lines = [reads ? `fut := takeFuture(future)` : `takeFuture(future)`];

    // `result` comes back out of an `any`, so its static type has to be restated. The
    // two-value form rather than the panicking one: the value was put in by generated
    // code one function away, so a failed assertion is not a condition a caller can
    // provoke, and the zero value is what the non-returning branches want anyway.
    if (f.returnType !== "void") {
      lines.push(`result, _ := fut.result.(${typeToGo(f.returnType)})`);
    }

    // Same order and the same both-branch write as the synchronous path in `body2`.
    if (f.returnOptional) {
      lines.push(`if fut.ok { *cok = 1 } else { *cok = 0 }`);
    }
    if (f.throws) {
      lines.push(`if fut.err != nil { *cerr = C.CString(fut.err.Error()) }`);
    }

    if (f.returnType === "void") {
      return lines;
    }

    if (returnsHandle) {
      // Registration happens here rather than in the goroutine, so that it runs on the
      // awaiting thread and an operation nobody ever awaits never claims a slot at all.
      lines.push(
        `return add${firstLetterUpperCase(f.returnType)}Handle(result)`,
      );
      return lines;
    }

    const [value, ...marshal] = returnBytes(f.returnType, "result");

    lines.push(...marshal);
    if (needsLength(f.returnType)) {
      lines.push(`*clen = C.size_t(len(${value}))`);
    }
    lines.push(valueToCgoReturn(f.returnType, value));

    return lines;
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

/**
 * The Go spelling of a type, as the `api` package declares it. Qualified, because the
 * wrapper is `package main` and everything custom lives next door — the same reason the
 * implementation stubs pass an `apiPkg`.
 */
export const typeToGo = (type: string): string => go.type(type, "api");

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
): string => cgo.value(type, value, prefix);

export const valueToCgoParam = (type: string, value: string): string =>
  valueToCgo(type, value, "");

export const valueToCgoReturn = (type: string, value: string): string =>
  valueToCgo(type, value, "return ");

// return byte array: https://stackoverflow.com/questions/70531497/how-to-return-a-byte-slice-in-go-to-c
