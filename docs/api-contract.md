# The `GenApi` contract

Everything genffi turns into an FFI boundary. Drives the Go API interfaces, the CGo
shared-library wrapper, and the Go implementation stubs.

For the narrative introduction see [README § Defining an API](../README.md#defining-an-api-genapi).
This document is the exact rule set.

---

## 1. Recognition

The namespace is spelled **`GenApi`** — capital `G`, lowercase `en`, capital `A`. Not
`GenAPI`, not `GenFfiApi`. It is matched as a literal string prefix against each
declaration's fully-qualified name, so a misspelling is not an error, it is silence:
nothing is extracted and an empty FFI is generated.

- Declarations **MUST** be `export`ed from the namespace.
- `namespace GenApi { … }` and `export namespace GenApi { … }` **both** work. The
  fully-qualified name has its `"file".` prefix stripped before matching, so whether
  the file is a module or a script makes no difference. genffi's own examples use both.
- The namespace **MAY** be nested (`GenApi.Inner.Thing`) — unlike `GenModel`, the API
  pass applies no depth rule. Nesting has no meaning, so there is no reason to.
- `cfg.source` is **one** file. Types imported from elsewhere are not extracted.

Exactly three kinds of declaration are extracted, and the choice between them is
**semantic, not stylistic**:

| You write               | genffi extracts it as  | Becomes                                  |
| ----------------------- | ---------------------- | ---------------------------------------- |
| `export interface X`    | a behavioral interface | a Go interface + one C export per method |
| `export type X = { … }` | a data struct          | a Go struct + a C typedef + marshalers   |
| `export enum X`         | an enum                | a Go string or int type + a C enum       |

Rewriting `export type StoreCfg = {…}` as `export interface StoreCfg {…}` **MUST NOT**
be treated as a refactor: it reclassifies the type as an FFI interface, and its fields
— being non-functions — are then dropped **(API007)**.

Anything else in the namespace is ignored.

> `Enforced by:` `src/common/api.ts` (`inspect`, the three `startsWith("GenApi.")`
> branches) · `src/common/__tests__/api.test.ts`,
> `src/common/__tests__/inheritance.fixtures.ts`

---

## 2. Method signatures

A method **MUST** be declared as a property with an arrow type:

```ts
execute: (command: Uint8Array) => Uint8Array;
```

Method shorthand (`execute(command: Uint8Array): Uint8Array`) is **not** part of the
contract; write the arrow form.

The signature is read through the TypeScript **checker** — `getSignaturesOfType`, then each
parameter and the return type printed individually — so what the extractor records is what
you wrote, whatever you wrote. Whether it can _cross a C boundary_ is a separate question,
and the answer is a diagnostic rather than silence:

| You write                                                            | What happens                                                                     |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| a function-typed parameter — `(onDone: (v: string) => void) => void` | read whole as `(v: string) => void`; not representable **(API002)**              |
| a union return — `() => string \| undefined`                         | read whole; not representable — use `@optional` for "may be absent" **(API002)** |
| a generic — `(box: Map<string, string>) => void`                     | read whole; generics are not supported **(API003)**                              |
| an inline object type — `(cfg: { a: string }) => void`               | read whole; declare an `export type` for it **(API002)**                         |
| a non-function property — `label: string`                            | not callable, so it is not a method: recorded as dropped **(API007)**            |

So: parameters **MUST NOT** be function-typed, return types **MUST NOT** be unions, and
no type **MAY** be generic. Run with [`strict`](validation.md) and generation stops on
these instead of emitting code from them.

This is the one place where reading the input got _stricter_ rather than the rules
changing. A regex over the printed type used to do this job, and two of the five rows
above were **corrupted** rather than refused: the parameter group stopped at the first
`)`, so a function-typed parameter had its own return type read as the method's, and the
return group stopped at the first space, so `string | undefined` became `string` and the
optionality vanished. What reached the emitters was a plausible wrong type, and the failure
surfaced — if at all — as `Unknown type: (value` with no file, line or method name.

The one generic that _is_ read is `Promise<T>`, in a return position, which is how
[async](#7-async-methods) is spelled. A promise the extractor cannot take apart — bare,
nested, or with a union inside — is reported as **ASY002** rather than as a generic, since
"generics are not supported" would send you looking for the wrong fix.

> `Enforced by:` `src/common/api.ts` (`parseFunction`), `src/common/validate.ts`
> (`checkType`) · `src/common/__tests__/signatures.fixtures.ts` — which pins every row,
> including that each one is _reported_

---

## 3. Types

### Basic types

| TypeScript   | Go          | C ABI              |
| ------------ | ----------- | ------------------ |
| `boolean`    | `bool`      | `C.short`          |
| `number`     | `float64`   | `C.double`         |
| `int`        | `int32`     | `C.int`            |
| `bigint`     | `int64`     | `C.longlong`       |
| `string`     | `string`    | `*C.char`          |
| `Uint8Array` | `[]byte`    | `*C.char` + length |
| `void`       | _(nothing)_ | _(nothing)_        |
| `T[]`        | `[]T`       | `*T` + length      |

Plus [`GenModel` types](#model-types), which cross as JSON.

`void` is a **return type only**; as a parameter it is an error **(API008)**.
`Promise<void>` is a valid async return, and produces an `_Await` with no return value.

The choice between the three numeric types is a **width contract, not a style choice**:
a file size or timestamp declared `number` silently becomes a `double`.

### `int` is a marker alias you declare **(API012)**

TypeScript has one numeric type, so there is no built-in spelling for a 32-bit integer.
genffi recognizes one by name, and it **MUST** be declared inside `GenApi` exactly like
this:

```ts
export type int = number & { readonly __int: unique symbol };
```

The brand is not decoration. `tc.typeToString` resolves a plain `type int = number`
straight back to `number`, so an unbranded alias never reaches the extractor and every
use of it silently becomes a `float64`. An intersection carries an alias symbol and
therefore prints under its own name — which is why `int` works in _every_ position, the
parameter included, with no JSDoc tag anywhere:

```ts
export type Reading = { count: int };

export interface Counters {
  bump: (by: int) => int;
  window: (samples: int[]) => int[];
}
```

Declaring it unbranded is reported **(API012)** rather than left to degrade quietly. You
need the alias only in files that use it, and only once per file.

> `Enforced by:` `src/common/api.ts` (`markerTypes`), `src/common/validate.ts` ·
> `src/go/__tests__/int.test.ts`, `src/__tests__/go-build.test.ts`

### Length-carrying types

`Uint8Array` and every array carry an explicit length rather than relying on `strlen`,
so a payload containing null bytes survives:

- as a parameter — an extra `<name>_length C.size_t` immediately after it
- as a return — a `clen *C.size_t` out-parameter
- as a struct field — a `<name>_length` companion field

One length covers the whole array, which works because every element is either
fixed-width or NUL-terminated. `Uint8Array` elements are neither, so `Uint8Array[]` is
an error **(API011)**; every other element type, basic or custom, is marshaled element
by element.

> `Enforced by:` `src/common/lang.ts` (`needsLength`) ·
> `src/go/__tests__/bridge.test.ts`

### Custom types

A capitalized name that is not a basic type is taken to be a custom type, and **MUST**
resolve to an `export type`, `export enum` or `export interface` declared inside
`GenApi` **(API004)**.

Nothing but the capitalization is checked before the emitters run, which is why an
unknown capitalized name used to reach the generated C verbatim. A lowercase unknown
throws `Unknown type`, and a tuple throws `Tuples not supported`, both from inside the
emitters with no location.

### Model types

A `GenApi` method **MAY** name a [`GenModel`](model-contract.md) type as a parameter or a
return type. Write it fully qualified — the same path the declaration has:

```ts
namespace GenApi {
  /** @singleton */
  export interface CommandHandler {
    /** @throws */
    execute: (command: GenModel.Command.Base) => GenModel.Command.Base;
  }
}
```

It crosses **as JSON**, which is the whole of what makes it different from a custom type:

| Target | What it becomes                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------- |
| C      | `char*` plus a `size_t` — the `Uint8Array` shape, and nothing declared in the header                    |
| Go     | `model.<Type>`, decoded and encoded by the generated `Unmarshal<T>` / `Marshal<T>` (see model-contract) |
| Java   | the generated record, marshaled with Jackson — see [java-binding](java-binding.md#model-types)          |

So the api interface and the implementation stubs are typed, the wrapper does the
marshaling, and the boundary carries bytes. Adding a case to a command union is a change
to `GenModel` and to nothing at the C ABI.

The qualification is not style. `tc.typeToString` prints a namespaced alias under its short
name, so `GenModel.Command.Base` and a `GenApi` struct called `Base` are the same string —
and one crosses as JSON while the other crosses by value. genffi reads the fully-qualified
name instead, which is why the source has to carry one.

#### Decoding can fail, and `@throws` is where it is reported

The bytes a caller hands over may not be the declared type. With [`@throws`](#6-method-tags)
the decode error is written to `cerr` **before the method is called**, and the export
returns without calling it. Without `@throws` the wrapper **panics** — the same policy an
unknown handle or a twice-awaited future already gets, because calling the method with a
zero value would be worse than stopping.

For an [async](#7-async-methods) method the decode still happens in `_Start`, where the
arguments are marshaled — but `cerr` belongs to `_Await`, so a failure comes back as an
already-completed future carrying the error. The caller awaits it exactly as it would any
other.

#### What is not allowed

| Code     | Rejected                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------- |
| `API013` | a reference that is not `GenModel.<Ns>.<Type>` — too deep or too shallow, so the model emitted nothing  |
| `API013` | a type the model does not declare (only symbols in `cfg.source` are collected)                          |
| `API013` | an `@interface` base with no `@discriminator` — a Go interface with no way to find the concrete type    |
| `API014` | an **array** of a model type — one JSON payload crosses per value; wrap the array in a model type       |
| `API015` | a model type as a **field** of a `GenApi` `export type`, whose fields all cross by value in a C struct  |
| `CFG013` | `go.api` without `go.model`, or `java.api` without `java.pkg` — there is then no package to import from |

`CFG013` is the one place the two extraction passes depend on each other: naming a model
type from `GenApi` is what makes the model target a requirement rather than a choice.

> `Enforced by:` `src/common/api.ts` (`typeNameOf`, `modelTypeOf`, `modelsOf`),
> `src/common/validate.ts`, `src/go/lang.ts` (`modelToGo`), `src/go/cgo.ts` (`paramPre`,
> `returnBytes`), `src/java/lang.ts` · `src/go/__tests__/model-type.test.ts`,
> `src/common/__tests__/bad-model-type.fixtures.ts`,
> `src/__tests__/go-build.test.ts` — which compiles the wrapper and **runs** a union
> through the exported function

### Enum member order is part of the ABI

C receives **ordinals assigned by declaration index**. Reordering, inserting or removing a
member therefore changes the meaning of every value already in flight across the boundary,
with no compile error on either side. Append only.

The **declaration index is the ordinal even when TypeScript says otherwise**: in
`enum E { FS, GIT = 7 }`, `GIT` crosses as `1`. genffi reads which members carry a value,
not what the value is.

What Go receives depends on how the members are written, and it is all-or-nothing:

| You write                  | Go gets                           |
| -------------------------- | --------------------------------- |
| every member `RAW = "RAW"` | `type Encoding string`, the names |
| any member without a value | `type Encoding int`, the ordinals |

```go
func CEncoding(fromGo api.Encoding) C.Encoding {
  if fromGo == "RAW"  { return 0 }        // numeric: if fromGo == api.EncodingRAW
  if fromGo == "GZIP" { return 1 }
  panic(fmt.Sprintf("Unknown value for Encoding: %s", fromGo))
}
```

A **heterogeneous** enum — some members with string values, some without — is taken as
numeric, since one Go type has to cover all of them. The names still round-trip; the
declared strings do not appear in the generated Go at all.

> `Enforced by:` `src/common/api.ts` (`isStringEnum`), `src/go/api.ts` (`enumToGo`),
> `src/go/cgo.ts` (`enumMapper`, `enumToC`) · `src/go/__tests__/enum-int.fixtures.ts`
> (compiled by `go-build.test.ts`) ·
> [`examples/gen-fold/…/clib.go`](../examples/gen-fold/example/internal/clib/main/clib.go)

---

## 4. Lifecycle tags

Every interface **MUST** carry exactly one of `@singleton`, `@handle`, `@fold` or
`@listener` **(API005, API006)**. There is no default: an untagged interface still gets its
methods exported, and they call through a package-level variable that `InitLibrary` never
declares, so the generated package does not compile.

### `@singleton`

One global instance per interface, created once at load time.

```go
var stores api.Stores

type cInit interface { Stores() api.Stores }

//export InitLibrary
func InitLibrary() {
    var init cInit = clib.NewInit()
    stores = init.Stores()
}
```

**`clib.NewInit()` is yours.** It lives in the `cgo` package, takes no arguments, and
returns a value satisfying the generated `cInit` interface — one getter per singleton,
named after the interface. It is the one file genffi cannot finish, because the getters are
the only place your own constructors are named.

Set [`go.cgo.init`](configuration.md#cgoinit--the-scaffolded-factory) and genffi
**scaffolds** it: `<cgo.pkg>/init.go`, wired to `go.impl`'s `New<Interface>()`, written
once and left alone on every run after that. That makes it a starting point rather than a
blank file — it is still yours the moment it exists. Without the flag, write it by hand;
nothing else generates it.

### `@handle`

A stateful object that cannot be marshaled by value. It crosses the boundary as an
`int64` index into a generated table:

```go
var store_handles []api.Store
```

- a method on a **`@singleton`** returning the handle type is its **factory**: it
  appends to the table and returns the index
- every method **on** the handle interface takes `handle int64` as its first parameter
- slots are **never reused** and the table never shrinks — an index is valid for the
  life of the process, and the table grows monotonically
- a handle nothing ever returns is unusable **(HDL001)**

### The closer

A method is treated as a destructor when it has **exactly one parameter whose type is a
`@handle` interface and returns `void`**. It is recognized structurally, not by name —
`close`, `release` and `dispose` are all equally a closer, and so is anything else that
happens to match that shape.

```ts
close: (store: Store) => void;
```

```go
//export Stores_Close
func Stores_Close(handle int64) {
    stores.Close(store_handles[handle])
    store_handles[handle] = nil
}
```

Note the parameter becomes the index, not the object. A `@handle` interface **SHOULD**
have a closer somewhere, or its table entries are never released.

### `@fold`

A cheap accessor object that gets **no handle of its own**. Its methods are exported
directly, and each one replays the entire navigation chain from the root handle:

```go
//export ReadOnlyBlob_Exists
func ReadOnlyBlob_Exists(handle int64, basePath *C.char, path *C.char) C.short {
    folded := store_handles[handle].BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
    return CBool(folded.Exists())
}
```

The trade-off against `@handle`: a handle pays one round trip to acquire and then N
cheap calls; a fold pays nothing to acquire and re-navigates from the root on every
call. Use `@fold` for accessors that are cheap to re-derive, `@handle` for anything
that owns state or is expensive to reach.

The method that _produces_ a fold is **not itself exported** — it has no
C-representable return value and contributes only a link in the chain.

### `@listener`

The one tag pointing the other way: an interface the **caller** implements and the library
calls. It gets no singleton variable, no handle table and no downcall export — it crosses as
an `int64` registration id, inwards only, and the wrapper generates a proxy satisfying the
Go interface by posting to a queue.

```ts
/** @listener */
export interface Progress {
  onStep: (done: bigint, total: bigint) => void;
}

/** @singleton */
export interface Sync {
  run: (target: string, progress: Progress) => void;
}
```

A method returning `void` is fire-and-forget: the library posts and carries on. One carrying
`@throws` **answers back** — the library waits for it — so a method that returns a value or is
`@optional` **MUST** also be `@throws` **(CB001)**, and **MUST NOT** answer with a `@handle` or
a `@fold` **(CB006)**, because the answer travels inwards. No method may be async **(CB002)**:
the future registry is for downcalls, and a callback that has to answer does so by blocking. A
listener **MUST** appear only as an inbound parameter **(CB003)**, and **MUST** be taken by at
least one method **(CB004)**.

Note the tag is `@listener` and not `@callback`: TypeScript parses the latter as a
`JSDocCallbackTag` and drops it, so an interface wearing it reads back as untagged
(**API005**).

Full rules, the C ABI and the delivery model: [callbacks](callbacks.md).

> `Enforced by:` `src/common/api.ts` (tag reading), `src/common/lang.ts`
> (`bridgeToLang`), `src/go/cgo.ts` · `src/common/__tests__/doc-tags.fixtures.ts`,
> `src/go/__tests__/bridge.test.ts`

---

## 5. Fold rules

Three rules, all of which produce non-compiling or silently wrong Go when broken. All
three are exercised by [`examples/fold-model.ts`](../examples/fold-model.ts).

### R1 — retired: declaration order does not matter

A fold used to have to be declared **after** the interface producing it, reported as
`FOLD003`. The chain is recorded when the producing method is visited and read back when
the folded interface's own methods are emitted, so a walk in declaration order read a
chain that had not been recorded yet and emitted a body referencing an unassigned
`folded`. genffi now orders the walk itself (`foldOrder`), producers first, whatever
order the source is written in — so the rule is gone and `FOLD003` is retired. The
number is kept here so that R2, R3 and R4 continue to mean what they always did.

### R2 — parameter names MUST be unique along a chain **(FOLD004)**

A folded method's signature is the chain's parameters followed by its own. Repeat a
name anywhere down the chain and the generated Go declares the same parameter twice.
`fold-model.ts` uses `basePath` at level one and `path` at level two for exactly this
reason.

One name is taken without appearing in the chain: with `java.api` configured, the
generated fold class holds the root handle in a field named after its **type**, so a
`@handle Store` reserves `store` for every chain below it. Also reported as `FOLD004`, and
only when the Java binding is configured — the Go signature calls that parameter `handle`,
which [§8](#8-reserved-names) reserves anyway.

### R3 — a fold MUST have exactly one producer **(FOLD001)**

Only one navigation chain is recorded per folded type. When two methods return the same
fold, the **first in declaration order** wins and the other path does not exist at the C
boundary at all — not a compile error, just a missing capability.

### R4 — `extends` flattens, and interacts with R3

`extends` between `GenApi` interfaces does not produce Go interface embedding. The
subinterface re-emits every inherited member under its own name, so `BlobWriter_Path`
and `BlobReader_Path` become two separate C exports for one implementation. Own members
come first, inherited after.

The consequence worth internalizing: **inheriting from a fold _producer_ violates R3**,
because the inherited copy of the producer method is a second producer. This is the one
rule most likely to bite, and it is why `fold-model.ts` has `WritableBlob extends
ReadOnlyBlob` (a leaf, safe) but _not_ `BlobWriter extends BlobReader` (a producer).

> `Enforced by:` `src/common/lang.ts` (`bridgeToLang`, `special.folded`, `foldOrder`) ·
> `src/go/__tests__/bridge.test.ts`, `src/go/__tests__/fold-order.fixtures.ts`,
> `src/common/__tests__/bad-fold.fixtures.ts`

---

## 6. Method tags

| Tag         | Go signature | C ABI                   |
| ----------- | ------------ | ----------------------- |
| _(none)_    | `T`          | returns `T`             |
| `@throws`   | `(T, error)` | appends `cerr **C.char` |
| `@optional` | `(T, bool)`  | appends `cok *C.short`  |
| `@scoped`   | unchanged    | unchanged               |

`@scoped` is the odd one: it changes neither signature, because it is an assertion about
**lifetime** rather than representation. On a method taking a [`@listener`](#listener) it
says the listener is not retained past the call, which lets the Java binding emit an
overload taking the interface itself and manage the registration around it. With nothing to
assert it about it is reported **(CB005)**. See [callbacks](callbacks.md#scoped--when-you-do-not-need-the-token).

Out-parameters appear in a **fixed order**: `clen`, then `cok`, then `cerr`, after every
declared parameter. The Go return order is `result, ok, err`.

Two things the caller has to know:

- **`*cok` is written on both branches.** genffi emits
  `if ok { *cok = 1 } else { *cok = 0 }`, so the caller does not have to initialize it —
  read it after the call and `1` means present, `0` absent.
- **`*cerr` is a `C.CString`** the caller owns and **MUST** release with `FreeString`.
  See [memory-ownership](memory-ownership.md).

> `Enforced by:` `src/go/cgo.ts` (`paramRet`, `funcToGo`) ·
> `src/go/__tests__/bridge.test.ts`

---

## 7. Async methods

A method returning `Promise<T>` is asynchronous. Nothing else marks it — there is no tag,
because the source type is the source of truth and a definitions file should typecheck
against an implementation that really is async.

```ts
/** @fold */
export interface BlobReader {
  path: () => string; // synchronous
  list: () => Promise<string[]>;
  /** @throws */
  get: (name: string) => Promise<Uint8Array>;
}
```

The extractor unwraps the promise, so the rest of the pipeline sees `returnType: T` plus
`async: true`. `@throws` and `@optional` are **orthogonal** and compose with it: an async
method still reports its error through `cerr` and its presence through `cok`, only later.

### The Go implementation does not change

Go has no async/await — its answer is a goroutine — so all of the asynchrony lives in the
generated wrapper. The `api` interface and the implementation stubs are exactly what they
would be for a synchronous method:

```go
SyncBlobsToFs(target string) (string, error)   // async or not, this is the signature
```

You write ordinary blocking Go. Making an existing method async is a change to the
definitions file and to nothing you have written.

### One method, two C exports

The C ABI is synchronous, so the call is split. `_Start` takes the declared parameters and
returns an `int64` id without waiting; `_Await` takes that id and produces the value. Every
out-parameter belongs to `_Await` — none of `clen`, `cok` or `cerr` has an answer yet when
`_Start` returns.

```go
//export BlobReader_Get_Start
func BlobReader_Get_Start(handle int64, basePath *C.char, name *C.char) int64 {
    folded := getStoreHandle(handle).BlobReader(C.GoString(basePath))
    fut, future := newFuture()
    go func(recv api.BlobReader, name string) {
        result, err := recv.Get(name)
        fut.result = result
        fut.err = err
        readyFuture(fut)
    }(folded, C.GoString(name))
    return future
}

//export BlobReader_Get_Await
func BlobReader_Get_Await(future int64, clen *C.size_t, cerr **C.char) *C.char {
    fut := takeFuture(future)
    result, _ := fut.result.([]byte)
    if fut.err != nil { *cerr = C.CString(err.Error()) }
    *clen = C.size_t(len(result))
    return (*C.char)(C.CBytes(result))
}
```

Two things in that shape are load-bearing:

- **Every argument is marshaled before the goroutine starts.** The conversions are
  _arguments_ to the `go` statement, which Go evaluates in the calling goroutine. So the
  library still copies what it needs during the call and retains nothing — the existing
  [memory contract](memory-ownership.md) applies to an async call unchanged, and a caller
  still only has to keep its arguments alive for the duration of `_Start`.
- **The receiver is resolved synchronously**, and only the method call moves off the
  calling thread. That is sound because resolving a receiver is cheap by construction: a
  `@handle` is a lock and a slice index, and a `@fold` is by definition an accessor cheap
  enough to re-derive on every call.

An async method returning a `@handle` registers it in `_Await`, on the awaiting side, so an
operation nobody ever awaits never claims a slot.

### The future registry

Emitted once when any method is async, alongside four generic exports:

| Export                  | Meaning                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| `Ffi_WaitAny(ms) int64` | Block until **some** operation completes and return its id; `0` on timeout |
| `Future_Poll(id) short` | `1` when the result is ready, `0` while it is still running                |
| `Future_Free(id)`       | Detach and discard the result. Safe at any time, including twice           |
| `Future_Count() int64`  | Operations started and neither awaited nor freed                           |

So there are three ways to wait, and a caller picks one per operation: block in the `_Await`,
ask without waiting (`Future_Poll`), or block once for whichever operation finishes first
(`Ffi_WaitAny`) and then collect a result already known to be there. The last is the one that
scales — it is what lets a single thread serve every operation in flight, because an `_Await`
on an id it has just reported does not wait at all. The Java binding runs exactly that loop;
`docs/java-binding.md` has the shape.

Two properties `Ffi_WaitAny` guarantees, and a caller depends on:

- **Each id is reported once.** The result stays in the registry until an `_Await` collects
  it, so a second report would hand one operation to two collectors.
- **Readiness is scanned, not queued.** A caller that never calls it still completes
  operations, and a queue of completed ids nobody drains would grow without bound.

There is no `Ffi_WaitAny` shutdown to match `Callback_Shutdown`: a drain loop leaves by not
calling it again, and nothing on the Go side is waiting for it.

An id is good for **exactly one** await. An unknown or twice-awaited id **panics**, which
is the same policy a closed handle gets: the consumer-side wrapper is what guarantees one
await per id, and a panic crossing the boundary is far easier to place than a thread parked
forever on a channel nothing will close.

`Future_Free` does **not** cancel. The goroutine runs to completion and its result is
dropped; any side effect it has still happens. There is no cancellation in this version.

### Handle tables are locked

Async makes concurrent access to a handle table the normal case, so every table access goes
through a generated accessor holding one `sync.RWMutex`. This applies whether or not you use
async — the unsynchronized version was already a data race for a consumer calling from two
threads, because an append that outgrows the backing array rewrites the slice header.

### What is not allowed

| Code     | Rejected                                                                        |
| -------- | ------------------------------------------------------------------------------- |
| `ASY001` | `Promise` as a **parameter** type                                               |
| `ASY002` | a `Promise` genffi cannot read — bare, nested, or with a union inside it        |
| `ASY003` | an async method returning a `@fold` type — a fold producer has no export at all |
| `ASY004` | an async [closer](#the-closer) — the slot must be released by the call          |
| `ASY005` | `Promise` as a field of an `export type` — data has no behavior to defer        |

> `Enforced by:` `src/common/api.ts` (`unwrapPromise`), `src/common/validate.ts`,
> `src/common/exports.ts` (`exportsOf`), `src/common/lang.ts` (`bridgeToLang`),
> `src/go/cgo.ts` (`futuresUtil`, `asyncStart`, `asyncAwait`), `src/java/ffi.ts`
> (`futuresRuntime`) · `src/common/__tests__/async.fixtures.ts`,
> `src/go/__tests__/bridge.test.ts`, `src/__tests__/go-build.test.ts` — which drives
> `Ffi_WaitAny` under `-race` — and `src/__tests__/ffm-build.test.ts`, which runs two
> overlapping calls and fails if they serialize, then sixteen and fails if they cost sixteen
> threads

---

## 8. Reserved names

The generated wrapper introduces identifiers into the scope of every exported function.
A parameter **MUST NOT** use one of them **(API009)**:

`handle`, `folded`, `result`, `ok`, `err`, `cerr`, `cok`, `clen`, `init`, `api`,
`clib`, `model`, `C`, `future`, `fut`, `recv`, `result_json`

`result_json` holds the encoding of a [model-typed](#model-types) return, which has to
exist before `clen` can measure it. `future`, `fut` and `recv` belong to async. `future` is the `_Await` parameter; `fut` and `recv` are
_closure_ parameters of the goroutine `_Start` spawns, so a declared parameter of the same
name would be **shadowed** rather than duplicated — the goroutine would quietly read the
wrong value instead of failing to compile.

Two further name rules:

- The C symbol namespace is **flat**. Each method exports `<Interface>_<Method>` with
  the method name capitalized, so `read` and `Read` on the same interface collide, and
  so do two interfaces of the same name **(API010)**. An async method claims **two**
  symbols, `_Start` and `_Await`, and both are checked.
- A parameter that is length-carrying claims `<name>_length` as well, so two parameters
  named `x` and `x_length` collide. A [model-typed](#model-types) parameter claims
  `<name>_value` and `<name>_err` the same way, for the local its decode binds and the
  error beside it.

Two further names are reserved **only inside a [`@listener`](#listener)**, because they are
locals of its generated arguments accessor and are in scope nowhere else — reserving them
everywhere would report a collision that cannot happen:

`inv`, `args`

A callback argument also claims `<name>_arg`, the local it is bound to, the same way a
length-carrying parameter claims `<name>_length`. The proxy's receiver is `recv`, which the
list above already reserves.

> `Enforced by:` `src/common/validate.ts` (`reservedNames`, `API010`) ·
> `src/common/__tests__/validate.test.ts`
