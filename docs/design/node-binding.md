# The Node binding

Design for the `GenApi`-driven Node target: a TypeScript binding to the shared library the CGo
wrapper becomes, the counterpart of [the Java binding](../guide/java-binding.md). Status:
**implemented** in `src/js/api.ts`, `ffi.ts`, `runtime.ts` and `lang.ts`, and run end to end by
`node-build.test.ts`. The consumer's view is [the Node binding](../guide/node-binding.md); this
document keeps the reasoning, and where the implementation departed from the first plan it
describes what was built.

The C ABI does not change. Everything below is a consumer of the exports that already exist, which
is the promise [decisions § one C ABI](decisions.md#one-c-abi-and-no-function-pointers-in-it) made
when it chose a queue over function pointers.

---

## Decisions

### Bind with koffi, not N-API and not `node:ffi`

| Option               | Struct by value | Blocking call off the main thread | Consumer needs                          |
| -------------------- | --------------- | --------------------------------- | --------------------------------------- |
| **koffi**            | yes             | yes                               | one npm dependency, prebuilt binaries   |
| generated N-API      | yes             | yes                               | a C toolchain and `node-gyp` at install |
| `node:ffi` (Node 26) | **no**          | no                                | `--experimental-ffi`, `--allow-ffi`     |

`node:ffi` is the one that would cost nothing, and it cannot carry the ABI: a `GenApi`
`export type` crosses as a C struct **by value** ([decisions](decisions.md#struct-fields-cross-by-value)),
and `node:ffi` has no struct type at all (checked against Node 26.14: its `types` are scalars,
pointers, buffers and functions). It is also experimental and behind two flags. Revisit when it
grows structs; the binding is generated, so switching backends is an emitter change and nothing a
consumer wrote.

A generated N-API addon would be the most self-contained result, but it moves a C++ build into
every consumer's `npm install`, and it is a second C emitter to keep in step with `cgo.ts`.
koffi is MIT-licensed, describes a function the way FFM does (a runtime description of a C
signature), and ships prebuilt for the platforms Go's `c-shared` supports. It is the generated
code's dependency, not genffi's, so it becomes an **optional peer dependency** exactly as
[`ajv` did](decisions.md#ajv-is-the-generated-codes-dependency-not-genffis).

### Emit erasable TypeScript only

The binding is `.ts` restricted to what Node's type stripping accepts: no `enum`, no `namespace`,
no parameter properties. So a consumer on Node ≥ 22.18 runs it without a build step, and `tsc`
compiles it unchanged for a published package (type stripping refuses files under
`node_modules`). An enum becomes a frozen object plus a union type:

```ts
export const Kind = Object.freeze({ FS: 0, GIT: 1 } as const);
export type Kind = (typeof Kind)[keyof typeof Kind];
```

The values are the declaration indices, the same ordinals C and Java use; append-only applies.

### Model types are the definitions file's own types

genffi emits no TypeScript model types (#47), and does not need to: the definitions file is valid
TypeScript. The binding imports them with `import type { GenModel } from "<source>"`, a relative
specifier derived from the two paths with `specifier` and `schemaImportFrom` in `src/index.ts`. Type-only,
so it is erased and the source is never loaded at run time. A model value crosses as
`JSON.stringify` → `char*` + `size_t` → `JSON.parse`, the counterpart of Jackson on the Java side.
A `bigint` goes out through `JSON.rawJSON`, and comes back through a shape pass that turns the
schema's `int64` fields into `bigint`s again (`src/js/shapes.ts`).

### Never koffi's async calls: they hang process exit

koffi can run any call on a libuv pool thread (`fn.async`), and that was the first plan for every
blocking call. The spike killed it. Once a pool thread has entered Go, the process **never exits**:
at shutdown libuv joins its pool (`uv__threadpool_cleanup`), the thread's TLS destructor runs Go's
cgo thread-exit hook, and that hook never returns. One async call is enough, even a non-blocking
`Factory_Echo`. The same call made from a `worker_thread` exits cleanly, whether the worker is
terminated or simply unref'd. The hang is macOS-only: on Linux (arm64, glibc) the same async
call exits fine. One platform hanging is enough to rule it out. So every call that may block runs on a worker thread the binding
owns, and nothing uses the libuv pool. (That also leaves the four pool slots `fs`, `dns` and
`crypto` share alone.)

### The binding restores SIGINT and SIGTERM

Loading the Go runtime makes a Node process ignore SIGINT and SIGTERM: Ctrl-C does nothing.
A JS listener installed **before** the load still receives them, so the generated `ffi.ts`
installs one on the main thread that exits with Node's default code (130, 143) unless the host
has a listener of its own. Pinned by `node-build.test.ts`.

### Three kinds of worker, never the main thread

`Ffi_WaitAny` and `Callback_Next` block, and the main thread must never block on either: every
listener and every promise continuation runs there. Each drain is a `worker_thread` that loads the
same library (one Go runtime per process, so the handle is shared) and does nothing but wait:

```
  worker "await"                     main thread
  loop: id = Ffi_WaitAny(ms) ──────> pending.get(id) → <M>_Await(id, …) → resolve/reject

  worker "upcall"                    main thread
  loop: inv = Callback_Next(ms, …) ─> <I>_<M>_Args(inv, …) → listener.<m>(…)
                                      two-way: await answer → <I>_<M>_Return(inv, …)
```

The worker posts only the ids. Accessors, `_Await` and `_Return` run on the main thread, so every
allocation the library hands over is read and freed in one place, by the same marshaling code a
synchronous call uses.

The third kind is the **call** worker: it runs a blocking downcall (the two cases below) on behalf
of the main thread and posts back the result. It is a cached pool, not one worker, for the reason
`genffi-answer` is: the spike's nested case has a call worker parked in `Factory_Ask` while the
listener answering it makes a second `Ask`, which needs a second worker. A busy worker is never
handed another call; an idle one is reused.

A call worker marshals its own arguments, so it runs the binding's marshaling code, which means
the workers load a generated module file (`worker.ts`, resolved from `import.meta.url`) rather
than an `eval` string. A bundler has to keep that file, which
[the guide](../guide/node-binding.md#bundlers) says.

The files split along the same line. `ffi.ts` holds only **raw** functions, where a handle or a
listener is still its `int64`, so the main thread and every worker can load it and a call
worker's result is plain data that survives `postMessage`. `runtime.ts` holds the workers, the
pending futures and the listener registry, which only the main thread uses. `api.ts` holds the
classes. `worker.ts` is emitted only when the api has an async method or a listener.

One drain per concern, for the reason [decisions](decisions.md#one-drain-per-concern) gives.
Each worker starts on first use, and a drain's timeout exists only so it notices a stop flag.

**Keeping the process alive** follows Java's daemon threads plus one rule Node needs. A worker is
`ref()`ed exactly while work is in flight: the await drain while any future is pending, a call
worker while it is busy. The upcall drain is never ref'd, so an open registration does not hold
the process open, as in Java. Attaching a `message` listener refs a worker again, so `unref()`
must come after it; the spike hung on exactly that.

The [completion-beats-registration](invariants.md#a-completion-can-beat-its-own-registration-and-the-map-is-the-rendezvous)
race does not exist here: `_Start` and the insert into `pending` happen in one synchronous turn of
the main thread, and the worker's message cannot be handled before that turn ends.

### Two-way callbacks are answered concurrently

A two-way listener may return a value or a `Promise`. The dispatcher does not wait for one answer
before delivering the next invocation: it calls `_Return` when that invocation's promise settles.
That is the JS equivalent of the `genffi-answer` pool. Waiting in line would deadlock the first
listener that awaits a library call which itself needs an answer.

A listener that throws or rejects on a two-way method answers with `err` set to the message. On a
fire-and-forget method the error goes to `process.emitWarning` and never reaches the library. A
registration closed between post and dispatch still gets a `_Return`, with an error, because the
goroutine is parked on it ([callbacks § 4](../guide/callbacks.md#4-the-c-abi)).

### A downcall taking a two-way listener is async in Node

A synchronous downcall blocks the main thread. If the Go side waits on a two-way answer during that
call, the answer can never be produced, since producing it needs the main thread. Java avoids this
with threads; Node cannot. So a method whose parameters include a `@listener` with any two-way
method is emitted returning `Promise<T>` in Node: the call runs on a call worker, and the main
thread stays free to answer. The signature diverges from the
definitions file here, deliberately, because the synchronous shape would hang. The test fixture's
`Factory.emit` is the instance: it only fires one-way callbacks, but `Events` also has a two-way
`check`, so it returns `Promise<number>`. The rule looks at the listener type, not at what the
method happens to call.

This does not cover a goroutine that waits on an answer while holding a lock that an unrelated
synchronous call also needs. genffi cannot see that, so the guide states it as a rule: do not make
a synchronous call that can wait on your own listener.

### Closing a registration is async

`Callback_Unregister` waits for the backlog, and the backlog is delivered on the main thread, so
calling it there would deadlock. `registration.close()` returns a promise: it runs the unregister
on a call worker while the upcall drain keeps delivering, and resolves once the backlog
is collected. `Symbol.asyncDispose` makes `await using` the idiom:

```ts
await using registration = Progress.register(myProgress);
Sync.run("/data", registration);
```

Consequently a [`@scoped`](../guide/callbacks.md#scoped--when-you-do-not-need-the-token)
overload returns a promise even when the method is synchronous: it resolves after the call
returned **and** every callback it caused was delivered, which is the property the Java overload
guarantees with try-with-resources.

---

## The surface

| `GenApi`            | Node                                                             | C                        |
| ------------------- | ---------------------------------------------------------------- | ------------------------ |
| `boolean`           | `boolean`                                                        | `short`                  |
| `number`            | `number`                                                         | `double`                 |
| `int`               | `number`                                                         | `int`                    |
| `bigint`            | `bigint` (normalized, see Memory)                                | `long long`              |
| `string`            | `string`                                                         | `char*`                  |
| `Uint8Array`        | `Uint8Array` (a copy)                                            | `char*` + `size_t`       |
| `T[]`               | `T[]`                                                            | `T*` + `size_t`          |
| `export type`       | a plain object + its `type`                                      | `struct`, by value       |
| `export enum`       | the frozen ordinal object above                                  | `enum`, ordinals         |
| `@handle`           | a class with `close()` and `Symbol.dispose`                      | `long long`              |
| `@listener`         | an interface you implement + `X.register(impl): Registration<X>` | `long long`              |
| `Promise<T>`        | `Promise<T>`                                                     | a `_Start`/`_Await` pair |
| `GenModel.<Ns>.<T>` | the definitions file's own type                                  | `char*` + `size_t`       |

- `@singleton` → a class of static methods with a private constructor, as in Java. `InitLibrary`
  runs once, when `api.ts` loads; `ffi.ts` does not call it, because every worker loads that.
- `@handle` → `using store = Stores.open(cfg)`. The index is a private field, `close()` is
  idempotent, and a call after close throws in JS rather than reaching a `nil` slot in Go. No
  `FinalizationRegistry` safety net: closing is the consumer's explicit business, as in Java.
- `@fold` → a plain object capturing the chain, no native call to make it.
- `@optional` → `T | undefined`. `@throws` → throws `FfiError`; an async method rejects with it.
- Loading: `GENFFI_LIBRARY_<LIB>` names an explicit path, otherwise the platform file name is
  handed to `dlopen`'s search. `GENFFI_THREADS_<LIB>` prefixes the worker names.

Configured as `ts.api: {}`, mirroring `java.api`, with `lib` defaulting to `go.cgo.lib` so the two
sides cannot drift. The files go next to the validators. `ts.api` without `schema` emits the
binding alone, which needs no schema, so CFG009 and MDL001 do not fire for it.

## Memory

Same contract as Java, and nothing a caller manages. Returns are declared to koffi as raw pointers,
never as `char*`, because koffi would decode a `char*` itself and leak the Go allocation. The
wrapper decodes with the explicit length, then calls `FreeString`, `FreeBytes`, `FreeArray` or
`Free<Struct>`. Struct fields that own memory are described as pointers for the same reason. The
absent-`@optional` and failed-`@throws` paths free too, since the Go side allocates first.
Arguments are koffi's temporary copies, released when the call returns, which the contract allows.

What the spike settled about koffi 3.5:

- **Declare by C prototype**: `lib.func("void *Factory_Echo(const char *value)")`. Out-parameters
  are `_Out_ size_t *clen`, passed as a one-element array that koffi writes into.
- **Struct names are per thread and global within it.** koffi keeps one registry of type names,
  so two bindings in one process would both register an `Item` and the second would throw. Each
  struct is registered as `<lib>_<S>`, and the shape that comes back, with every owning field a
  `void *`, as `<lib>_<S>_out`.
- **A returned struct is freed through its decoded copy.** `Session_Head` comes back as a JS object
  whose pointer fields are addresses; passing that object to `FreeItem(Item *)` makes koffi copy it
  into temporary memory, and the freer follows the original pointers. A returned array of structs
  is decoded with `koffi.array(Item, n)`, each element freed that way, then `FreeArray`.
- **`int64_t` comes back as a `number` when it is safe and a `bigint` when it is not.** One value,
  two types, so the wrapper converts every `bigint` position with `BigInt(…)`. Handle and listener
  ids stay `number`: they are counters and never near 2^53.
- **Bytes** decode as `koffi.decode(p, koffi.array("uint8_t", n, "Typed"))`, a copy, NULs intact.
  A zero length is never decoded.

---

## Plan

1. **Spike. Done.** A hand-written koffi 3.5 binding against the library built from
   `ffm.fixtures.ts`, on Node 26.14 / macOS arm64 and Node 26.13 / Linux arm64 (`node:26`
   image, Go 1.27.5), with identical results. Verified: scalars, NUL-carrying bytes, structs
   by value both ways, arrays of strings and structs, every freer; five fire-and-forget callbacks
   delivered in order, then `close()` draining the backlog; a two-way `Ask` answered plainly,
   answered by a **nested** `Ask`, and rejected; three overlapping async calls finishing in 151 ms
   for 150 ms of work; and the process exiting by itself, 8 runs out of 8. Two findings changed
   the design above: koffi's async calls hang exit on macOS, and `int64_t` has two JS types.
   Not run: Linux amd64, musl, Windows.
2. **Emitter. Done.** `src/js/api.ts`, `ffi.ts`, `runtime.ts` and `lang.ts`, reusing
   `common/exports.ts` the way `src/java/api.ts` does. Config `ts.api`; NODE001 for names the
   binding uses itself, NODE002 for a `GenModel` it cannot import.
3. **`node-build.test.ts`. Done.** Builds through the emitted `Makefile`, generates from
   `ffm.fixtures.ts`, and runs a `main.ts` in a child `node` that round-trips every shape. It pins
   the three timing rules `ffm-build` pins, the nested two-way `Ask`, the child exiting on its
   own, and the SIGINT/SIGTERM exit codes.
4. **Docs. Done.** [The Node binding](../guide/node-binding.md), and the corrections to
   overview, testing, known limitations, configuration and memory ownership.

xtralink is the first consumer and covers the hard shapes: three listeners, one of them two-way
(`JobProcessor.process`), async methods, and model types throughout.

## Resolved and deferred

- **`bigint` inside model types.** Resolved. `JSON.parse` would turn an `int64` field such as
  `BaseJob.createdAt` into a `number`. Sending writes a `bigint` with `JSON.rawJSON`; receiving
  walks the value along a shape generated from the schema's `int64` fields (`src/js/shapes.ts`)
  and converts those fields with `BigInt`. A number above 2^53 is converted from its source text,
  which the `JSON.parse` reviver receives since Node 21, so it arrives exact.
- **Validation on the boundary.** The `validate.ts` validators could check model values before
  they cross. Recommendation: leave it out of the first version; the Go side unmarshals strictly
  already.
