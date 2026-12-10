import type {
  ApiType,
  FunctionType,
  InterfaceType,
  StructType,
  VarType,
} from "../common/api.ts";
import { isModelType, isStringEnum, twoWay } from "../common/api.ts";
import { typeToC } from "../common/c.ts";
import { ANSWER } from "../common/exports.ts";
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
import { funcHeaderPkg, generateFile } from "./shared.ts";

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
    callback: api.interfaces.filter((i) => i.callback).map((i) => i.name),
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
	defer recoverExport("InitLibrary")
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
}${
      // The leading newline is *inside* the branch, so a definitions file with no `@callback`
      // is byte-identical to what it produced before callbacks existed — which is the whole
      // of what `examples.test.ts` checks against the committed `gen-fold` tree.
      api.interfaces.some((i) => i.callback)
        ? `
//=== CALLBACKS ===
${callbacksUtil(
  api.interfaces.some((i) => i.callback && i.functions.some(twoWay)),
)}
${api.interfaces
  .filter((i) => i.callback)
  .map(intfaceToProxy(callbackOrdinals(api)))
  .join("\n")}`
        : ""
    }

${foldOrder(api.interfaces.filter((i) => !i.callback))
  .map(intfaceToGo(special))
  .join("\n")}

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
      ...(body.includes("errors.") ? [`import "errors"`] : []),
      ...(body.includes("fmt.") ? [`import "fmt"`] : []),
      ...(body.includes("os.") ? [`import "os"`] : []),
      ...(body.includes("debug.") ? [`import "runtime/debug"`] : []),
      ...(body.includes("unsafe.") ? [`import "unsafe"`] : []),
      ...(body.includes("sync.") ? [`import "sync"`] : []),
      ...(body.includes("time.") ? [`import "time"`] : []),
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
 *
 * Waiting comes in three shapes, and the caller picks one per operation: block in the
 * `_Await` (`takeFuture`), ask without waiting (`Future_Poll`), or block once for *whichever*
 * operation finishes first (`Ffi_WaitAny`) and then collect a result already known to be
 * there. The last is what lets one thread serve every operation in flight, and it is the
 * mirror of `Callback_Next` in `callbacksUtil` — same shape, and deliberately.
 */
