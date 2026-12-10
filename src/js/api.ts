import type {
  ApiType,
  FunctionType,
  InterfaceType,
  StructType,
  VarType,
} from "../common/api.ts";
import { twoWay } from "../common/api.ts";
import {
  type CExport,
  type ExportParam,
  type Exports,
  exportsOf,
  type FoldChain,
} from "../common/exports.ts";
import { generated } from "../common/generated.ts";
import type { File, Result } from "../common/io.ts";
import { firstLetterToLowerCase } from "../common/schema.ts";
import type { Definition } from "typescript-json-schema";
import { generateNodeFfi } from "./ffi.ts";
import { nodeLang, type NodeLang } from "./lang.ts";
import { generateNodeRuntime, generateNodeWorker } from "./runtime.ts";
import { bigintShapes } from "./shapes.ts";

/**
 * The `GenApi`-driven Node target: a TypeScript binding to the shared library the CGo
 * wrapper becomes, bound with koffi. The counterpart of `src/java/api.ts`, and shaped the
 * same way — a `@singleton` is a class of static methods, a `@handle` a class wrapping its
 * index, a `@fold` a class holding the chain — with two differences Node forces:
 *
 * - A downcall that takes a listener with a two-way method returns a `Promise` and runs on a
 *   call worker. Made on the main thread it would block the one thread that can answer.
 * - Closing a registration is asynchronous, so a `@scoped` overload returns a `Promise` too.
 *
 * Erasable TypeScript only — no `enum`, no `namespace`, no parameter properties — so Node
 * runs the files as they are, and `tsc` compiles them for a published package.
 *
 * See docs/design/node-binding.md.
 */

const toFile = (path: string, content: string): File => ({
  path,
  content: generated(content),
});

const ID = "runtime$.nativeId";

//=== value types ===

const generateEnum = (e: StructType): string => `
/** Crosses as its ordinal, the declaration index: append only. */
export const ${e.name} = Object.freeze({
${e.properties.map((p, i) => `  ${p.name}: ${i},`).join("\n")}
} as const);
export type ${e.name} = (typeof ${e.name})[keyof typeof ${e.name}];
`;

const generateStruct = (s: StructType, lang: NodeLang): string => `
export type ${s.name} = {
${s.properties.map((p) => `  ${p.name}: ${lang.type(p.type)};`).join("\n")}
};
`;

//=== methods ===

/** Whether a downcall has to leave the main thread: see the file comment. */
const blocks = (api: ApiType, f: FunctionType): boolean =>
  !f.async &&
  f.params.some((p) =>
    api.interfaces.some(
      (i) => i.callback && i.name === p.type && i.functions.some(twoWay),
    ),
  );

const valueType = (lang: NodeLang, f: FunctionType): string => {
  if (f.returnType === "void") {
    return f.returnOptional ? "boolean" : "void";
  }

  const type = lang.type(f.returnType);

  return f.returnOptional ? `${type} | undefined` : type;
};

const returnTypeOf = (api: ApiType, lang: NodeLang, f: FunctionType): string =>
  f.async || blocks(api, f)
    ? `Promise<${valueType(lang, f)}>`
    : valueType(lang, f);

/** A raw result as the caller sees it: a handle index becomes its class. */
const wrap = (lang: NodeLang, f: FunctionType, expr: string): string => {
  if (!lang.isHandle(f.returnType)) {
    return expr;
  }

  return f.returnOptional
    ? `runtime$.maybe(${expr}, (handle$) => new ${f.returnType}(handle$))`
    : `new ${f.returnType}(${expr})`;
};

/** Where each inbound export parameter's value comes from, in the class being emitted. */
type Source = (p: ExportParam, index: number) => string;

const argument = (lang: NodeLang, { name, type }: VarType): string =>
  lang.isHandle(type) || lang.isCallback(type) ? `${name}[${ID}]` : name;

const argsOf = (e: CExport, source: Source): string =>
  e.params
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => ["handle", "future", "value"].includes(p.kind))
    .map(({ p, i }) => source(p, i))
    .join(", ");

const declaredParams = (f: FunctionType, lang: NodeLang): string =>
  f.params.map((p) => `${p.name}: ${lang.type(p.type)}`).join(", ");

