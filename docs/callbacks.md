# Callbacks

The boundary run the other way: the Go core calling **into** the caller.

Everything else genffi generates is a downcall — Java asks, Go answers. A `@listener`
interface inverts that. You implement it, you register it, and the library calls it.

> **Naming.** A _listener_ is the object you register; a _callback_ is one invocation of one
> of its methods. The tag names the interface (`@listener`); the C ABI names the queue those
> invocations travel through (`Callback_*`).

---

## 1. What you write

```ts
namespace GenApi {
  /**
   * Implemented by the caller, called by the library.
   * @listener
   */
  export interface Progress {
    onStep: (done: bigint, total: bigint) => void;
    onBlob: (name: string, payload: Uint8Array) => void;
    onDone: () => void;
  }

  /** @singleton */
  export interface Sync {
    run: (target: string, progress: Progress) => void;
  }
}
```

A `@listener` is the fourth [lifecycle tag](api-contract.md#4-lifecycle-tags), mutually
exclusive with `@singleton`, `@handle` and `@fold` **(API006)**.

**The tag cannot be spelled `@callback`.** TypeScript parses that as a `JSDocCallbackTag` —
a type declaration in JavaScript — and drops it from the symbol's tag list entirely, so the
interface would read back as untagged and be reported as **API005**. It is the one tag name
that is unavailable rather than merely unused.

### The Go side does not change

The implementation receives the interface `go.api` already emits and calls it like any
other:

```go
func (s *sync) Run(target string, progress api.Progress) {
    progress.OnStep(0, 100)
    progress.OnBlob("a.bin", payload)
    progress.OnDone()
}
```

Nothing about the queue is visible from here. The wrapper generates a proxy satisfying
`api.Progress` whose every method posts and returns.

### The Java side

```java
try (Progress.Registration registration = Progress.register(new Progress() {
         public void onStep(long done, long total) { … }
         public void onBlob(String name, byte[] payload) { … }
         public void onDone() { … }
     })) {
    Sync.run("/data", registration);
}   // registration.close() -> the library stops delivering
```

`register` returns an `AutoCloseable` token holding the id, so a listener may outlive the
call that installed it. Lifetime is the consumer's explicit business, exactly as it is for a
[`@handle`](api-contract.md#handle).

The token is nested inside the interface deliberately: a `Progress.Registration` is not
assignable where another listener's is expected, so a mixed-up argument is a compile error
rather than a listener that silently never fires.

**`close()` waits for what the library already posted.** The queue is asynchronous, so
"`Sync.run` returned" does not by itself mean "every callback it made has been delivered" —
and closing on the next line would otherwise discard the tail, silently, because a dropped
invocation is indistinguishable from one that was never made. So closing stops the library
accepting new invocations for the listener and then blocks until the ones already posted have
been collected. It is normally over in microseconds; it gives up after two seconds and says
so on `System.err`, which can only happen if the drain thread is wedged rather than busy.

Closing from **inside one of your own callbacks** skips that wait, and must: the drain thread
is the one that would have to do the draining, so waiting on it there would be waiting for
itself. Anything queued behind the callback you are in is then dropped.

### `@scoped` — when you do not need the token

Writing the registration by hand is the right default, because genffi cannot tell from a
signature whether the library keeps the listener:

```ts
run: (target: string, progress: Progress) => void;         // surely does not keep it
open: (cfg: StoreCfg, progress: Progress) => Session;       // surely does
```

Tag the method `@scoped` to assert the first, and the Java binding emits a **second
overload** taking the listener interface itself — so the call site can be a lambda:

```ts
/** @scoped */
run: (target: string, progress: Progress) => void;
```

```java
Sync.run("/data", (done, total) -> System.out.println(done + "/" + total));
```

The overload registers, delegates to the `Registration` one, and releases — with
try-with-resources for a synchronous method, and in a `whenComplete` on the future for an
[async](api-contract.md#7-async-methods) one, because there the _call_ is over long before
the _operation_ is. Both overloads exist side by side, so a listener that does have to
outlive the call still takes the token.

`@scoped` affects the Java target only. Nothing in Go or in the C ABI changes: the tag is
about lifetime, not representation.

| Rejected                                                    | Code    |
| ----------------------------------------------------------- | ------- |
| `@scoped` on a method taking no `@listener`                 | `CB005` |
| `@scoped` on a `@fold` producer, which makes no native call | `CB005` |

> **The assertion is yours, and a wrong one fails quietly.** Tag a method that _does_ retain
> the listener and the registration is closed while the library is still using it, so later
> invocations are dropped with nothing reported. genffi cannot check it — that is the whole
> reason the tag exists — so reach for it when the listener is plainly finished with by the
> time the method returns, and leave it off when you are not sure.

---

## 2. Fire-and-forget

**Every callback method returns `void`, and the library never waits for it.**

| You write                | Reported |
| ------------------------ | -------- |
| a non-`void` return      | `CB001`  |
| `@throws` or `@optional` | `CB001`  |
| `Promise<T>`             | `CB002`  |

There is no moment at which a value or an error could travel back: `postCallback` appends to
a queue and returns, and the goroutine that called the listener carries on. So a listener
that takes a long time applies **back-pressure** — the queue grows, and `Callback_Count`
says so — but it can never deadlock the library, because nothing on the Go side is waiting.

Hand results back through a method on a non-listener interface instead.

> Two-way callbacks are a pure addition later — a blocking post plus a
> `<Iface>_<Method>_Return` export — and nothing in the ABI below has to change for them.
> They are refused rather than half-supported so that a signature which looks like it
> answers back never silently does not.

---

## 3. Where a listener may appear

Exactly one position: **an inbound parameter of a method on a non-listener interface**.
Everything else is **CB003**, because a listener is a _registration_ the caller owns rather
than a value:

| Position                            | Why not                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------- |
| a return type                       | the library cannot hand back a listener it never owned                      |
| a field of a `GenApi` `export type` | a struct crosses by value, and a registration is not data                   |
| an array element                    | one length covers a whole array; listeners register and close one at a time |
| a parameter of another `@listener`  | the id is allocated by the caller and crosses inwards only                  |

A listener no method takes is **CB004** — nothing could ever install one, so its proxy is
unreachable and its accessors are exports no caller has an id for. The same dead end
`HDL001` reports for a `@handle` nothing returns.

---

## 4. The C ABI

**No function pointers.** The library queues an invocation and the caller drains it. That is
what lets Java, Node and a hand-written C caller consume one mechanism: cgo cannot call a
function pointer without a static shim, and Node cannot be entered from a foreign thread at
all.

Emitted once, when the api declares any `@listener`:

| Export                                              | Meaning                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `long long Callback_Register(void)`                 | Allocate a listener id                                                   |
| `short Callback_Unregister(long long, int ms)`      | Release it, then wait out its backlog. `1` if it drained, `0` on timeout |
| `long long Callback_Next(int ms, long long*, int*)` | Block for an invocation; writes the listener and the method ordinal      |
| `void Callback_Shutdown(void)`                      | Stop delivery for good. No way back                                      |
| `long long Callback_Count(void)`                    | Posted and not yet collected. A backlog, or a leak                       |

`Callback_Next` returns the **invocation id**, or `0` on timeout or after shutdown. The wait
is a channel receive rather than a sleep, so the timeout is not a polling interval — it
exists only so a drain loop can come back around and notice its own stop flag.

Plus one accessor per callback method:

```c
void Progress_OnBlob_Args(long long inv, char **name, char **payload, size_t *payload_length);
```

Having been handed an id, the caller **MUST** call the matching accessor exactly once —
that is what releases the slot. An unknown or twice-collected id **panics**, the same policy
a twice-awaited future gets. A method with no parameters still has an accessor, for exactly
that reason.

### The method ordinal is part of the ABI

`Callback_Next` reports a **global** ordinal over every callback method, assigned by
declaration index across `@listener` interfaces in source order. Reordering, inserting or
removing a callback method changes the meaning of every ordinal in flight, with no error on
either side — the same append-only rule
[enum members](api-contract.md#enum-member-order-is-part-of-the-abi) already carry.

---

## 5. Arguments cross the way a return value does

This is the whole of the marshaling design. An argument is not wrapped in an envelope and
not encoded as JSON: each one crosses under the mapping its **own type** already has, as an
out-parameter, allocated by the same converter and owned by the caller who frees it with the
same freer.

| Argument type                     | Out-parameter                                | Allocated with | You free it with           |
| --------------------------------- | -------------------------------------------- | -------------- | -------------------------- |
| `boolean`/`number`/`int`/`bigint` | `short*` / `double*` / `int*` / `long long*` | — (a value)    | nothing                    |
| `string`                          | `char**`                                     | `C.CString`    | `FreeString`               |
| `Uint8Array`                      | `char**` + `size_t*`                         | `C.CBytes`     | `FreeBytes`                |
| `T[]`                             | `T**` + `size_t*`                            | one `malloc`   | elements, then `FreeArray` |
| a `GenApi` type                   | `Struct*` (by value)                         | `C<Struct>`    | `Free<Struct>`             |
| a `GenApi` enum                   | `Enum*`                                      | the ordinal    | nothing                    |
| a `GenModel` type                 | `char**` + `size_t*`                         | `Marshal<T>`   | `FreeBytes`                |

So [memory-ownership](memory-ownership.md) needs no new rule — _everything the library hands
you is yours to free_ already covers it, only now some of it arrives through an accessor
rather than as a return value. The generated Java binding does all of this for you.

Length-carrying arguments carry an explicit length for the same reason they do outbound: a
payload with a NUL in the middle has to survive, and `strlen` would truncate it.

---

## 6. Delivery, in Java

The generated `Ffi` starts **one daemon thread** named `genffi-upcall` on the first
registration — so a consumer that never registers anything starts no thread, the same way a
synchronous binding starts no await pool. It blocks in `Callback_Next`, collects the
arguments, and calls your listener **inline**.

What follows from that:

- **Calls never overlap**, and arrive in the order the library made them. A pool would be
  faster and would not.
- **A slow listener delays the ones behind it** and grows the library's queue. It cannot
  deadlock anything, because the library is not waiting.
- **It is not the thread async uses.** `Ffi_WaitAny` is drained by `genffi-await`, a thread of
  its own, precisely so that a listener which awaits a future is merely slow rather than
  blocking the thread that has to notice the completion. Two drains, one job each.
- **An exception you throw is caught and reported to `System.err`.** It cannot reach the
  library, and it does not stop the drain thread.
- **Closing delivers what was already posted** and drops only what comes after — see
  [`close()`](#java) above. A post to an already-closed listener is dropped silently rather
  than reported, because a registration closing while the implementation is mid-emit is an
  ordinary race with nobody left to tell.

The arguments are collected **whether or not the listener is still registered**, because the
accessor is what releases the library's slot.

> `Enforced by:` `src/common/api.ts` (the tags), `src/common/validate.ts` (CB001–CB005),
> `src/common/exports.ts` (`upcall`), `src/go/cgo.ts` (`callbacksUtil`, `intfaceToProxy`,
> `callbackArgs`), `src/java/api.ts` (`generateCallback`, `scopedOverload`),
> `src/java/ffi.ts` (`callbacksRuntime`) · `src/go/__tests__/callback.test.ts`,
> `src/java/__tests__/api.test.ts`, `src/__tests__/go-build.test.ts` — which runs the queue
> under `-race` — and `src/__tests__/ffm-build.test.ts`, which is the only thing that
> delivers a callback to real Java through the real library. The two timing rules are pinned
> there and only there: that `close()` waits for the backlog, and that a `@scoped` async
> method releases on the future rather than on the call, so `join()` returning implies every
> callback has already been delivered.