const futuresUtil = `
// A pending asynchronous operation.
//
// \`done\` is both the readiness signal and the only synchronization the payload needs: the
// goroutine writes result/ok/err *before* closing it, and an awaiting thread reads them
// *after* receiving from it, so the close is the happens-before edge. Adding a lock around
// the fields would be redundant, not safer.
//
// \`handed\` is the exception: it is written by whichever Ffi_WaitAny reports the id and read
// by every one after, which the close orders nothing about — so it is guarded by futures_mu,
// like the map it lives in.
type futureSlot struct {
	done   chan struct{}
	result any
	ok     bool
	err    error
	handed bool
}

// A map with a monotonic counter, unlike the handle tables, which are slices that only
// grow. The difference is lifetime: a handle index stays valid for the life of the process,
// while a future is consumed by the Await that collects it and its slot has to go back, or
// every call leaks one.
var (
	futures_mu   sync.Mutex
	futures      = map[int64]*futureSlot{}
	futures_next int64
	// Buffered to one, and sent without blocking: it is a *signal* that something completed,
	// not a carrier of which one — Ffi_WaitAny re-scans on every wake, so a full buffer
	// already says what a second send would. Dropping it is correct rather than lossy.
	futures_wake = make(chan struct{}, 1)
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

// readyFuture publishes a completed operation. Every goroutine that fills a slot ends here
// rather than closing \`done\` itself, because the close alone is invisible to a caller parked
// in Ffi_WaitAny — it has no channel to select on but this one.
func readyFuture(slot *futureSlot) {
	close(slot.done)

	select {
	case futures_wake <- struct{}{}:
	default:
	}
}

// handFuture claims one operation that has completed and has not been reported yet, or 0 if
// there is none. Split out of Ffi_WaitAny so the lock is held for the scan and nothing else.
func handFuture() int64 {
	futures_mu.Lock()
	defer futures_mu.Unlock()

	for id, slot := range futures {
		if slot.handed {
			continue
		}

		select {
		case <-slot.done:
			slot.handed = true
			return id
		default:
		}
	}

	return 0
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

// Ffi_WaitAny blocks until *some* started operation has completed and hands back its id, or
// returns 0 when timeout_ms elapses first. The id is then awaited exactly as one the caller
// has been holding all along — the matching _Await returns without waiting, because the
// result is already there.
//
// This is the export that collapses the per-operation await thread: a caller runs one drain
// loop for the whole process instead of parking a thread inside every _Await. A thread pool
// cannot fix that on its own, because the thread is blocked in a downcall and stays blocked
// for as long as the operation takes.
//
// The timeout exists so a caller's drain loop can notice its own stop flag; it is not a
// polling interval, because the wait is a channel receive rather than a sleep. Which is also
// why there is no shutdown here to match Callback_Shutdown: a drain loop leaves by not
// calling this again, and nothing on the Go side is waiting for it.
//
// Two properties the caller depends on:
//
//   - **Each id is reported once.** The result stays in the registry until an _Await collects
//     it, so a second report would hand one operation to two collectors.
//   - **Readiness is *scanned*, not queued.** A caller that never calls this still completes
//     operations, and a queue of completed ids nobody drains would grow without bound. The map
//     is only ever as large as the number in flight.
//export Ffi_WaitAny
func Ffi_WaitAny(timeout_ms C.int) int64 {
	timer := time.NewTimer(time.Duration(timeout_ms) * time.Millisecond)
	defer timer.Stop()

	for {
		if id := handFuture(); id != 0 {
			return id
		}

		select {
		case <-futures_wake:
		case <-timer.C:
			return 0
		}
	}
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
// recoverExport and recoverExportErr are deferred by every export, and have to be the
// deferred function itself: recover only stops a panic when called from that directly.
func recoverExport(export string) {
	if rec := recover(); rec != nil {
		fmt.Fprintf(os.Stderr, "%s: recovered panic: %v\\n%s", export, rec, debug.Stack())
	}
}

func recoverExportErr(export string, cerr **C.char) {
	if rec := recover(); rec != nil {
		*cerr = C.CString(fmt.Sprintf("%s: recovered panic: %v", export, rec))
	}
}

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

/**
 * The registry every upcall goes through. Emitted once, when the api declares at least one
 * `@callback` interface — the mirror of `futuresUtil`, and deliberately the same shape:
 * a slot, an id small enough to cross as an `int64`, and generic exports that name no
 * declared type.
 *
 * There are no function pointers in the C ABI, and that is the point rather than a
 * simplification. cgo cannot call one without a static shim, every caller language would
 * have to build its own stubs, and Node cannot be entered from a foreign thread at all —
 * so the library **queues** an invocation and the caller drains it on a thread of its own.
 * One mechanism, consumable from Java, Node and hand-written C alike — and the same one
 * `Ffi_WaitAny` gives async, on a drain loop of its own.
 *
 * Posting a fire-and-forget callback never blocks: the method returns `void` and cannot fail,
 * so there is nothing for the implementation to wait for; the queue absorbs the difference in
 * speed between the two sides, and `Callback_Count` is what makes a backlog visible.
 *
 * A **two-way** method — one carrying `@throws`, which is what `twoWay` reads — inverts that
 * for itself alone: `postCallbackAnswer` parks the emitting goroutine until the caller's
 * `<Iface>_<Method>_Return` arrives. The whole of the machinery for it is emitted only when
 * the api declares one, so a fire-and-forget definitions file produces exactly the text it
 * produced before answers existed.
 */
const callbacksUtil = (answers: boolean) => `
// A posted upcall: which listener it is for, which method, and the arguments the
// implementation passed — still as Go values. They are converted to C only when the
// caller collects them, in the generated <Iface>_<Method>_Args accessor, so an
// invocation nobody drains costs no C memory.
type callbackInvocation struct {
	listener int64
	method   int32
	args     []any${
    answers
      ? `
	// Non-nil only for a two-way method, and the flag every branch below reads to tell the
	// two shapes apart: it is where the caller's answer is handed back, and its presence is
	// what says the invocation is not over when its arguments have been collected.
	answer chan callbackAnswer`
      : ""
  }
}${
  answers
    ? `

// What a two-way callback answered: the value, whether it was present, and what it failed
// with. Only the legs the method declared are ever written — <Iface>_<Method>_Return's
// argument list is what decides, and the error leg is always there because twoWay *is*
// @throws.
type callbackAnswer struct {
	value any
	ok    bool
	err   error
}

// goError is the answer's error leg as it arrives: the caller's own string, NULL for success.
// C.GoString copies, so the string stays the caller's to free — the same borrow a downcall
// parameter is, because that is the direction this travels.
func goError(err *C.char) error {
	if err == nil {
		return nil
	}

	return errors.New(C.GoString(err))
}`
    : ""
}