const body = (
  api: ApiType,
  lang: NodeLang,
  e: CExport,
  await_: CExport | undefined,
  source: Source,
): string[] => {
  const f = e.func;

  if (await_) {
    return [
      `const future$ = ffi$.${e.symbol}(${argsOf(e, source)});`,
      "",
      `return runtime$.future(future$, () => ${wrap(lang, f, `ffi$.${await_.symbol}(future$)`)});`,
    ];
  }

  if (blocks(api, f)) {
    const args = argsOf(e, source);
    const called = `runtime$.call("${e.symbol}"${args ? `, ${args}` : ""})`;

    return [
      `return ${
        lang.isHandle(f.returnType)
          ? `${called}.then((ret$) => ${wrap(lang, f, "ret$")})`
          : called
      };`,
    ];
  }

  const call = `ffi$.${e.symbol}(${argsOf(e, source)})`;

  return e.returns.kind === "void" && !f.returnOptional
    ? [`${call};`]
    : [`return ${wrap(lang, f, call)};`];
};

const indent = (lines: string[], by: string): string =>
  lines.map((l) => (l ? `${by}${l}` : "")).join("\n");

/**
 * A method, and — for a `@scoped` one taking listeners — the overload that takes the
 * listener implementations themselves, registers them, and releases them once the call has
 * settled and every callback it caused has been delivered.
 */
const method = (
  api: ApiType,
  lang: NodeLang,
  e: CExport,
  await_: CExport | undefined,
  source: Source,
  modifier: string,
  self: string,
): string => {
  const f = e.func;
  const returns = returnTypeOf(api, lang, f);
  const lines = body(api, lang, e, await_, source);
  const listeners = f.params.filter((p) => lang.isCallback(p.type));

  if (!f.scoped || listeners.length === 0) {
    return `
  ${modifier}${f.name}(${declaredParams(f, lang)}): ${returns} {
${indent(lines, "    ")}
  }
`;
  }

  const scopedReturns = returns.startsWith("Promise<")
    ? returns
    : `Promise<${returns}>`;

  const implementations = f.params
    .map(
      (p) =>
        `${p.name}: ${lang.isCallback(p.type) ? p.type : lang.type(p.type)}`,
    )
    .join(", ");

  const either = f.params
    .map(
      (p) =>
        `${p.name}: ${lang.isCallback(p.type) ? `${lang.type(p.type)} | ${p.type}` : lang.type(p.type)}`,
    )
    .join(", ");

  const registered = listeners
    .map((p) => `${p.name} instanceof Registration`)
    .join(" && ");

  // Falls through to the registering branch otherwise, which would call it a second time.
  const direct = lines[lines.length - 1].startsWith("return")
    ? lines
    : [...lines, "return;"];

  const registrations = listeners.map(
    (p) =>
      `const ${p.name}$ = ${p.type}.register(${p.name}${listeners.length > 1 ? ` as ${p.type}` : ""});`,
  );

  const again = f.params
    .map((p) => (lang.isCallback(p.type) ? `${p.name}$` : p.name))
    .join(", ");

  return `
  ${modifier}${f.name}(${declaredParams(f, lang)}): ${returns};
  /** Registers the listener${listeners.length > 1 ? "s" : ""} for this call and releases ${listeners.length > 1 ? "them" : "it"} once every callback it caused has been delivered. */
  ${modifier}${f.name}(${implementations}): ${scopedReturns};
  ${modifier}${f.name}(${either}): ${returns === scopedReturns ? returns : `${returns} | ${scopedReturns}`} {
    if (${registered}) {
${indent(direct, "      ")}
    }

${indent(registrations, "    ")}

    return runtime$.scoped([${listeners.map((p) => `${p.name}$`).join(", ")}], () => ${self}.${f.name}(${again}));
  }
`;
};

/**
 * The methods of one class. An async method's `_Await` is folded into its `_Start`, and a
 * closer is the handle's own `close()` rather than a method of the class declaring it.
 */
const methodsOf = (
  api: ApiType,
  lang: NodeLang,
  mine: CExport[],
  source: Source,
  modifier: string,
  self: string,
): string =>
  mine
    .filter((e) => e.phase !== "await")
    .map((e) =>
      method(
        api,
        lang,
        e,
        e.phase === "start"
          ? mine.find((a) => a.phase === "await" && a.func.name === e.func.name)
          : undefined,
        source,
        modifier,
        self,
      ),
    )
    .join("");

