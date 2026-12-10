# The Node binding

The consumer-side half of the FFI for Node, generated from `GenApi` and bound with
[koffi](https://koffi.dev). It loads the same shared library the
[Java binding](java-binding.md) does, through the same C exports.

This is the counterpart to [memory ownership](memory-ownership.md). That document tells you
what a hand-written binding has to do; this one describes the binding genffi writes, which
already does it. Why it is shaped this way is in
[design § the Node binding](../design/node-binding.md).

---

## What you get

Configure it with [`ts.api`](configuration.md#tsapi--the-node-binding):

```ts
ts: {
  api: {},                        // GenApi binding, next to the validators
},
```

For the [fold example](../../examples/fold-model.ts) that produces:

```ts
{
  using store = Stores.open(cfg); // @singleton factory → @handle
  const reader = store.blobReader("/data"); // @fold — no native call
  const path = reader.path();
  const size = reader.readOnlyBlob("a").size(); // @optional → bigint | undefined
  reader.syncBlobsToFs("/tmp/out"); // @throws → FfiError
} // → Stores_Close
```

Four files, all TypeScript:

| File         | What it is                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `api.ts`     | What you import: every enum, struct type, class and listener interface, plus `FfiError` and `Registration`       |
| `ffi.ts`     | Internal: loads the library, declares every C export to koffi, and marshals and frees at the boundary            |
| `runtime.ts` | Internal: the workers, the pending futures and the listener registry                                             |
| `worker.ts`  | Internal: what each worker runs. Only emitted when the api has an async method or a listener, which need workers |

---

## Requirements

- **Node 22.18 or later** to run the files as they are, which is where type stripping is on
  by default. `using` and `await using`, which the examples here rely on, need **Node 24**;
  the binding itself only implements `Symbol.dispose` and `Symbol.asyncDispose`, so on 22 you
  call `close()` yourself.
- **koffi** (`^3.5.0`) in the consuming project. genffi declares it an **optional peer
  dependency**, as it does `ajv`: nothing in genffi imports it, only the generated code does.
- **The shared library**, found by the platform's dynamic loader under its platform file name
  (`libblobstore.dylib`, `libblobstore.so`, `blobstore.dll`), or at an explicit path in
  `GENFFI_LIBRARY_<LIB>`, e.g. `GENFFI_LIBRARY_BLOBSTORE=/path/to/libblobstore.so`. `<LIB>` is
  the library name upper-cased, with anything but letters and digits turned into `_`.
- Optionally `GENFFI_THREADS_<LIB>=prefix`, which names the workers the binding starts
  `prefix-upcall`, `prefix-await`, `prefix-call-1` and so on instead of `genffi-…`.
- **`export namespace GenModel`**, if a signature names a [model type](#model-types). The
  binding imports those types from your definitions file, so it has to be a module that
  exports them **(NODE002)**.

### Running it without a build step

The emitted files are **erasable** TypeScript: no `enum`, no `namespace`, no parameter
properties. Node strips the types and runs them, so `node main.ts` works with no compiler in
between, and the generated code is checked under `erasableSyntaxOnly` to keep it that way.

Type stripping refuses files under `node_modules`, so a binding you **publish** as a package
has to be compiled. The generated imports spell `./ffi.ts`, so compile with
`rewriteRelativeImportExtensions` (the route genffi's own tests take). The worker is
located at run time as `./worker.ts` or `./worker.js`, whichever matches the file it is
loaded from.

### Bundlers

The workers load `worker.ts` (or `.js`) by URL, resolved from `import.meta.url`, not by an
import a bundler can follow. A bundler therefore has to **keep that file next to
`runtime`**, and has to leave `koffi` external, as it would any native addon.

---

## Building the library

As for Java, the CGo wrapper's `Makefile` builds it, under the name the binding asks the
loader for.

```sh
cd gen/go/example/internal/clib/main
make shared                 # → ./libblobstore.dylib (or .so, or blobstore.dll)
```

[`ts.api.lib`](configuration.md#tsapi--the-node-binding) defaults to
[`go.cgo.lib`](configuration.md#go), the same default `java.api.lib` has, so all three cannot
drift apart. Then:

```sh
GENFFI_LIBRARY_BLOBSTORE=$PWD/libblobstore.dylib node main.ts
```

### Ctrl-C still works

Loading the Go runtime makes a Node process ignore SIGINT and SIGTERM. A listener installed
_before_ the load still receives them, so `ffi.ts` installs one on the main thread, ahead of
loading the library, that exits with Node's usual codes: **130** for SIGINT, **143** for
SIGTERM.

It steps aside as soon as you install a listener of your own: if yours is there too, the
guard does nothing and your listener decides what happens.

---

## The lifecycle tags

### `@singleton` → a class of static methods

There is one instance, made by `InitLibrary` when `api.ts` is first loaded, and nothing for
a caller to hold, so the constructor is private and every method is `static`:
`Stores.open(cfg)`.

### `@handle` → a class with `close()` and `Symbol.dispose`

The `int64` index crosses; the object never does. The index is a private field, and reading
it after `close()` throws `Error("Store is closed")` in JS.

That guard matters for the reason it does in Java: a closed slot is `nil` on the Go side, and
calling into it panics. Every export recovers that panic, prints the stack to stderr and
returns a zero value, which is why the guard throws first. The
[closer](api-contract.md#the-closer) becomes `close()`, which is idempotent. An interface with
no closer gets no `close()` and is not `Disposable`. There is no `FinalizationRegistry`
behind it: closing is your explicit business, as in Java.

### `@listener` → an interface you implement, plus a registration

You implement the interface, register it, and the library calls it. The object is never
handed to the library; only the `int64` id is.

```ts
await using registration = Progress.register(myProgress);
Sync.run("/data", registration);
```

`register` returns a `Registration<Progress>`. Its `close()` returns a **promise**, so it is
`await using`, not `using`: the backlog it waits for is delivered on the main thread, which
therefore must not block while it waits. It resolves once everything the library had already
posted has been delivered. If that takes more than two seconds, which means the main thread is
not getting to the deliveries at all, it resolves anyway and says so in a process warning.

A method tagged [`@scoped`](callbacks.md#scoped--when-you-do-not-need-the-token) also accepts
the implementation itself, registers it, and releases it when the call settles:

```ts
await Sync.run("/data", { onStep: (done, total) => … });
```

That overload always returns a `Promise`, even for a synchronous method, because releasing is
asynchronous. It settles only after the call returned **and** every callback it caused was
delivered, which is what try-with-resources guarantees in Java.

Every listener runs **on the main thread**, in the order the library posted it. A
fire-and-forget method that throws, or returns a promise that rejects, is reported with
`process.emitWarning`; nothing reaches the library. A two-way method may return its answer or a
promise of it, and what it throws or rejects with becomes the implementation's `error`.

Full rules and the C ABI behind them: [callbacks](callbacks.md).

### `@fold` → a class holding the chain

A fold has no handle. Its producing method makes **no native call at all** and simply
captures the navigation parameters, so the object is free to make and free to drop, and each
call costs one extra traversal from the root.

---

## Types

| `GenApi`            | Node                                              | C                        |
| ------------------- | ------------------------------------------------- | ------------------------ |
| `boolean`           | `boolean`                                         | `short`                  |
| `number`            | `number`                                          | `double`                 |
| `int`               | `number`                                          | `int`                    |
| `bigint`            | `bigint`                                          | `long long`              |
| `string`            | `string`                                          | `char*`                  |
| `Uint8Array`        | `Uint8Array`, a copy                              | `char*` + `size_t`       |
| `T[]`               | `T[]`                                             | `T*` + `size_t`          |
| `export type`       | a plain object type                               | `struct`, by value       |
| `export enum`       | a frozen object of ordinals, plus a union type    | `enum`, ordinals         |
| `@handle`           | its class                                         | `long long`              |
| `@listener`         | `Registration<X>`, plus `X` itself when `@scoped` | `long long`              |
| `Promise<T>`        | `Promise<T>`                                      | a `_Start`/`_Await` pair |
| `GenModel.<Ns>.<T>` | the definitions file's own type                   | `char*` + `size_t`       |

`@optional` returns `T | undefined`, and `boolean` for a `void` method. `@throws` throws
`FfiError`.

An enum is an object, not a TypeScript `enum`, so that the file stays erasable:

```ts
export const Encoding = Object.freeze({
  RAW: 0,
  GZIP: 1,
} as const);
export type Encoding = (typeof Encoding)[keyof typeof Encoding];
```

**Enum member order is the ABI.** The values are the declaration indices, the same ordinals
C and Java use. Reordering, inserting or removing a member changes the meaning of every value
in flight, with no error on either side. Append only.

**A `bigint` is always a `bigint`**, although koffi returns an `int64_t` as a `number` whenever
it fits. Handle and registration ids stay `number`: they are counters, never near 2^53.

**Names the binding uses itself are reserved.** A `GenApi` type called `FfiError`,
`Registration`, `Promise`, `Symbol` or one of a few others would shadow or collide with what
`api.ts` declares beside it, so it is reported **(NODE001)** rather than renamed.

### Model types

A signature naming a [`GenModel` type](api-contract.md#model-types) takes and returns the
definitions file's own type, through `import type { GenModel } from "<definitions file>"`.
Type-only, so the definitions file is never loaded at run time.

The value crosses as `JSON.stringify` in and `JSON.parse` out, the counterpart of Jackson on
the Java side. A zero-length payload, which is what a failed `@throws` call leaves behind,
is never parsed: the `FfiError` is thrown first. Without `@throws`, a value the library
cannot decode makes the export panic; the wrapper recovers, writes the stack to stderr and
returns no payload, which the binding throws as an `FfiError` saying the call panicked rather
than as a JSON parse error. A `bigint` _inside_ a model type crosses exactly both ways: it is
written as a raw JSON number, and a received value is walked along the shape the schema's
`int64` fields give it, so those fields come back as `bigint`s, above 2^53 included. A field
typed `unknown` has no shape, so its numbers stay `number`s.

### Async → `Promise<T>`

A method returning `Promise<T>` in the definitions file returns `Promise<T>` here too.
`_Start` runs on the calling thread, so an argument that fails to marshal throws where the
call was written. `_Await` runs once the library reports the operation done, and so never
waits. A `@throws` method rejects with the `FfiError`.

Unlike Java, an async factory composes with resource management, because the `await` happens
before the declaration takes the handle:

```ts
using store = await Stores.openSlowly(cfg);
```

There is **no cancellation**. Dropping the promise drops your interest in the result; the Go
work runs to completion and any side effect it has still happens.

### A method taking a two-way listener is async in Node

A synchronous call blocks the main thread, and every listener answers **on** the main thread.
If the library waits for a two-way answer while that call is running, the answer can never
come. Java has threads to spare for this; Node does not.

So a method with a parameter whose `@listener` has **any** two-way method returns a `Promise`
in Node, and runs on a call worker while the main thread stays free to answer. In the test
fixture, `Factory.emit(bundle, events)` returns `Promise<number>` although the definitions file
says `int`, because `Events` has a two-way `check`. That is the one place the signature
deliberately differs from the definitions file.

genffi can only see parameters. **Do not make a synchronous call that can wait on your own
two-way listener** through any other route, for instance a listener registered by an earlier
call and invoked by a later one, or a goroutine holding a lock the synchronous call needs while
it waits for an answer. Either hangs the process with no error. Make such a method async in
the definitions file instead.

### What waiting costs

**Nothing runs on the main thread that can block.** Whatever may wait runs in a
`worker_thread` of the binding's own, which loads the same library (one Go runtime per
process, so the library is shared) and posts back only ids or plain results:

| Worker       | Started                    | Does                                                      | Keeps the process alive      |
| ------------ | -------------------------- | --------------------------------------------------------- | ---------------------------- |
| `…-await`    | on the first async call    | waits in `Ffi_WaitAny`, for every operation in flight     | while any promise is pending |
| `…-upcall`   | on the first registration  | waits in `Callback_Next` and posts each invocation        | never                        |
| `…-call-<n>` | on the first blocking call | runs one blocking downcall, or a registration's `close()` | while it is busy             |

One await worker, whatever the number in flight. One upcall worker. Call workers are a cached
pool, because a listener answering a call parked in one worker may make a second blocking call
of its own; a busy worker is never handed another call, and an idle one is reused.

The await and upcall workers post only ids: `_Await`, the argument accessors and `_Return` run
on the main thread, so those allocations are read and freed in one place. A call worker runs its
whole downcall, marshaling included, and posts back plain data. Your continuations and your
listeners run on the main thread, as anything in Node does.

**What keeps the process alive** follows Java's daemon threads. A pending promise or a busy
call holds the process open. An **open registration does not**: a program waiting for callbacks
has to keep itself alive some other way, a server or a timer, as a JVM with only daemon threads
left would exit. With nothing in flight the process exits on its own.

---

## Memory

You do not manage any. For the record, what the generated code does:

- **Arguments** are koffi's temporary copies, released when the call returns. That is correct
  because the library copies what it needs and retains nothing:
  [the contract](memory-ownership.md#the-rule) both ways.
- **Returns** are declared to koffi as raw pointers, never as `char *`, because koffi would
  decode a `char *` by itself and leak the Go allocation behind it. The wrapper decodes with
  the explicit length and then calls `FreeString`, `FreeBytes`, `FreeArray` or the generated
  `Free<Struct>`.
- **On the paths that do not return the value**, an absent `@optional` or a failed `@throws`,
  it is still released, because the generated Go allocates before it looks at `ok` or `err`.
- A returned **array** frees each element that owns memory and then the one backing
  allocation. **Bytes** are copied out, NUL bytes included, before they are freed.

koffi keeps one registry of struct names per thread, so each struct is registered as
`<lib>_<Struct>` (and `<lib>_<Struct>_out` for the shape that comes back). Two bindings to two
different libraries can therefore live in one process.

---

## How much of this is proven

The binding is not only compiled: `node-build.test.ts` builds the real shared library through
the emitted `Makefile`, generates this binding against it, and **runs** a program in a child
`node` that round-trips every supported shape: every scalar width, a `Uint8Array` with NUL
bytes in the middle, an enum both ways, a struct the C compiler pads twice, an array of
structs, `@optional` and `@throws` on both branches, a two-level fold chain, async calls that
must overlap, callbacks in both directions, and a closed handle throwing in JS rather than
reaching Go.

It also pins what only a running event loop can show: `close()` waiting for the backlog, a
`@scoped` async call settling only after its callbacks, a two-way listener calling back into
the library without hanging, the child exiting on its own once nothing is in flight, and
SIGINT and SIGTERM ending it with 130 and 143.

A second library, built from `node-model.fixtures.ts`, runs the `GenModel` leg the same way:
a polymorphic base in both directions, a nested model type, `@optional`, `@throws` including a
discriminator the library cannot decode, async, a fold carrying a model, and model values as
listener arguments and as listener answers. The first run is repeated compiled to JavaScript,
which is the only run that loads `worker.js`.

Every API fixture is also compiled under a strict `erasableSyntaxOnly` `tsconfig`. See
[known limitations](known-limitations.md#the-node-binding), and
[design § how genffi is verified](../design/testing.md) for the full picture.