var (
	callbacks_mu      sync.Mutex
	callbacks         = map[int64]bool{}
	callbacks_next    int64
	callbacks_queue   []*callbackInvocation
	callbacks_pending = map[int64]*callbackInvocation{}
	// Posted and not yet collected, per listener. The whole reason it is per listener and
	// not the one global count is Callback_Unregister, which has to wait for *this*
	// listener's backlog without being held up by anybody else's.
	callbacks_inflight = map[int64]int{}
	callbacks_inv      int64
	callbacks_done     bool
	// Buffered to one, and sent without blocking: it is a *signal* that the queue is
	// non-empty, not a carrier of the work. A full buffer already says what a second send
	// would, so dropping it is correct rather than lossy.
	callbacks_wake = make(chan struct{}, 1)
	callbacks_stop = make(chan struct{})
)

// Callback_Register allocates a listener id. The caller associates it with whatever object
// it will dispatch to and passes the id wherever the api declares a @callback parameter.
//export Callback_Register
func Callback_Register() int64 {
	callbacks_mu.Lock()
	defer callbacks_mu.Unlock()
	callbacks_next++
	callbacks[callbacks_next] = true
	return callbacks_next
}

// Callback_Unregister releases a listener id: no further invocation is accepted for it, and
// the call then **waits for the ones already posted to be collected**. Returns 1 when the
// listener drained, 0 when timeout_ms elapsed first.
//
// The wait is what makes the id safe to forget. Without it, unregistering immediately after
// a call that emitted would race the caller's own drain thread and discard the tail — and
// silently, because a dropped invocation looks exactly like one that was never made. That
// is the shape a caller hits *first*: emit through a listener, return, close.
//
// Pass timeout_ms = 0 to skip the wait, which is what a caller closing a registration from
// inside one of its own callbacks must do — the thread that would have to do the draining is
// the one asking, so waiting on it would be waiting for itself.
//
// Polled rather than signalled: the wait is normally over on the first check or the one
// after, and a condition variable here would need a second wake path beside callbacks_wake
// for no measurable gain.
//export Callback_Unregister
func Callback_Unregister(listener int64, timeout_ms C.int) C.short {
	callbacks_mu.Lock()
	delete(callbacks, listener)
	callbacks_mu.Unlock()

	deadline := time.Now().Add(time.Duration(timeout_ms) * time.Millisecond)

	for {
		callbacks_mu.Lock()
		inflight := callbacks_inflight[listener]
		callbacks_mu.Unlock()

		if inflight == 0 {
			return C.short(1)
		}
		if !time.Now().Before(deadline) {
			return C.short(0)
		}

		time.Sleep(200 * time.Microsecond)
	}
}