//=== chain plumbing ===

const chainField = (p: ExportParam): string =>
  p.kind === "handle"
    ? firstLetterToLowerCase(p.of)
    : (p as { v: VarType }).v.name;

const chainType = (lang: NodeLang, p: ExportParam): string =>
  p.kind === "handle" ? p.of : lang.type((p as { v: VarType }).v.type);

/** The `@fold` factories an interface owns. They make no native call. */
const producers = (
  i: InterfaceType,
  lang: NodeLang,
  folds: Record<string, FoldChain>,
  modifier: string,
  self: (p: ExportParam) => string,
): string =>
  Object.entries(folds)
    .filter(([, chain]) => chain.producer === i.name)
    .map(([type, chain]) => {
      const f = i.functions.find(
        (fn) => fn.name === chain.method,
      ) as FunctionType;
      const own = chain.params.slice(0, chain.params.length - f.params.length);
      const args = [...own.map(self), ...f.params.map((p) => p.name)];

      return `
  /** Cheap: a \`@fold\` holds its chain and makes no native call of its own. */
  ${modifier}${f.name}(${declaredParams(f, lang)}): ${type} {
    return new ${type}(${args.join(", ")});
  }
`;
    })
    .join("");

//=== classes ===

const generateSingleton = (
  api: ApiType,
  i: InterfaceType,
  lang: NodeLang,
  { exports, folds }: Exports,
): string => {
  const mine = exports.filter((e) => e.iface === i.name && !e.closes);
  const source: Source = (p) =>
    p.kind === "value" ? argument(lang, p.v) : "0";

  return `
/** A \`@singleton\`: one instance for the process, made by \`InitLibrary\` when this module loads. */
export class ${i.name} {
  private constructor() {}
${methodsOf(api, lang, mine, source, "static ", i.name)}${producers(i, lang, folds, "static ", () => "0")}}
`;
};

const generateHandle = (
  api: ApiType,
  i: InterfaceType,
  lang: NodeLang,
  { exports, folds }: Exports,
): string => {
  const mine = exports.filter((e) => e.iface === i.name && !e.closes);
  const closer = exports.find((e) => e.closes === i.name);
  const source: Source = (p) =>
    p.kind === "value" ? argument(lang, p.v) : `this[${ID}]`;

  const guard = closer
    ? `
    if (this.#closed) {
      throw runtime$.closed("${i.name}");
    }
`
    : "";

  const close = closer
    ? `
  /** Releases the slot the library holds this object in. Idempotent. */
  close(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    ffi$.${closer.symbol}(this.#handle);
  }

  [Symbol.dispose](): void {
    this.close();
  }
`
    : "";

  return `
/**
 * A \`@handle\`: an object the library owns, reached through the index it crosses as.${
   closer
     ? "\n * Using it after `close()` throws here rather than reaching a released slot."
     : "\n * The api declares no closer for it, so its slot is never released."
 }
 */
export class ${i.name}${closer ? " implements Disposable" : ""} {
  readonly #handle: number;${closer ? "\n  #closed = false;" : ""}

  constructor(handle: number) {
    this.#handle = handle;
  }

  get [${ID}](): number {${guard}
    return this.#handle;
  }
${methodsOf(api, lang, mine, source, "", "this")}${producers(i, lang, folds, "", (p) => (p.kind === "handle" ? "this" : `this.#${chainField(p)}`))}${close}}
`;
};

const generateFold = (
  api: ApiType,
  i: InterfaceType,
  lang: NodeLang,
  { exports, folds }: Exports,
): string => {
  const chain = folds[i.name]?.params ?? [];
  const mine = exports.filter((e) => e.iface === i.name && !e.closes);

  const source: Source = (p, index) => {
    if (index < chain.length) {
      const link = chain[index];

      return link.kind === "handle"
        ? `this.#${chainField(link)}[${ID}]`
        : `this.#${chainField(link)}`;
    }

    return p.kind === "value" ? argument(lang, p.v) : "0";
  };

  const fields = chain.map((p) => ({
    name: chainField(p),
    type: chainType(lang, p),
  }));

  return `
/** A \`@fold\`: holds the navigation chain and replays it from the root on every call. Free to make and to drop. */
export class ${i.name} {
${fields.map((f) => `  readonly #${f.name}: ${f.type};`).join("\n")}

  constructor(${fields.map((f) => `${f.name}: ${f.type}`).join(", ")}) {
${fields.map((f) => `    this.#${f.name} = ${f.name};`).join("\n")}
  }
