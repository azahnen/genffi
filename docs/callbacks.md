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

## 2. Fire-and-forget, or answering back

**A callback method returning `void` is fire-and-forget, and the library never waits for it.**
`postCallback` appends to a queue and returns, and the goroutine that called the listener
carries on. So a listener that takes a long time applies **back-pressure** — the queue grows,
and `Callback_Count` says so — but it cannot hold the library up, because nothing on the Go
side is waiting.

**`@throws` makes a method two-way instead: the library asks, and waits.**

```ts
/** @listener */
export interface Progress {
  onStep: (done: bigint, total: bigint) => void; // fire-and-forget

  /** @throws */
  mayReplace: (file: string) => boolean; // two-way — the library waits
}
```

```go
func (s *sync) Run(target string, progress api.Progress) {
    progress.OnStep(0, 100)

    ok, err := progress.MayReplace("a.bin")   // parks this goroutine until the caller answers
    if err != nil {
        return
    }
    if ok {
        …
    }
}
```

### `@throws` is the whole of the opt-in

There is no separate tag, because unlike the blocking that
[#81](../TODO.md) describes, this one is **visible in the signature**: a value came from
somewhere, and the generated `api.<Iface>` interface changes shape, so the Go implementation
has to be edited to consume it.

`@throws` rather than the return type alone, because the round trip fails in ways a
fire-and-forget post cannot — the registration may already be closed, the queue may have been
shut down, the caller's implementation may throw — and a method carrying a value has nothing to
report those with. Hence:

| You write                                   | Meaning                         |
| ------------------------------------------- | ------------------------------- |
| `=> void`                                   | fire-and-forget                 |
| `=> void` + `@throws`                       | two-way, an error and no value  |
| `=> T` + `@throws`, optionally `@optional`  | two-way, an answer and an error |
| `=> T` or `@optional` **without** `@throws` | `CB001`                         |
| a `@handle` or a `@fold` answer             | `CB006`                         |
| `Promise<T>`                                | `CB002`                         |

`CB006` is the direction: an answer travels _inwards_, so a `@handle` would be the caller
picking an index into the library's own table, and a `@fold` is a navigation chain rather than
a value.

### What it costs

The parked goroutine, and one shape that cannot resolve: **a two-way listener must not wait on
something that can only happen once the same listener has been called again.** Calling _back
into the library_ is fine and is supported deliberately — see [§6](#6-delivery-in-java), where
the second thread pool exists for exactly that.

An answer that never comes leaves the goroutine parked, with `Callback_Count` the only sign.
There is no timeout: a slow listener is back-pressure here as much as anywhere else, and
`Callback_Shutdown` releases every parked goroutine, so teardown is never the thing that hangs.

> It landed as the pure addition this section used to promise it would be: nothing in the ABI
> below changed, and a definitions file that asks no questions still generates exactly the
> wrapper it generated before — the answer machinery, `_Return` included, is emitted only when
> something declares `@throws`.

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

Plus one more per **two-way** method, which is where the answer goes back:

```c
void Progress_MayReplace_Return(long long inv, short value, const char *err);
```

Present per shape: `value` when the method returns one, a `size_t value_length` beside it when
that type is length-carrying, a `short ok` when the method is `@optional`, and `const char *err`
always — NULL for success, because [`@throws` is what makes a method two-way](#2-fire-and-forget-or-answering-back).

Two rules follow, and both matter more than the accessor's does, because a goroutine is parked
on them:

- The caller **MUST** call `_Return` exactly once for a two-way invocation — **including when
  it has no listener left to dispatch to.** A registration closed between the post and the
  dispatch is an ordinary race, but the parked goroutine is not: something has to arrive, and an
  error saying the listener is gone is the honest one. A second `_Return` **panics**.
- `_Args` does **not** complete a two-way invocation. `Callback_Count` keeps counting it and
  `Callback_Unregister` keeps waiting for it until the answer arrives, so the drain wait covers
  the whole round trip rather than its outbound leg alone.

`Callback_Shutdown` releases every goroutine parked on an answer, each reporting failure to its
implementation. It is the one thing that releases a caller that has stopped answering.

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

### An answer crosses the way an argument does

A two-way method's answer inverts every sentence above, and consistently: it travels **inwards**,
so it crosses under the mapping its own type has as a **parameter**, it is the _caller's_ memory,
and the library only borrows it for the duration of the `_Return` call. That is the same contract
a downcall argument has — _what you pass stays yours_ — so memory-ownership needs no new rule for
this direction either, only a new place it applies.

Which means `err` is yours to free too, and the library has copied whatever it needed before
`_Return` returns.

---

## 6. Delivery, in Java

The generated `Ffi` starts **one daemon thread** named `genffi-upcall` on the first
registration — so a consumer that never registers anything starts no thread, the same way a
synchronous binding starts no await pool. It blocks in `Callback_Next`, collects the
arguments, and calls your fire-and-forget listener methods **inline**.

What follows from that:

- **Fire-and-forget calls never overlap**, and arrive in the order the library made them.
- **A slow listener delays the ones behind it** and grows the library's queue. It cannot
  hold the library up, because the library is not waiting.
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

### A two-way method runs on `genffi-answer` instead

A second daemon pool, emitted only when the api declares a method that answers back. **This is
not an optimization — it is what makes the feature usable.**

A two-way callback parks a goroutine in the library until its `_Return` arrives, so whichever
thread runs your listener must not be the thread that has to deliver that answer. Run inline on
the drain thread, a listener whose body called back into the library would post an invocation
that only the drain thread could pick up, while the drain thread sat inside the downcall waiting
for it:

```
  inline (deadlock)                     on the pool (works)

  drain ──> listener                    drain ────> pool ──> listener
              └─> downcall                 │                   └─> downcall
                    └─> library parks      │                         └─> library parks
        ▲                    │             └──> picks the nested one up ──> pool ──> answers
        └── the only thread ─┘                                                  └─> unwinds
            that could deliver
```

So, concretely:

- **You may call into the library from a two-way listener.** That is the whole reason the pool
  is there, and `ffm-build.test.ts` pins it by doing exactly that.
- **The pool is cached and unbounded**, so no nesting depth defeats it, and daemon, so an
  unanswered callback never holds the JVM open.
- **"Calls never overlap" weakens to "in order per emitting goroutine."** A two-way listener's
  body can run alongside a fire-and-forget callback posted after it. Order within one emitting
  goroutine survives regardless, because the library is parked and cannot post that goroutine's
  next invocation until this one is answered — and two goroutines never had an order to promise.
- **Whatever you throw becomes the implementation's `error`**, carried as
  `Throwable.toString()` — the class name included, because a `NullPointerException`'s message
  is routinely null and "it failed but I cannot say what with" is the one answer worth never
  producing.
- **`_Return` is made on every path**, including when the registration was closed before the
  task ran. A goroutine is waiting, so an answer always arrives.

> `Enforced by:` `src/common/api.ts` (the tags, and `twoWay`), `src/common/validate.ts`
> (CB001–CB006), `src/common/exports.ts` (`upcall`, `ANSWER`), `src/go/cgo.ts`
> (`callbacksUtil`, `intfaceToProxy`, `callbackArgs`, `callbackReturn`), `src/java/api.ts`
> (`generateCallback`, `scopedOverload`), `src/java/ffi.ts` (`callbacksRuntime`,
> `answersRuntime`) · `src/go/__tests__/callback.test.ts`, `src/java/__tests__/api.test.ts`,
> `src/__tests__/go-build.test.ts` — which runs the queue under `-race`, both directions — and
> `src/__tests__/ffm-build.test.ts`, which is the only thing that delivers a callback to real
> Java through the real library. Three timing rules are pinned there and only there: that
> `close()` waits for the backlog; that a `@scoped` async method releases on the future rather
> than on the call, so `join()` returning implies every callback has already been delivered; and
> that a two-way listener may call back into the library, which is the assertion that would
> **hang** rather than fail if the answer pool were removed.