// postCallback queues an invocation and returns immediately.
//
// An invocation for a listener that is no longer registered is **dropped**, which is a
// deliberate departure from the handle tables' policy of panicking on a closed slot. A
// registration closing while the implementation is mid-emit is an ordinary race rather
// than a boundary violation, there is nobody left to deliver to, and taking the process
// for it would be wrong. Callback_Count is what makes the drop observable.
func postCallback(listener int64, method int32, args []any) {
	${
    answers
      ? `enqueueCallback(&callbackInvocation{listener: listener, method: method, args: args})
}

// enqueueCallback appends an invocation and wakes the drain, or reports false when there is
// nobody to deliver to. Shared by the two posts so the drop policy above has one definition —
// a two-way post drops for exactly the same reasons, and turns the false into the error its
// @throws requires.
func enqueueCallback(inv *callbackInvocation) bool {
	callbacks_mu.Lock()
	if callbacks_done || !callbacks[inv.listener] {
		callbacks_mu.Unlock()
		return false
	}
	callbacks_queue = append(callbacks_queue, inv)
	callbacks_inflight[inv.listener]++
	callbacks_mu.Unlock()

	select {
	case callbacks_wake <- struct{}{}:
	default:
	}

	return true
}

// postCallbackAnswer queues a two-way invocation and **blocks** until the caller answers it.
// That park is the whole cost of a callback that answers back: the goroutine that called the
// listener waits here for the generated <Iface>_<Method>_Return.
//
// Reports false when there is no answer to be had — the listener was not registered, or the
// queue was shut down while this goroutine was parked. The proxy turns that into the error the
// method's @throws requires, so a dropped round trip is reported to the implementation rather
// than answered with an invented zero.
//
// Selecting on callbacks_stop is what makes Callback_Shutdown a release valve. Without it,
// shutting the queue down would strand every goroutine parked here with nothing left that
// could ever wake them.
func postCallbackAnswer(listener int64, method int32, args []any) (callbackAnswer, bool) {
	inv := &callbackInvocation{
		listener: listener,
		method:   method,
		args:     args,
		// Buffered to one, and there is only ever one send: returnCallback must not block on
		// a goroutine that has already given up and left through callbacks_stop.
		answer: make(chan callbackAnswer, 1),
	}

	if !enqueueCallback(inv) {
		return callbackAnswer{}, false
	}

	select {
	case answer := <-inv.answer:
		return answer, true
	case <-callbacks_stop:
		return callbackAnswer{}, false
	}
}`
      : `callbacks_mu.Lock()
	if callbacks_done || !callbacks[listener] {
		callbacks_mu.Unlock()
		return
	}
	callbacks_queue = append(callbacks_queue, &callbackInvocation{listener: listener, method: method, args: args})
	callbacks_inflight[listener]++
	callbacks_mu.Unlock()

	select {
	case callbacks_wake <- struct{}{}:
	default:
	}
}`
  }

// takeCallback collects a posted invocation's arguments and releases its slot. An id is
// good for exactly one collection, and an unknown one panics — the same policy takeFuture
// applies, and for the same reason: the caller-side wrapper is what guarantees one
// accessor call per id.
func takeCallback(inv int64) *callbackInvocation {
	callbacks_mu.Lock()
	defer callbacks_mu.Unlock()

	slot := callbacks_pending[inv]
	if slot == nil {
		panic(fmt.Sprintf("no pending callback with id %d: its arguments were already collected", inv))
	}
${
  answers
    ? `
	// A two-way invocation is only *half* over here. Its arguments have been collected, but
	// the emitting goroutine is still parked and returnCallback is what releases both the
	// slot and the listener's inflight count — so Callback_Unregister's wait covers the whole
	// round trip rather than just its outbound leg.
	if slot.answer != nil {
		return slot
	}
`
    : ""
}	delete(callbacks_pending, inv)

	// Decremented here rather than after the listener runs, and for a fire-and-forget
	// invocation that is exactly far enough: the caller reads the target *before* collecting
	// the arguments, so once this reaches zero every invocation for the listener has already
	// been bound to its object and Callback_Unregister may return.
	if callbacks_inflight[slot.listener] > 1 {
		callbacks_inflight[slot.listener]--
	} else {
		delete(callbacks_inflight, slot.listener)
	}

	return slot
}${
  answers
    ? `

// returnCallback hands a two-way callback's answer to the parked goroutine and releases its
// slot — the half of the invocation takeCallback deliberately left outstanding, and what the
// generated <Iface>_<Method>_Return calls.
//
// An unknown id panics, the same policy takeCallback and takeFuture apply: the caller-side
// wrapper is what guarantees exactly one _Return per two-way invocation, so a second one is a
// boundary violation rather than a race. The one exception is during teardown, where the
// parked goroutine has already left through callbacks_stop — there is nothing to deliver and
// nobody to report to, and a panic crossing the boundary mid-shutdown would be worse than
// silence.
func returnCallback(inv int64, answer callbackAnswer) {
	callbacks_mu.Lock()

	slot := callbacks_pending[inv]
	if slot == nil || slot.answer == nil {
		done := callbacks_done
		callbacks_mu.Unlock()

		if done {
			return
		}

		panic(fmt.Sprintf("no two-way callback with id %d awaiting an answer: it was already answered, or the method is fire-and-forget", inv))
	}

	delete(callbacks_pending, inv)

	if callbacks_inflight[slot.listener] > 1 {
		callbacks_inflight[slot.listener]--
	} else {
		delete(callbacks_inflight, slot.listener)
	}
	callbacks_mu.Unlock()

	// Buffered to one and the only send, so this cannot block — including on a goroutine that
	// gave up during shutdown and is no longer receiving.
	slot.answer <- answer
}`
    : ""
}

// Callback_Next blocks until an invocation is pending and hands back its id, writing the
// listener and the global method ordinal to the out-parameters. Returns 0 when the timeout
// elapses or the queue has been shut down.
//
// The timeout exists so a caller's drain loop can notice its own stop flag; it is not a
// polling interval, because the wait is a channel receive rather than a sleep. Having been
// handed an id, the caller MUST call the matching <Iface>_<Method>_Args accessor exactly
// once — that is what releases the slot.
//export Callback_Next
func Callback_Next(timeout_ms C.int, listener *C.longlong, method *C.int) int64 {
	timer := time.NewTimer(time.Duration(timeout_ms) * time.Millisecond)
	defer timer.Stop()

	for {
		callbacks_mu.Lock()
		if len(callbacks_queue) > 0 {
			slot := callbacks_queue[0]
			callbacks_queue[0] = nil
			callbacks_queue = callbacks_queue[1:]
			callbacks_inv++
			inv := callbacks_inv
			callbacks_pending[inv] = slot
			callbacks_mu.Unlock()

			*listener = C.longlong(slot.listener)
			*method = C.int(slot.method)
			return inv
		}
		callbacks_mu.Unlock()

		select {
		case <-callbacks_wake:
		case <-callbacks_stop:
			return 0
		case <-timer.C:
			return 0
		}
	}
}

// Callback_Shutdown stops delivery for good: every blocked Callback_Next returns 0, the
// queue is discarded and nothing further is posted. For an orderly teardown, not a pause —
// there is no way back.
//export Callback_Shutdown
func Callback_Shutdown() {
	callbacks_mu.Lock()
	defer callbacks_mu.Unlock()

	if callbacks_done {
		return
	}
	callbacks_done = true
	callbacks_queue = nil
	// Cleared with the queue, or a Callback_Unregister after shutdown would wait out its
	// whole timeout for invocations that have just been discarded.
	callbacks_inflight = map[int64]int{}
	close(callbacks_stop)
}

// Callback_Count is how many invocations have been posted and not yet collected, queued and
// handed-out alike. For tests and diagnostics: a count that does not come back to zero is a
// listener nobody is draining.
//export Callback_Count
func Callback_Count() int64 {
	callbacks_mu.Lock()
	defer callbacks_mu.Unlock()
	return int64(len(callbacks_queue) + len(callbacks_pending))
}
`;

/** The wrapper-side proxy standing in for a caller's listener. */
const proxyType = (iface: string) => `cb${firstLetterUpperCase(iface)}`;

/**
 * The body of one two-way proxy method: post, park, and unpack whatever came back.
 *
 * The `!delivered` arm is what `@throws` is for. A round trip has no answer when the
 * registration was already closed or the queue was shut down under it, and there is no value
 * to invent — so the method reports it as an `error`, which is exactly why CB001 requires the
 * tag of anything carrying a value.
 *
 * `var zero T` rather than a literal for the same reason `paramPre` declares one: there is no
 * single literal that fits a scalar, a struct crossing by value and a slice at once. And
 * `answer.value.(T)` is the two-value assertion `asyncAwait` uses on `fut.result` — the value
 * was put in by generated code one function away, so a failed assertion is not something a
 * caller can provoke, and the zero value is what the failing branch wants anyway.
 */
/**
 * The arguments a proxy posts. A model type is posted as its JSON encoding, taken right here
 * on the emitting goroutine: the caller collects the invocation later, from another thread,
 * and a record posted by value still shares its maps and slices with the implementation,
 * which may well go on writing to them. Encoding later would then race those writes, and a
 * concurrent map write is a fatal error no `recover` can catch.
 */
const postedArgs = (f: FunctionType): string =>
  f.params
    .map((p) =>
      isModelType(p.type)
        ? `${modelFunc("Marshal", p.type)}(${p.name})`
        : p.name,
    )
    .join(", ");

const answerPost = (f: FunctionType, ordinal: number): string[] => {
  const returns = f.returnType !== "void";
  const args = postedArgs(f);

  const missing = [
    ...(returns ? ["zero"] : []),
    ...(f.returnOptional ? ["false"] : []),
    `fmt.Errorf("callback %s was not delivered: the listener is closed, or the callback queue has been shut down", ${JSON.stringify(`${firstLetterUpperCase(f.name)}`)})`,
  ];

  const answered = [
    ...(returns ? ["value"] : []),
    ...(f.returnOptional ? ["answer.ok"] : []),
    "answer.err",
  ];

  return [
    `answer, delivered := postCallbackAnswer(recv.id, ${ordinal}, []any{${args}})`,
    `if !delivered {`,
    ...(returns ? [`\tvar zero ${typeToGo(f.returnType)}`] : []),
    `\treturn ${missing.join(", ")}`,
    `}`,
    ...(returns
      ? [`value, _ := answer.value.(${typeToGo(f.returnType)})`]
      : []),
    `return ${answered.join(", ")}`,
  ];
};

/**
 * The proxy satisfying `api.<Iface>` for a `@callback` interface, plus the accessor each of
 * its methods needs — and, for a method that answers back, the export the answer arrives
 * through.
 *
 * The implementation calls the interface as it would any other Go interface. A fire-and-forget
 * method's proxy posts the arguments and returns; a two-way one posts and parks. The proxy
 * holds nothing but the listener id, so `paramOut` constructs one inline at each call site
 * rather than caching one per id.
 *
 * `var _ api.<Iface> = …` is the same compile-time pin the scaffolded stubs carry: a
 * callback method the api declares and the proxy does not implement is then a Go compile
 * error naming the method, instead of a signature mismatch discovered at the call site.
 */
const intfaceToProxy =
  (ordinals: Map<string, number>) =>
  (i: InterfaceType): string => {
    const proxy = proxyType(i.name);

    const methods = i.functions
      .map((f) => {
        const ordinal = ordinals.get(`${i.name}.${f.name}`) as number;

        // The receiver is `recv` because `reservedNames` already claims that name for the
        // async closure's receiver — so the proxy introduces no identifier a declared
        // parameter is not already stopped from shadowing (API009). The four a two-way body
        // adds are claimed by `answerReserved`, on that shape alone.
        const body = twoWay(f)
          ? answerPost(f, ordinal).join("\n\t")
          : `postCallback(recv.id, ${ordinal}, []any{${postedArgs(f)}})`;

        return `func (recv *${proxy}) ${funcHeaderPkg(f, "api")}{
	${body}
}`;
      })
      .join("\n\n");

    return `
//=== ${i.name} (callback) ===

var _ api.${i.name} = (*${proxy})(nil)

type ${proxy} struct{ id int64 }

${methods}

${i.functions
  .flatMap((f) => [
    callbackArgs(i)(f),
    ...(twoWay(f) ? [callbackReturn(i)(f)] : []),
  ])
  .join("\n\n")}`;
  };

/**
 * The accessor that hands a posted invocation's arguments to the caller.
 *
 * Every argument crosses **exactly as a return value would** — under the mapping its own
 * type already has, allocated by the same converter, and owned by the caller who frees it
 * with the same freer (`docs/guide/memory-ownership.md` needs no new rule for upcalls,
 * only a new place they arrive). So a `string` is a `C.CString` the caller releases with
 * `FreeString`, a struct is a `C<Type>` released with `Free<Type>`, and a `GenModel` type
 * is its JSON encoding, released with `FreeBytes`.
 *
 * Each argument is bound to a `<name>_arg` local first, even a scalar. Two of the shapes
 * need it — a length has to measure the same value the pointer was taken from, and a model
 * type's length measures its *encoding* — and binding only those would make the emitted
 * code's shape depend on the type, for no gain.
 *
 * An accessor is emitted for a method with no parameters too: collecting the arguments is
 * also what releases the slot, so there is always exactly one call to make.
 */
const callbackArgs =
  (i: InterfaceType) =>
  (f: FunctionType): string => {
    const name = `${firstLetterUpperCase(i.name)}_${firstLetterUpperCase(f.name)}_Args`;

    const params = f.params.flatMap((p) => [
      `${p.name} *${typeToCgo(p.type)}`,
      ...(needsLength(p.type) ? [`${p.name}_length *C.size_t`] : []),
    ]);

    const body = f.params.flatMap((p, index) => {
      const local = `${p.name}_arg`;

      // A model type arrives already encoded (`postedArgs`), and is measured by that
      // encoding — the same bytes a model-typed return would carry.
      const bind = isModelType(p.type)
        ? `${local} := args[${index}].([]byte)`
        : `${local} := args[${index}].(${typeToGo(p.type)})`;

      return [
        bind,
        `*${p.name} = ${valueToCgoParam(isModelType(p.type) ? "Uint8Array" : p.type, local)}`,
        ...(needsLength(p.type)
          ? [`*${p.name}_length = C.size_t(len(${local}))`]
          : []),
      ];
    });

    // Through `funcDef`, like every other export, so the accessor's rendered shape cannot
    // drift from the descriptor `exportsOf` writes for it — `exports.test.ts` compares the
    // two verbatim, whitespace included.
    return cgoToGoBridge.funcDef(
      name,
      ["inv int64", ...params].join(", "),
      "",
      [
        f.params.length > 0
          ? "args := takeCallback(inv).args"
          : "takeCallback(inv)",
        ...body,
      ].join("\n\t\t"),
    );
  };

/**
 * The export a two-way callback's answer arrives through, and the mirror image of
 * `callbackArgs`: that one hands values *out* under the mapping a return value has, this one
 * takes them *in* under the mapping a parameter has.
 *
 * Which is what makes the ownership question answer itself. These are inbound arguments, so
 * they are the caller's memory, borrowed for the duration of the call — exactly a downcall
 * parameter, and `valueToGo` is exactly the converter one goes through.
 * `docs/guide/memory-ownership.md` needs no new rule for either direction.
 *
 * The error leg is unconditional, because `twoWay` *is* `@throws`. A `GenModel` answer is the
 * one shape with a prologue: decoding is two-valued, and a failure has somewhere to go that a
 * downcall parameter's does not — straight into the answer's own error, where it reaches the
 * implementation as the failure it is rather than as a panic.
 */
const callbackReturn =
  (i: InterfaceType) =>
  (f: FunctionType): string => {
    const name = `${firstLetterUpperCase(i.name)}_${firstLetterUpperCase(f.name)}_Return`;
    const returns = f.returnType !== "void";
    const model = returns && isModelType(f.returnType);

    const params = [
      ...(returns
        ? [
            `${ANSWER} ${typeToCgo(f.returnType)}`,
            ...(needsLength(f.returnType) ? [`${ANSWER}_length C.size_t`] : []),
          ]
        : []),
      ...(f.returnOptional ? ["ok C.short"] : []),
      "err *C.char",
    ];

    // A model answer decodes into a local of its own, and a decode failure *replaces* the
    // answer rather than being reported beside it: bytes that are not the declared type mean
    // there is no value, so `goError` is not consulted at all on that path.
    //
    // Only once there is a value to decode, though: a failed or absent answer arrives with no
    // bytes at all, and decoding those would replace the listener's own error, or its
    // "nothing", with "unexpected end of JSON input".
    const prologue = model
      ? [
          `if err != nil {`,
          `\treturnCallback(inv, callbackAnswer{err: goError(err)})`,
          `\treturn`,
          `}`,
          ...(f.returnOptional
            ? [
                `if ok != 1 {`,
                `\treturnCallback(inv, callbackAnswer{})`,
                `\treturn`,
                `}`,
              ]
            : []),
          `${ANSWER}_value, ${ANSWER}_err := ${modelFunc("Unmarshal", f.returnType)}(${valueToGo("Uint8Array", ANSWER)})`,
          `if ${ANSWER}_err != nil {`,
          `\treturnCallback(inv, callbackAnswer{err: ${ANSWER}_err})`,
          `\treturn`,
          `}`,
        ]
      : [];

    const fields = [
      ...(returns
        ? [
            `value: ${model ? `${ANSWER}_value` : valueToGo(f.returnType, ANSWER)}`,
          ]
        : []),
      ...(f.returnOptional ? ["ok: ok == 1"] : []),
      "err: goError(err)",
    ];

    // Through `funcDef` for the same reason the accessor is: `exports.test.ts` compares the
    // rendered signature against the descriptor `exportsOf` writes, whitespace included.
    return cgoToGoBridge.funcDef(
      name,
      ["inv int64", ...params].join(", "),
      "",
      [
        ...prologue,
        `returnCallback(inv, callbackAnswer{${fields.join(", ")}})`,
      ].join("\n\t\t"),
    );
  };

/**
 * Every callback method's global ordinal, keyed `<Iface>.<method>`.
 *
 * Assigned by declaration index across `@callback` interfaces in source order, and the same
 * number `exportsOf` computes — it is what `Callback_Next` reports and what the caller
 * switches on, so it is part of the ABI. Reordering, inserting or removing a callback method
 * changes the meaning of every ordinal in flight, exactly as reordering an enum member does.
 * Append only.
 */
export const callbackOrdinals = (api: ApiType): Map<string, number> => {
  const ordinals = new Map<string, number>();

  for (const i of api.interfaces.filter((i) => i.callback)) {
    for (const f of i.functions) {
      ordinals.set(`${i.name}.${f.name}`, ordinals.size);
    }
  }

  return ordinals;
};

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
  paramIn: (p: VarType, callback: string[]) =>
    callback.includes(p.type)
      ? `${p.name} int64`
      : needsLength(p.type)
        ? `${p.name} ${typeToCgo(p.type)}, ${p.name}_length C.size_t`
        : `${p.name} ${typeToCgo(p.type)}`,
  // A `GenModel` parameter was decoded by `paramPre` below, into a local named after it.
  // Nothing is converted here, and `valueMapperGo` declares no `toModel` on purpose: the
  // conversion is two-valued, so anything reaching it would be a caller that skipped the
  // prologue, and throwing beats emitting Go that does not compile.
  //
  // A `@callback` parameter is the listener id, and the value the implementation receives
  // is the generated proxy over it — constructed inline, because it holds nothing but the
  // id and every call through it goes to the shared queue.
  paramOut: (p: VarType, callback: string[]) =>
    callback.includes(p.type)
      ? `&${proxyType(p.type)}{id: ${p.name}}`
      : isModelType(p.type)
        ? modelLocal(p.name)
        : valueToGo(p.type, p.name),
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
        `  readyFuture(fut)`,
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

    // A panic in this goroutine would end the host process, and nothing up the stack could
    // catch it. So it is recovered, and the future still completes: `@throws` reports the
    // panic as the error, any other shape resolves to its zero value. `readyFuture` is
    // deferred first so that it runs last, once the slot holds whatever the recovery left.
    const recovered = f.throws
      ? `  defer func() { if rec := recover(); rec != nil { fut.err = fmt.Errorf("panic: %v", rec) } }()`
      : `  defer func() { recover() }()`;

    return [
      `fut, future := newFuture()`,
      `go func(${params.join(", ")}) {`,
      `  defer readyFuture(fut)`,
      recovered,
      ...(vars.length === 0
        ? [`  ${call}`]
        : [
            `  ${vars.join(", ")} := ${call}`,
            ...vars.map((v) => `  fut.${v} = ${v}`),
          ]),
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
  // Every export is guarded, because a panic that crosses into the caller ends the host
  // process. A recovered export returns the zero value of its result, which Go does on its
  // own for an unnamed one. `@throws` reports the panic through `cerr`; anything else has
  // nowhere to put it but stderr.
  funcDef: (
    name: string,
    params: string,
    returns: string,
    body: string,
  ) => `//export ${name}
	func ${name}(${params}) ${returns} {
		${params.includes("cerr **C.char") ? `defer recoverExportErr(${JSON.stringify(name)}, cerr)` : `defer recoverExport(${JSON.stringify(name)})`}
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