${methodsOf(api, lang, mine, source, "", "this")}${producers(i, lang, folds, "", (p) => `this.#${chainField(p)}`)}}
`;
};

const callbackReturnType = (lang: NodeLang, f: FunctionType): string => {
  if (!twoWay(f)) {
    return "void";
  }

  const value = valueType(lang, f);

  return `${value} | Promise<${value}>`;
};

const generateListener = (i: InterfaceType, lang: NodeLang): string => {
  const methods = i.functions
    .map(
      (f) =>
        `  ${f.name}(${declaredParams(f, lang)}): ${callbackReturnType(lang, f)};`,
    )
    .join("\n");

  return `
/**
 * A \`@listener\`: you implement it, the library calls it, always on the main thread.
 * A method returning \`void\` is fire-and-forget; one that answers back may return a promise,
 * and may call into the library while it is being answered.
 */
export interface ${i.name} {
${methods}
}

export const ${i.name} = Object.freeze({
  register: (implementation: ${i.name}): Registration<${i.name}> => runtime$.register(implementation),
});
`;
};

//=== entry point ===

export const generateNodeApi = (
  name: string,
  api: ApiType,
  lib: string,
  /**
   * The specifier the binding imports `GenModel` from — the definitions file, relative to
   * the binding. Required when the api names a model type.
   */
  modelImport?: string,
  /** The model schema's `definitions`, which say where a model type holds a `bigint`. */
  definitions: { [ns: string]: { [name: string]: Definition } } = {},
): Result => {
  const shapes = bigintShapes(definitions);
  const lang = nodeLang(api, lib, shapes);
  const exports = exportsOf(api);
  const models = (api.models ?? []).length > 0;

  if (models && !modelImport) {
    throw new Error(
      "the api names GenModel types, so the binding needs the specifier to import them from",
    );
  }
  const async = api.interfaces.some((i) => i.functions.some((f) => f.async));
  const callbacks = api.interfaces.some((i) => i.callback);

  const blocking = [
    ...(callbacks ? ["Callback_Unregister"] : []),
    ...exports.exports
      .filter((e) => !e.upcall && !e.phase && blocks(api, e.func))
      .map((e) => e.symbol),
  ];

  const declarations = [
    ...api.enums.map(generateEnum),
    ...api.structs.map((s) => generateStruct(s, lang)),
    ...api.interfaces.map((i) =>
      i.callback
        ? generateListener(i, lang)
        : i.handle
          ? generateHandle(api, i, lang, exports)
          : i.fold
            ? generateFold(api, i, lang, exports)
            : generateSingleton(api, i, lang, exports),
    ),
  ];

  const imports = [
    ...(callbacks ? [`import { Registration } from "./runtime.ts";`] : []),
    `import * as ffi$ from "./ffi.ts";`,
    ...(declarations.some((d) => d.includes("runtime$."))
      ? [`import * as runtime$ from "./runtime.ts";`]
      : []),
    ...(models ? [`import type { GenModel } from "${modelImport}";`] : []),
  ];

  const exported = [
    `export { FfiError } from "./ffi.ts";`,
    ...(callbacks ? ["export { Registration };"] : []),
  ];

  const binding = `${imports.join("\n")}

${exported.join("\n")}

/**
 * The binding to the \`${lib}\` shared library, generated from the same \`GenApi\` as the CGo
 * wrapper it calls. See docs/guide/node-binding.md.
 */

// Here rather than in ffi.ts, which every worker loads too: the library is initialized once.
ffi$.InitLibrary();
${declarations.join("")}`;

  return {
    name,
    files: [
      toFile("api.ts", binding),
      toFile(
        "ffi.ts",
        generateNodeFfi(
          api,
          exports,
          lang,
          lib,
          models ? modelImport : undefined,
          blocking,
          shapes,
        ),
      ),
      toFile("runtime.ts", generateNodeRuntime(api, exports, lib)),
      ...(async || callbacks
        ? [toFile("worker.ts", generateNodeWorker(api))]
        : []),
    ],
  };
};
