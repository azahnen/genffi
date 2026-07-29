# The Java binding

The consumer-side half of the FFI, generated from `GenApi` and bound with
`java.lang.foreign` — the Foreign Function & Memory API, formerly Project Panama.

This is the counterpart to [memory-ownership](memory-ownership.md). That document tells
you what a hand-written binding has to do; this one describes the binding genffi writes,
which already does it.

> Not to be confused with the **model** half of the Java target, which is driven by
> `GenModel` and emits records for data. The two are independent, land in different
> packages, and have different Java floors. See [configuration](configuration.md).

---

## What you get

Configure it with [`java.api`](configuration.md#java):

```ts
java: {
  pkg: "com.example.model",       // GenModel records, as before
  api: {},                        // GenApi binding, in com.example.model.api
},
```

For the [fold example](../examples/fold-model.ts) that produces:

```java
try (Store store = Stores.open(cfg)) {           // @singleton factory → @handle
    BlobReader reader = store.blobReader("/data");    // @fold — no native call
    String path = reader.path();
    OptionalLong size = reader.size();                // @optional
    reader.syncBlobsToFs("/tmp/out");                 // @throws → FfiException
}                                                     // → Stores_Close
```

One file per declaration, plus two:

| File                | From                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------ |
| `<Struct>.java`     | an `export type` — a `record`, plain data, no FFM types in sight                     |
| `<Enum>.java`       | an `export enum` — a Java `enum`, ordinals matching the C ones                       |
| `<Interface>.java`  | one per interface, shaped by its lifecycle tag (below)                               |
| `FfiException.java` | thrown for a `@throws` that failed                                                   |
| `Ffi.java`          | package-private: the layouts, the method handles, the marshaling, the free functions |

Nothing in a signature a caller can see mentions a `MemorySegment`.

---

## Requirements

Everything in this section is also emitted, filled in for your project, as
`<java.api.pkg>/package-info.java` — the library name, the `--release`, and the two flags
below. Read that file if you would rather not substitute anything by hand.

- **Java 22 or later.** FFM left preview in 22. The `GenModel` records still compile on
  17 — only this half moves the floor.
- **Jackson**, at compile time and at run time, **but only if a signature names a
  [`GenModel` type](#model-types)**. A binding built from basic types and `GenApi`
  declarations alone needs nothing but the JDK, which is what it always needed.
- **`--enable-native-access`** for whatever loads the binding, e.g.
  `--enable-native-access=ALL-UNNAMED` on the class path. Without it the JVM warns today
  and will refuse in a future release.
- **A 64-bit platform.** Pointers and `size_t` are taken to be eight bytes. On a 32-bit
  target `Ffi` throws `ClassCastException` while initializing, which is deliberate: a loud
  failure beats a silently wrong layout.
- The shared library on `java.library.path`, or an explicit path in
  `-Dgenffi.library.<lib>=/path/to/libfoo.so`.

---

## Building the library

The CGo wrapper is `package main` and becomes a C shared library. genffi emits the one
command for it next to the wrapper, at `<cgo.pkg>/main/Makefile`:

```sh
cd gen/go/example/internal/clib/main
make shared                 # → ./libblobstore.dylib (or .so, or blobstore.dll)
```

The name matters: it is what `System.loadLibrary` resolves, and the Makefile produces
exactly what `System.mapLibraryName` asks for on each platform. Set it with
[`go.cgo.lib`](configuration.md#go), which `java.api.lib` picks up by default so the two
sides cannot drift apart.

A `.gitignore` is emitted beside the Makefile, listing the three platform library names and
the `-buildmode=c-shared` header — all four derived from the same `lib`, so a renamed library
takes them with it.

Then:

```sh
java --enable-native-access=ALL-UNNAMED -Djava.library.path=. com.example.Main
```

> `Enforced by:` `src/go/cgo.ts` (`makefile`, `libraryName`) ·
> `src/__tests__/ffm-build.test.ts`, which builds through this Makefile rather than
> around it

---

## The lifecycle tags

### `@singleton` → a final class of static methods

There is one instance, made by `InitLibrary` when `Ffi` is first touched, and nothing
for a caller to hold — so there is no constructor.

```java
public final class Stores {
  private Stores() {}
  public static Store open(StoreCfg cfg) { … }
}
```

### `@handle` → an `AutoCloseable` wrapper

The `int64` index crosses; the object never does. The index is private, and the accessor
refuses to hand it over once closed:

```java
try (Store store = Stores.open(cfg)) { … }
```

That guard is not politeness. A closed slot is `nil` on the Go side, and calling into it
panics **across the boundary** — which in a JVM means the process. The
[closer](api-contract.md#the-closer) becomes `close()`, and it is idempotent. An interface
with no closer gets no `close()` and is not `AutoCloseable`, matching the fact that
nothing would release it.

### `@listener` → an interface you implement, plus a registration token

The one tag that inverts the boundary: you implement the interface, register it, and the
library calls it. There is no wrapper class and no handle — the object is Java's and never
crosses; only the `int64` id does.

```java
try (Progress.Registration registration = Progress.register(myProgress)) {
    Sync.run("/data", registration);
}
```

A method tagged [`@scoped`](callbacks.md#scoped--when-you-do-not-need-the-token) also gets an
overload taking the interface itself, which registers and releases around the call — so the
common case is a lambda and no token at all:

```java
Sync.run("/data", (done, total) -> …);
```

Calls arrive on a single daemon thread named `genffi-upcall`, started on the first
registration, so they never overlap and arrive in the order the library made them. An
exception your listener throws is caught and reported to `System.err`; it cannot reach the
library. `close()` stops further delivery and waits for what the library already posted, so
closing immediately after a call that emitted does not lose its tail.

Full rules and the C ABI behind it: [callbacks](callbacks.md).

### `@fold` → a value object holding the chain

A fold has no handle. Its producing method makes **no native call at all** — the C ABI has
no symbol for it — and simply captures the navigation parameters:

```java
BlobReader reader = store.blobReader("/data");   // pure Java
String path = reader.path();                     // replays the chain natively
```

So the object is free to make and free to discard, and each call costs one extra
traversal from the root. That is the trade-off `@fold` exists to make.

---

## Types

| `GenApi`            | Java                                      | C                        |
| ------------------- | ----------------------------------------- | ------------------------ |
| `boolean`           | `boolean`                                 | `short`                  |
| `number`            | `double`                                  | `double`                 |
| `int`               | `int`                                     | `int`                    |
| `bigint`            | `long`                                    | `long long`              |
| `string`            | `String`                                  | `char*`                  |
| `Uint8Array`        | `byte[]`                                  | `char*` + `size_t`       |
| `T[]`               | `T[]`                                     | `T*` + `size_t`          |
| `export type`       | a `record`, by value                      | `struct`, by value       |
| `export enum`       | an `enum`                                 | `enum`, ordinals         |
| `@handle`           | its wrapper class                         | `long long`              |
| `@listener`         | `X.Registration`, plus `X` when `@scoped` | `long long`              |
| `Promise<T>`        | `CompletableFuture<T>`                    | a `_Start`/`_Await` pair |
| `GenModel.<Ns>.<T>` | the generated record                      | `char*` + `size_t`       |

Note the API half uses **primitives** where the model half uses boxed types. The model
records need nullability for `@default`; these are FFI values and have nowhere for a null
to mean anything.

`@optional` returns `OptionalLong`, `OptionalDouble`, `OptionalInt` or `Optional<T>` as
the type allows. `@throws` throws `FfiException`, unchecked.

### Model types

A signature naming a [`GenModel` type](api-contract.md#model-types) takes and returns the
record the **model** half emitted, from `<java.pkg>` — the one place the two halves of the
Java target meet, and why `java.pkg` becomes required alongside `java.api` (CFG013):

```java
Base result = CommandHandler.execute(new OpenStore("/data"));
```

`Ffi` marshals it with a private `ObjectMapper`, imported from `java.jacksonPkg` so a
shaded copy works here exactly as it does on the records. A polymorphic base needs nothing
extra: the record half already wears `@JsonTypeInfo` / `@JsonSubTypes`, so naming the base
is enough for Jackson to build the right subtype.

The encoding is computed once, into a local, because the call needs it twice — the pointer
and the `size_t` beside it — and the length belongs to the encoding rather than to the
record.

`Ffi.json$read` returns **null** for a zero-length payload. That is what a `@throws`
method whose call failed leaves behind, and its error arrives through `cerr` as an
`FfiException` before the return value is ever read.

### Async → `CompletableFuture<T>`

A method returning `Promise<T>` in the definitions file becomes one returning
`CompletableFuture<T>`, boxed as a generic argument requires — `CompletableFuture<Long>`,
never `<long>`. `Promise<void>` becomes `CompletableFuture<Void>`, and `@optional`
composes, giving `CompletableFuture<Optional<String>>`.

```java
CompletableFuture<byte[]> pending = reader.get("blob");   // returns at once
byte[] blob = pending.join();                             // blocks here, not above
```

What the generated method does:

- **`_Start` runs inline**, on the calling thread, under the same `Arena.ofConfined()` a
  synchronous call uses. That arena still closes when the method returns, and that is still
  correct — the library copies its arguments during the call, so
  [the contract](memory-ownership.md#the-rule) is unchanged and no shared arena is needed.
  Running it inline also means an argument that fails to marshal throws where the call was
  written, rather than inside a future.
- **`_Await` is deferred, not submitted.** The generated method hands it to `Ffi.pending$`
  along with the id, and it runs when the library reports that operation done — with its own
  confined arena for the out-parameters, allocated on the thread that reads them. An `_Await`
  with no out-parameters needs no arena and gets none.

### What waiting costs

**One thread, whatever the number in flight.** A daemon thread named `genffi-await` blocks in
`Ffi_WaitAny` for the whole process, started on the first async call; it never waits for a
_particular_ operation, only for the next one to finish. The `_Await` it then triggers does
not wait at all, because the result is already there.

The collection itself goes to `Ffi.ASYNC`, a cached pool of daemon threads named
`genffi-collect` — one brief task per operation that **finishes**, rather than one parked
thread per operation in flight. It exists because completing a `CompletableFuture` runs every
dependent on the completing thread: a continuation that blocks, `thenApply(v -> other.join())`
being the obvious one, would otherwise wedge the single thread that notices completions.

So your continuations run on `genffi-collect`, not on the drain thread and not on the caller.
Use the `…Async` combinators with your own executor if you need them somewhere specific.
Deliberately not virtual threads anywhere: a blocking downcall pins its carrier, so a virtual
thread would commit a real one and only obscure how many are committed.

Two daemon threads at most, then, and neither is the other: callbacks are drained by
`genffi-upcall`, which invokes your listeners **inline**. Keeping the two apart is what makes
a listener that awaits a future merely slow instead of deadlocked.

A `@throws` method completes the future **exceptionally**. The retrieval point wraps it, so
`join()` throws `CompletionException` and `get()` throws `ExecutionException`, with
`getCause()` being the `FfiException`.

> Two things worth knowing. An async factory does not compose with try-with-resources: the
> handle arrives inside the future, so close it in a `whenComplete` rather than a `try`
> header. And there is **no cancellation** — `cancel()` on the returned future detaches your
> continuation, but the Go work runs to completion and any side effect it has still happens.

### Two things to know

**A record with an array component compares by identity.** `Bundle.equals` compares its
`Item[]` with `Object.equals`, because that is what a generated record accessor does. Not
a genffi choice; a Java one.

**Enum member order is the ABI.** C receives ordinals assigned by declaration index, and
Java reads them back the same way. Reordering, inserting or removing a member changes the
meaning of every value in flight, with no error on either side. Append only.

---

## Memory

You do not manage any. For the record, what the generated code does:

- **Arguments** are allocated in an `Arena.ofConfined()` that closes when the call
  returns. That is correct because the library copies what it needs during the call and
  retains nothing — [the contract](memory-ownership.md#the-rule) both ways.
- **Returns** are Go-allocated and never reclaimed by the library, so the wrapper reads
  the value out and calls the matching freer — `FreeString`, `FreeBytes`, `FreeArray`, or
  the generated `Free<Struct>` — before returning.
- **On the paths that do not return the value** — an absent `@optional`, a failed
  `@throws` — it is still released. The generated Go allocates its result _before_ it
  looks at `ok` or `err`, so those paths own it too.
- A returned **array** frees each element that owns memory and then the one backing
  allocation.

A call that needs native memory opens one confined arena and closes it on return — an
allocation per call, measurable in a hot loop and not yet optimized. A call that needs
none opens no arena at all: all-scalar arguments (numbers, booleans, enum ordinals, handle
indices) with no out-parameter to allocate means the downcall runs in a plain `try`. The
emitter decides this from the method body it has just written, so an arena is never opened
unused and never missing.

---

## Verifying it

`src/__tests__/ffm-build.test.ts` is the only thing in the repository that loads the built
library and calls it. It generates both sides from
[`ffm.fixtures.ts`](../src/__tests__/ffm.fixtures.ts), builds through the emitted
Makefile, compiles the Java, and runs it — asserting every scalar width, a `byte[]` with
NUL bytes in the middle, an enum both ways, a struct that the C compiler pads twice, an
array of structs, `@optional` and `@throws` on both of their branches, a two-level fold
chain, and that a closed handle throws in Java rather than reaching Go.

It skips without Go, `make` and a JDK 22+; `GENFFI_REQUIRE_COMPILERS=1` turns the skip
into a failure.

The struct layouts are checked separately, and against the real thing:
`src/common/__tests__/clayout.test.ts` compiles the same typedefs the wrapper uses with
`cc` and compares every `sizeof`, `_Alignof` and `offsetof` against what the generator
computed.

> `Enforced by:` `src/java/api.ts`, `src/java/ffi.ts`, `src/java/lang.ts`,
> `src/common/clayout.ts`, `src/common/exports.ts` ·
> `src/java/__tests__/api.test.ts`, `src/__tests__/ffm-compile.test.ts`,
> `src/__tests__/ffm-build.test.ts`, `src/common/__tests__/clayout.test.ts`,
> `src/common/__tests__/exports.test.ts`
