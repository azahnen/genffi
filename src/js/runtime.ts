import type { ApiType } from "../common/api.ts";
import type { CExport, Exports } from "../common/exports.ts";
import { envName } from "./ffi.ts";

/**
 * `runtime.ts` and `worker.ts` — the threads a Node binding needs, and nothing a caller
 * touches directly.
 *
 * The main thread never blocks: every listener and every promise continuation runs there.
 * So whatever may block runs in a `worker_thread` that loads the same library, and posts
 * back only ids or plain results. Three kinds (see docs/design/node-binding.md):
 *
 * - **upcall** drains `Callback_Next`. Never ref'd: an open registration does not keep the
 *   process alive, as in Java.
 * - **await** drains `Ffi_WaitAny`. Ref'd while a future is pending.
 * - **call** runs one blocking downcall for the main thread. A cached pool, because a
 *   listener answering a call that is parked in a call worker may itself make one.
 *
 * Never koffi's `fn.async`: once a libuv pool thread has entered Go, the process does not
 * exit on macOS.
 */

const threads = (lib: string) => `
/**
 * Set ${envName("THREADS", lib)} to name the workers \`<prefix>-upcall\`, \`<prefix>-call-1\` and
 * so on, instead of \`genffi-…\`.
 */
const THREADS = process.env.${envName("THREADS", lib)} ?? "genffi";

// Compiled, this file and the worker are \`.js\`, and an extension inside a string is not
// rewritten the way one in an import is.
const WORKER = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);

const spawn = (kind: Kind, name: string): Worker =>
  new Worker(WORKER, { name: \`\${THREADS}-\${name}\`, workerData: { kind } });

/** A worker that waits in the library and posts what it finds. Unref'd until there is work in flight. */
const drain = <T>(kind: Kind, onMessage: (message: T) => void): Worker => {
  const worker = spawn(kind, kind);

  worker.on("message", onMessage);
  // After the listener, not before: attaching one refs the worker again.
  worker.unref();

  return worker;
};
`;

const futures = `
//=== FUTURES ===

const pending = new Map<number, () => void>();
let awaits: Worker | undefined;

/**
 * The promise for an operation \`_Start\` has begun. \`collect\` runs its \`_Await\` once the
 * library reports it done, so it never waits.
 *
 * Called in the same synchronous turn as \`_Start\`, so the drain's report cannot arrive
 * before the entry it is looked up by.
 */
export const future = <T>(id: number, collect: () => T): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    pending.set(id, () => {
      try {
        resolve(collect());
      } catch (error) {
        reject(error);
      }
    });

    awaits ??= drain("await", settle);
    awaits.ref();
  });

const settle = (id: number): void => {
  const collect = pending.get(id);
  pending.delete(id);
  collect?.();

  if (pending.size === 0) {
    awaits?.unref();
  }
};
`;

const calls = `
//=== CALLS ===

type Blocking = typeof ffi.blocking;

const idle: Worker[] = [];
let workers = 0;

/**
 * Runs a blocking downcall on a call worker and resolves with its result. A busy worker is
 * never handed a second call — the call it is parked in may be waiting for this one.
 */
export const call = <K extends keyof Blocking>(
  name: K,
  ...args: Parameters<Blocking[K]>
): Promise<ReturnType<Blocking[K]>> =>
  new Promise((resolve, reject) => {
    const worker = idle.pop() ?? spawn("call", \`call-\${++workers}\`);

    worker.ref();
    worker.once("message", (result: CallResult) => {
      worker.unref();
      idle.push(worker);

      if (result.ok) {
        resolve(result.value as ReturnType<Blocking[K]>);
      } else {
        reject(result.ffi ? new ffi.FfiError(result.message) : new Error(result.message));
      }
    });
    worker.postMessage({ name, args } satisfies Call);
  });
`;

