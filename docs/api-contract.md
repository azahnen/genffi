# The `Ts2xApi` contract

Everything genffi turns into an FFI boundary. Drives the Go API interfaces, the CGo
shared-library wrapper, and the Go implementation stubs.

For the narrative introduction see [README § Defining an API](../README.md#defining-an-api-ts2xapi).
This document is the exact rule set.

---

## 1. Recognition

The namespace is spelled **`Ts2xApi`** — capital `T`, lowercase `s`, digit `2`,
lowercase `x`, capital `A`. Not `TS2xApi`, not `TSx2Api`. It is matched as a literal
string prefix against each declaration's fully-qualified name, so a misspelling is not
an error, it is silence: nothing is extracted and an empty FFI is generated.

- Declarations **MUST** be `export`ed from the namespace.
- `namespace Ts2xApi { … }` and `export namespace Ts2xApi { … }` **both** work. The
  fully-qualified name has its `"file".` prefix stripped before matching, so whether
  the file is a module or a script makes no difference. genffi's own examples use both.
- The namespace **MAY** be nested (`Ts2xApi.Inner.Thing`) — unlike `Ts2xModel`, the API
  pass applies no depth rule. Nesting has no meaning, so there is no reason to.
- `cfg.source` is **one** file. Types imported from elsewhere are not extracted.

Exactly three kinds of declaration are extracted, and the choice between them is
**semantic, not stylistic**:

| You write               | genffi extracts it as  | Becomes                                  |
| ----------------------- | ---------------------- | ---------------------------------------- |
| `export interface X`    | a behavioral interface | a Go interface + one C export per method |
| `export type X = { … }` | a data struct          | a Go struct + a C typedef + marshalers   |
| `export enum X`         | an enum                | a Go string type + a C enum              |

Rewriting `export type StoreCfg = {…}` as `export interface StoreCfg {…}` **MUST NOT**
be treated as a refactor: it reclassifies the type as an FFI interface, and its fields
— being non-functions — are then dropped **(API007)**.

Anything else in the namespace is ignored.

> `Enforced by:` `src/common/api.ts` (`inspect`, the three `startsWith("Ts2xApi.")`
> branches) · `src/common/__tests__/api.test.ts`,
> `src/common/__tests__/inheritance.fixtures.ts`

---

## 2. Method signatures

A method **MUST** be declared as a property with an arrow type:

```ts
execute: (command: Uint8Array) => Uint8Array;
```

Method shorthand (`execute(command: Uint8Array): Uint8Array`) is **not** supported.

The signature is read by matching a regular expression against the _printed_ type, and
that parser is the weakest part of the pipeline. A signature it cannot read does not
raise an error on its own — it is dropped or, worse, corrupted. The three modes:

| You write                                                            | What happens                                                                                                                               |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| a function-typed parameter — `(onDone: (v: string) => void) => void` | the parameter group stops at the first `)`, so the _parameter's_ return type is read as the method's. Corrupted. **(API002)**              |
| a union return — `() => string \| undefined`                         | the return group stops at the first space, so the union is truncated to `string` and the optionality is lost. Silently wrong. **(API002)** |
| a generic with two arguments — `(box: Map<string, string>) => void`  | the parameter list is split on `,`, so the type is torn in half and one fragment has no type at all. Corrupted. **(API002/API003)**        |
| a non-function property — `label: string`                            | no `=>`, no match, dropped entirely. **(API007)**                                                                                          |

So: parameters **MUST NOT** be function-typed, return types **MUST NOT** be unions, and
no type **MAY** be generic. Run with [`strict`](validation.md) and these are reported
instead of silently applied.

> `Enforced by:` `src/common/api.ts` (`parseFunction`) ·
> `src/common/__tests__/signatures.fixtures.ts` — which pins all four modes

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

`void` is a **return type only**; as a parameter it is an error **(API008)**.

The choice between the three numeric types is a **width contract, not a style choice**:
a file size or timestamp declared `number` silently becomes a `double`.

### `int` is a marker alias you declare **(API012)**

TypeScript has one numeric type, so there is no built-in spelling for a 32-bit integer.
genffi recognizes one by name, and it **MUST** be declared inside `Ts2xApi` exactly like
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
`Ts2xApi` **(API004)**.

Nothing but the capitalization is checked before the emitters run, which is why an
unknown capitalized name used to reach the generated C verbatim. A lowercase unknown
throws `Unknown type`, and a tuple throws `Tuples not supported`, both from inside the
emitters with no location.

### Enum member order is part of the ABI

Go receives string constants; C receives **ordinals assigned by declaration index**.
Reordering, inserting or removing a member therefore changes the meaning of every value
already in flight across the boundary, with no compile error on either side. Append
only.

```go
func CEncoding(fromGo api.Encoding) C.Encoding {
  if fromGo == "RAW"  { return 0 }
  if fromGo == "GZIP" { return 1 }
  panic(fmt.Sprintf("Unknown value for Encoding: %s", fromGo))
}
```

> `Enforced by:` `src/go/cgo.ts` (`enumMapper`, `enumToC`) ·
> [`examples/gen-fold/…/clib.go`](../examples/gen-fold/example/internal/clib/main/clib.go)

---

## 4. Lifecycle tags

Every interface **MUST** carry exactly one of `@singleton`, `@handle` or `@fold`
**(API005, API006)**. There is no default: an untagged interface still gets its methods
exported, and they call through a package-level variable that `InitLibrary` never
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

**You MUST write `clib.NewInit()` yourself.** It lives in the `cgo` package, takes no
arguments, and returns a value satisfying the generated `cInit` interface — one getter
per singleton, named after the interface. This is the one file genffi requires you to
provide, and nothing generates a stub for it.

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

> `Enforced by:` `src/common/api.ts` (tag reading), `src/common/lang.ts`
> (`bridgeToLang`), `src/go/cgo.ts` · `src/common/__tests__/doc-tags.fixtures.ts`,
> `src/go/__tests__/bridge.test.ts`

---

## 5. Fold rules

Four rules, all of which produce non-compiling or silently wrong Go when broken. All
four are exercised by [`examples/fold-model.ts`](../examples/fold-model.ts).

### R1 — a fold MUST be declared after the interface that produces it **(FOLD003)**

The chain is recorded when the producing method is visited and read back when the
folded interface's own methods are emitted, and interfaces are walked in declaration
order. Declare the fold first and it emits a body referencing an unassigned `folded`,
with the chain's parameters missing from the signature.

### R2 — parameter names MUST be unique along a chain **(FOLD004)**

A folded method's signature is the chain's parameters followed by its own. Repeat a
name anywhere down the chain and the generated Go declares the same parameter twice.
`fold-model.ts` uses `basePath` at level one and `path` at level two for exactly this
reason.

### R3 — a fold MUST have exactly one producer **(FOLD001)**

Only one navigation chain is recorded per folded type. When two methods return the same
fold, the **first in declaration order** wins and the other path does not exist at the C
boundary at all — not a compile error, just a missing capability.

### R4 — `extends` flattens, and interacts with R3

`extends` between `Ts2xApi` interfaces does not produce Go interface embedding. The
subinterface re-emits every inherited member under its own name, so `BlobWriter_Path`
and `BlobReader_Path` become two separate C exports for one implementation. Own members
come first, inherited after.

The consequence worth internalizing: **inheriting from a fold _producer_ violates R3**,
because the inherited copy of the producer method is a second producer. This is the one
rule most likely to bite, and it is why `fold-model.ts` has `WritableBlob extends
ReadOnlyBlob` (a leaf, safe) but _not_ `BlobWriter extends BlobReader` (a producer).

> `Enforced by:` `src/common/lang.ts` (`bridgeToLang`, `special.folded`) ·
> `src/go/__tests__/bridge.test.ts`, `src/go/__tests__/fold-order.fixtures.ts`,
> `src/common/__tests__/bad-fold.fixtures.ts`

---

## 6. Method tags

| Tag         | Go signature | C ABI                   |
| ----------- | ------------ | ----------------------- |
| _(none)_    | `T`          | returns `T`             |
| `@throws`   | `(T, error)` | appends `cerr **C.char` |
| `@optional` | `(T, bool)`  | appends `cok *C.short`  |

Out-parameters appear in a **fixed order**: `clen`, then `cok`, then `cerr`, after every
declared parameter. The Go return order is `result, ok, err`.

Two things the caller has to know:

- **`*cok` is only ever written on success.** genffi emits `if ok { *cok = 1 }` and
  never writes `0`, so the caller **MUST** zero it before the call.
- **`*cerr` is a `C.CString`** the caller owns and **MUST** release with `FreeString`.
  See [memory-ownership](memory-ownership.md).

> `Enforced by:` `src/go/cgo.ts` (`paramRet`, `funcToGo`) ·
> `src/go/__tests__/bridge.test.ts`

---

## 7. Reserved names

The generated wrapper introduces identifiers into the scope of every exported function.
A parameter **MUST NOT** use one of them **(API009)**:

`handle`, `folded`, `result`, `ok`, `err`, `cerr`, `cok`, `clen`, `init`, `api`,
`clib`, `C`

Two further name rules:

- The C symbol namespace is **flat**. Each method exports `<Interface>_<Method>` with
  the method name capitalized, so `read` and `Read` on the same interface collide, and
  so do two interfaces of the same name **(API010)**.
- A parameter that is length-carrying claims `<name>_length` as well, so two parameters
  named `x` and `x_length` collide.

> `Enforced by:` `src/common/validate.ts` (`reservedNames`, `API010`) ·
> `src/common/__tests__/validate.test.ts`