/** One `case` of the dispatch switch: collect, then deliver or answer. */
const dispatchCase = (args: CExport, answer: CExport | undefined): string => {
  const { iface, func } = args;
  const target = `listener<api.${iface}>(target)`;
  const invoke = `${func.name}(...args)`;

  if (!answer) {
    return `    case ${args.upcall?.ordinal}: {
      const args = ffi.${args.symbol}(inv);
      deliver("${iface}.${func.name}", () => (target as api.${iface} | undefined)?.${invoke});
      return;
    }`;
  }

  const value = func.returnType !== "void";
  const optional = func.returnOptional;

  const [reply, fail] = value
    ? optional
      ? [
          `(value) => ffi.${answer.symbol}(inv, value, value !== undefined, null)`,
          `(err) => ffi.${answer.symbol}(inv, undefined, false, err)`,
        ]
      : [
          `(value) => ffi.${answer.symbol}(inv, value, null)`,
          `(err) => ffi.${answer.symbol}(inv, undefined, err)`,
        ]
    : optional
      ? [
          `(ok) => ffi.${answer.symbol}(inv, ok, null)`,
          `(err) => ffi.${answer.symbol}(inv, false, err)`,
        ]
      : [
          `() => ffi.${answer.symbol}(inv, null)`,
          `(err) => ffi.${answer.symbol}(inv, err)`,
        ];

  return `    case ${args.upcall?.ordinal}: {
      const args = ffi.${args.symbol}(inv);
      answer(
        () => ${target}.${invoke},
        ${reply},
        ${fail},
      );
      return;
    }`;
};

const DELIVER = `
/** A fire-and-forget callback: nothing can reach the library, so a failure is a warning. */
const deliver = (name: string, run: () => unknown): void => {
  const warn = (error: unknown) =>
    process.emitWarning(\`genffi: listener \${name} threw: \${messageOf(error)}\`);

  try {
    const result = run();

    if (result instanceof Promise) {
      result.catch(warn);
    }
  } catch (error) {
    warn(error);
  }
};

`;

const ANSWER = `
/**
 * A two-way callback. Not awaited: the next invocation is delivered while this one is still
 * being answered, or a listener that awaits a call needing a second answer would deadlock.
 */
const answer = <T>(
  ask: () => T | PromiseLike<T>,
  reply: (value: T) => void,
  fail: (err: string) => void,
): void => {
  Promise.resolve()
    .then(ask)
    .then(reply)
    .catch((error: unknown) => fail(messageOf(error)));
};

/** A registration closed between the post and this dispatch still owes the parked goroutine an answer. */
const listener = <L>(target: unknown): L => {
  if (target === undefined) {
    throw new Error("the listener was unregistered before this callback could be answered");
  }

  return target as L;
};

`;

const listeners = (exports: Exports) => {
  const upcalls = exports.exports.filter((e) => e.upcall?.phase === "args");
  const answers = exports.exports.filter((e) => e.upcall?.phase === "return");
  const twoWay = answers.length > 0;
  const oneWay = upcalls.length > answers.length;

  const cases = upcalls
    .map((e) =>
      dispatchCase(
        e,
        answers.find((a) => a.upcall?.ordinal === e.upcall?.ordinal),
      ),
    )
    .join("\n");

  return `
//=== LISTENERS ===

/**
 * How long \`close()\` waits for the library to report a listener's backlog collected. Generous,
 * because reaching it means the main thread is not getting to the deliveries at all.
 */
const DRAIN_MS = 2000;

const listeners = new Map<number, unknown>();
let upcalls: Worker | undefined;

/** A live registration of a listener. Pass it wherever the api takes one. */
export class Registration<L> implements AsyncDisposable {
  // Never assigned: it only makes a registration of one listener type unassignable to another.
  declare private readonly listener: L;

  readonly #id: number;
  #closing: Promise<void> | undefined;

  constructor(id: number) {
    this.#id = id;
  }

  get [nativeId](): number {
    return this.#id;
  }

  /**
   * Stops delivery, and resolves once everything the library had already posted has been
   * delivered. Idempotent. Asynchronous because the backlog is delivered on this thread,
   * which therefore must not wait for it.
   */
  close(): Promise<void> {
    this.#closing ??= call("Callback_Unregister", this.#id, DRAIN_MS).then((drained) => {
      listeners.delete(this.#id);

      if (drained === 0) {
        process.emitWarning(
          \`genffi: listener \${this.#id} still had callbacks pending after \${DRAIN_MS}ms; they will not be delivered\`,
        );
      }
    });

    return this.#closing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

export const register = <L>(implementation: L): Registration<L> => {
  const id = ffi.Callback_Register();

  listeners.set(id, implementation);
  upcalls ??= drain("upcall", dispatch);

  return new Registration<L>(id);
};

/**
 * Registers each listener, makes the call, and releases the registrations once the call has
 * settled — which waits for every callback it caused. What a \`@scoped\` overload is.
 */
export const scoped = async <T>(
  registrations: Registration<unknown>[],
  run: () => T | Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } finally {
    await Promise.all(registrations.map((registration) => registration.close()));
  }
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

${oneWay ? DELIVER : ""}${twoWay ? ANSWER : ""}const dispatch = ({ inv, listener: id, method }: ffi.Upcall): void => {
  // Before collecting: once the last argument is collected the library may report the
  // listener drained, and \`close()\` removes it.
  const target = listeners.get(id);

  switch (method) {
${cases}
    default:
      throw new Error(\`genffi: unknown callback method ordinal \${method}\`);
  }
};
`;
};

export const generateNodeRuntime = (
  api: ApiType,
  exports: Exports,
  lib: string,
): string => {
  const async = api.interfaces.some((i) => i.functions.some((f) => f.async));
  const hasCallbacks = api.interfaces.some((i) => i.callback);
  const workers = async || hasCallbacks;

  const imports = [
    ...(workers ? [`import { Worker } from "node:worker_threads";`, ""] : []),
    ...(hasCallbacks ? [`import type * as api from "./api.ts";`] : []),
    ...(hasCallbacks ? [`import * as ffi from "./ffi.ts";`] : []),
    ...(workers
      ? [
          `import type { ${hasCallbacks ? "Call, CallResult, " : ""}Kind } from "./worker.ts";`,
        ]
      : []),
  ];

  return `${imports.length > 0 ? `${imports.join("\n")}\n\n` : ""}/** The \`int64\` a handle or a registration crosses as. A symbol, so it stays off the public surface. */
export const nativeId = Symbol("genffi.nativeId");

export const closed = (what: string): Error => new Error(\`\${what} is closed\`);

export const maybe = <T, R>(value: T | undefined, wrap: (value: T) => R): R | undefined =>
  value === undefined ? undefined : wrap(value);
${workers ? threads(lib) : ""}${async ? futures : ""}${hasCallbacks ? calls : ""}${hasCallbacks ? listeners(exports) : ""}`;
};

export const generateNodeWorker = (api: ApiType): string => {
  const async = api.interfaces.some((i) => i.functions.some((f) => f.async));
  const hasCallbacks = api.interfaces.some((i) => i.callback);

  const cases = [
    ...(hasCallbacks
      ? [
          `  case "upcall":
    drain(() => ffi.Callback_Next(WAIT_MS));
    break;`,
        ]
      : []),
    ...(async
      ? [
          `  case "await":
    drain(() => ffi.Ffi_WaitAny(WAIT_MS) || undefined);
    break;`,
        ]
      : []),
    ...(hasCallbacks
      ? [
          `  case "call":
    port.on("message", (call: Call) => port.postMessage(run(call)));
    break;`,
        ]
      : []),
  ];

  return `import { parentPort, workerData } from "node:worker_threads";

import * as ffi from "./ffi.ts";

/** The binding's own worker: loads the library and waits in it, so the main thread never does. */

export type Kind = ${[hasCallbacks && `"upcall"`, async && `"await"`, hasCallbacks && `"call"`].filter(Boolean).join(" | ")};
${
  hasCallbacks
    ? `
export type Call = { name: keyof typeof ffi.blocking; args: unknown[] };

export type CallResult = { ok: true; value: unknown } | { ok: false; message: string; ffi: boolean };
`
    : ""
}
/**
 * Not a polling interval: each wait returns the moment there is work. It bounds how long a
 * terminating worker can sit in native code.
 */
const WAIT_MS = 250;

const port = parentPort;

if (!port) {
  throw new Error("worker.ts runs as a worker_thread of the binding, not on its own");
}

const drain = (next: () => unknown): void => {
  const loop = () => {
    const found = next();

    if (found !== undefined) {
      port.postMessage(found);
    }

    setImmediate(loop);
  };

  loop();
};
${
  hasCallbacks
    ? `
const run = ({ name, args }: Call): CallResult => {
  try {
    return { ok: true, value: (ffi.blocking[name] as (...args: unknown[]) => unknown)(...args) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      ffi: error instanceof ffi.FfiError,
    };
  }
};
`
    : ""
}
switch ((workerData as { kind: Kind }).kind) {
${cases.join("\n")}
}
`;
};
