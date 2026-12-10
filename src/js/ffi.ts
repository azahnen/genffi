import type { ApiType, StructType, Type, VarType } from "../common/api.ts";
import type { CExport, ExportParam, Exports } from "../common/exports.ts";
import { needsLength } from "../common/lang.ts";
import { type NodeLang, pointerTo, registrationOrder } from "./lang.ts";
import type { Shape } from "./shapes.ts";

/**
 * `ffi.ts` — the koffi layer: the library, the struct types, one prototype per C export and
 * one **raw** function per export that marshals, calls and releases.
 *
 * Raw means the boundary's own vocabulary: a handle or a listener is still its `int64`, and
 * nothing here knows about classes, workers or promises. That is what lets one file serve
 * the main thread and every worker — a call worker runs a raw function and posts its result
 * back, which only works because the result is plain data.
 *
 * Every local a raw function introduces, and every helper it calls, ends in `$`, so no
 * parameter name from the definitions file can shadow one.
 */

/** The environment variable a name is read from: `GENFFI_LIBRARY_<LIB>`. */
export const envName = (what: string, lib: string): string =>
  `GENFFI_${what}_${lib.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

const declaration = (name: string, c: string): string =>
  c.endsWith("*") ? `${c}${name}` : `${c} ${name}`;

/** A raw function's name for each inbound export parameter, in order. */
const rawNames = (e: CExport): string[] => {
  const taken = new Map<string, number>();

  return e.params
    .filter((p) => ["handle", "future", "inv", "value"].includes(p.kind))
    .map((p) => {
      const base = p.kind === "value" ? p.v.name : p.kind;
      const seen = taken.get(base) ?? 0;
      taken.set(base, seen + 1);

      return seen === 0 ? base : `${base}${seen + 1}`;
    });
};

const cParams = (lang: NodeLang, p: ExportParam): string[] => {
  switch (p.kind) {
    case "handle":
      return ["int64_t handle"];
    case "future":
      return ["int64_t future"];
    case "inv":
      return ["int64_t inv"];
    case "value":
      return [
        declaration(p.v.name, lang.cIn(p.v.type)),
        ...(needsLength(p.v.type) ? [`size_t ${p.v.name}_length`] : []),
      ];
    case "clen":
      return ["_Out_ size_t *clen"];
    case "cok":
      return ["_Out_ int16_t *cok"];
    case "cerr":
      return ["_Out_ void **cerr"];
    case "out":
      return [
        `_Out_ ${declaration(p.v.name, pointerTo(lang.cOut(p.v.type)))}`,
        ...(needsLength(p.v.type) ? [`_Out_ size_t *${p.v.name}_length`] : []),
      ];
    case "rok":
      return ["int16_t ok"];
    case "rerr":
      return ["const char *err"];
  }
};

const cReturn = (lang: NodeLang, e: CExport): string =>
  e.returns.kind === "void"
    ? "void"
    : e.returns.kind === "value"
      ? lang.cOut(e.returns.type)
      : "int64_t";

/** The C prototype koffi parses, which reads like the line in the generated header. */
export const prototype = (lang: NodeLang, e: CExport): string =>
  `${declaration(e.symbol, cReturn(lang, e))}(${e.params.flatMap((p) => cParams(lang, p)).join(", ") || "void"})`;

//=== values in ===

/** Element names in helper identifiers: `array$String`, `array$Item`. */
const elemName = (t: Type): string => t.charAt(0).toUpperCase() + t.slice(1);

/** What a value in `expr` is handed to koffi as. koffi copies it for the call. */
const toC = (lang: NodeLang, type: Type, expr: string): string => {
  if (type === "boolean") {
    return `${expr} ? 1 : 0`;
  }
  if (lang.isStruct(type)) {
    return `${type}$write(${expr})`;
  }
  if (lang.isArray(type)) {
    const elem = lang.elem(type);

    if (elem === "boolean") {
      return `${expr}.map((v$) => (v$ ? 1 : 0))`;
    }
    if (lang.isStruct(elem)) {
      return `${expr}.map(${elem}$write)`;
    }
  }

  return expr;
};

/**
 * A named top-level declaration that is emitted only when something emitted mentions it, so
 * a consumer compiling with `noUnusedLocals` gets no error from code genffi wrote.
 */
type Chunk = { name: string; code: string };

const mentions = (text: string, name: string): boolean =>
  new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(text);

/** The chunks `root` needs, directly or through each other, in their declared order. */
const needed = (chunks: Chunk[], root: string): string[] => {
  const included = new Set<string>();
  let text = root;
  let grew = true;

  while (grew) {
    grew = false;

    for (const chunk of chunks) {
      if (!included.has(chunk.name) && mentions(text, chunk.name)) {
        included.add(chunk.name);
        text += chunk.code;
        grew = true;
      }
    }
  }

  return chunks.filter((c) => included.has(c.name)).map((c) => c.code);
};

const structWrite = (lang: NodeLang, s: StructType): Chunk => {
  const fields = s.properties.flatMap((p) => [
    `  ${p.name}: ${toC(lang, p.type, `value.${p.name}`)},`,
    ...(needsLength(p.type)
      ? [`  ${p.name}_length: value.${p.name}.length,`]
      : []),
  ]);

  return {
    name: `${s.name}$write`,
    code: `const ${s.name}$write = (value: api.${s.name}) => ({
${fields.join("\n")}
});`,
  };
};

//=== values out ===

/**
 * A value the library allocated, read without releasing it — for a field of a struct, whose
 * own freer releases everything it holds.
 */
const fromC = (
  lang: NodeLang,
  type: Type,
  expr: string,
  len?: string,
): string => {
  if (lang.isArray(type)) {
    return `array$${elemName(lang.elem(type))}(${expr}, ${len})`;
  }
  if (type === "string") {
    return `string$(${expr})`;
  }
  if (type === "Uint8Array") {
    return `bytes$(${expr}, ${len})`;
  }
  if (type === "boolean") {
    return `${expr} !== 0`;
  }
  if (type === "bigint") {
    return `BigInt(${expr})`;
  }
  if (lang.isStruct(type)) {
    return `${type}$read(${expr})`;
  }

  return expr;
};

/** The same, for a value the caller owns: read, then released. */
const takeC = (
  lang: NodeLang,
  type: Type,
  expr: string,
  len?: string,
): string => {
  if (lang.isArray(type)) {
    return `takeArray$${elemName(lang.elem(type))}(${expr}, ${len})`;
  }
  if (type === "string") {
    return `takeString$(${expr})`;
  }
  if (type === "Uint8Array") {
    return `takeBytes$(${expr}, ${len})`;
  }
  if (lang.isModel(type)) {
    const shape = lang.bigintShape(type);

    return `takeJson$(${expr}, ${len}${shape ? `, shapes$["${shape}"]` : ""}) as ${lang.raw(type)}`;
  }
  if (lang.isStruct(type)) {
    return `${type}$take(${expr})`;
  }

  return fromC(lang, type, expr, len);
};

/** Releases what a call returned without reading it — the absent and the failed paths. */
const releaseC = (
  lang: NodeLang,
  type: Type,
  expr: string,
  len: string,
): string[] => {
  if (lang.isArray(type)) {
    return [`freeArray$${elemName(lang.elem(type))}(${expr}, ${len});`];
  }
  if (type === "string") {
    return [`FreeString$(${expr});`];
  }
  if (type === "Uint8Array" || lang.isModel(type)) {
    return [`FreeBytes$(${expr});`];
  }
  if (lang.isStruct(type)) {
    return [`Free${type}$(${expr});`];
  }

  return [];
};

const structRead = (lang: NodeLang, s: StructType): Chunk[] => {
  const fields = s.properties.map(
    (p) =>
      `  ${p.name}: ${fromC(lang, p.type, `c.${p.name}`, needsLength(p.type) ? `Number(c.${p.name}_length)` : undefined)},`,
  );

  return [
    {
      name: `${s.name}$read`,
      code: `const ${s.name}$read = (c: Native$): api.${s.name} => ({
${fields.join("\n")}
});`,
    },
    {
      name: `${s.name}$take`,
      code: `const ${s.name}$take = (c: Native$): api.${s.name} => {
  try {
    return ${s.name}$read(c);
  } finally {
    Free${s.name}$(c);
  }
};`,
    },
  ];
};

const structTypes = (lang: NodeLang, s: StructType): string => {
  const field = (p: VarType, direction: "in" | "out") => [
    `  ${p.name}: "${direction === "in" ? lang.cIn(p.type) : lang.cOut(p.type)}",`,
    ...(needsLength(p.type) ? [`  ${p.name}_length: "size_t",`] : []),
  ];

  return `koffi.struct("${lang.struct(s.name, "in")}", {
${s.properties.flatMap((p) => field(p, "in")).join("\n")}
});
koffi.struct("${lang.struct(s.name, "out")}", {
${s.properties.flatMap((p) => field(p, "out")).join("\n")}
});`;
};

/** The element type of a C array as koffi decodes it, and how one element becomes JS. */
const arrayWalks = (lang: NodeLang, elem: Type): Chunk[] => {
  const name = elemName(elem);
  const c = lang.cOut(elem);
  const read =
    elem === "string"
      ? ".map(string$)"
      : elem === "boolean"
        ? ".map((v$) => v$ !== 0)"
        : elem === "bigint"
          ? ".map((v$) => BigInt(v$))"
          : lang.isStruct(elem)
            ? `.map(${elem}$read)`
            : "";

  const freeElement =
    elem === "string"
      ? "FreeString$"
      : lang.isStruct(elem)
        ? `Free${elem}$`
        : undefined;

  return [
    {
      name: `array$${name}`,
      code: `const array$${name} = (p: Native$, n: number): ${lang.raw(elem)}[] =>
  elements$(p, n, "${c}")${read};`,
    },
    {
      name: `freeArray$${name}`,
      code: `const freeArray$${name} = (p: Native$, ${freeElement ? "n" : "_n"}: number): void => {${
        freeElement
          ? `
  for (const element$ of elements$(p, n, "${c}")) {
    ${freeElement}(element$);
  }`
          : ""
      }
  FreeArray$(p);
};`,
    },
    {
      name: `takeArray$${name}`,
      code: `const takeArray$${name} = (p: Native$, n: number): ${lang.raw(elem)}[] => {
  try {
    return array$${name}(p, n);
  } finally {
    freeArray$${name}(p, n);
  }
};`,
    },
  ];
};

/** Every array element type that crosses, in any direction. */
const elementTypes = (
  lang: NodeLang,
  api: ApiType,
  exports: Exports,
): Type[] => {
  const found = new Set<Type>();

  const note = (t: Type) => {
    if (lang.isArray(t)) {
      found.add(lang.elem(t));
    }
  };

  for (const s of api.structs) {
    s.properties.forEach((p) => note(p.type));
  }
  for (const e of exports.exports) {
    for (const p of e.params) {
      if (p.kind === "value" || p.kind === "out") {
        note(p.v.type);
      }
    }
    if (e.returns.kind === "value") {
      note(e.returns.type);
    }
  }

  return [...found];
};

//=== raw functions ===

const rawReturn = (lang: NodeLang, e: CExport): string => {
  const optional = e.func.returnOptional;

  // The start half of an async call always returns its future; the optional belongs to
  // what the await half collects.
  if (e.returns.kind === "future") {
    return "number";
  }
  if (e.returns.kind === "handle") {
    return optional ? "number | undefined" : "number";
  }
  if (e.returns.kind === "void") {
    return optional ? "boolean" : "void";
  }

  const type = lang.raw(e.returns.type);

  return optional ? `${type} | undefined` : type;
};

const downcall = (lang: NodeLang, e: CExport): string => {
  const names = rawNames(e);
  const inbound = e.params.filter((p) =>
    ["handle", "future", "value"].includes(p.kind),
  );
  const params = inbound.map(
    (p, i) =>
      `${names[i]}: ${p.kind === "value" ? lang.raw(p.v.type) : "number"}`,
  );

  const has = (kind: ExportParam["kind"]) =>
    e.params.some((p) => p.kind === kind);

  const lines: string[] = [];

  // Encoded once: the pointer and the length beside it both describe the encoding, not the
  // value, so they have to come from the same bytes.
  for (const p of inbound) {
    if (p.kind === "value" && lang.isModel(p.v.type)) {
      lines.push(`const ${p.v.name}$ = json$(${p.v.name});`);
    }
  }

  if (has("clen")) {
    lines.push("const clen$: Native$[] = [0];");
  }
  if (has("cok")) {
    lines.push("const cok$: Native$[] = [0];");
  }
  if (has("cerr")) {
    lines.push("const cerr$: Native$[] = [null];");
  }

  let next = 0;
  const args = e.params.flatMap((p) => {
    switch (p.kind) {
      case "handle":
      case "future":
        return [names[next++]];
      case "value": {
        const name = names[next++];

        if (lang.isModel(p.v.type)) {
          return [`${name}$`, `${name}$.length`];
        }

        return needsLength(p.v.type)
          ? [toC(lang, p.v.type, name), `${name}.length`]
          : [toC(lang, p.v.type, name)];
      }
      case "clen":
        return ["clen$"];
      case "cok":
        return ["cok$"];
      case "cerr":
        return ["cerr$"];
      default:
        return [];
    }
  });

  const call = `${e.symbol}$(${args.join(", ")})`;

  if (e.returns.kind === "void") {
    lines.push(`${call};`);
  } else {
    lines.push(`const ret$ = ${call};`);
  }

  if (e.returns.kind === "future") {
    lines.push("", "return ret$;");
  } else {
    const type = e.returns.kind === "value" ? e.returns.type : undefined;
    const release = type ? releaseC(lang, type, "ret$", "len$") : [];

    if (has("clen")) {
      lines.push("const len$ = Number(clen$[0]);");
    }

    if (has("cerr")) {
      lines.push(
        "",
        "if (cerr$[0] !== null) {",
        ...release.map((l) => `  ${l}`),
        "  throw new FfiError(takeString$(cerr$[0]));",
        "}",
      );
    }

    if (e.func.returnOptional && e.returns.kind === "void") {
      lines.push("", "return cok$[0] !== 0;");
    } else {
      if (e.func.returnOptional) {
        lines.push(
          "",
          "if (cok$[0] === 0) {",
          ...release.map((l) => `  ${l}`),
          "  return undefined;",
          "}",
        );
      }

      if (e.returns.kind === "handle") {
        lines.push("", "return ret$;");
      } else if (type) {
        lines.push("", `return ${takeC(lang, type, "ret$", "len$")};`);
      }
    }
  }

  return `export const ${e.symbol} = (${params.join(", ")}): ${rawReturn(lang, e)} => {
${lines
  .map((l) => (l ? `  ${l}` : ""))
  .join("\n")
  .replace(/\n\n+/g, "\n\n")}
};`;
};

/** The cell an out-parameter is written into: koffi fills a one-element array, or an object for a struct. */
const outCell = (lang: NodeLang, v: VarType): string[] => [
  lang.isStruct(v.type)
    ? `const ${v.name}$ = {};`
    : lang.cOut(v.type) === "void *"
      ? `const ${v.name}$: Native$[] = [null];`
      : `const ${v.name}$: Native$[] = [0];`,
  ...(needsLength(v.type) ? [`const ${v.name}$len: Native$[] = [0];`] : []),
];

const collected = (lang: NodeLang, v: VarType): string =>
  lang.isStruct(v.type)
    ? takeC(lang, v.type, `${v.name}$`)
    : takeC(
        lang,
        v.type,
        `${v.name}$[0]`,
        needsLength(v.type) ? `Number(${v.name}$len[0])` : undefined,
      );

/** `<Iface>_<Method>_Args`: collects one invocation's arguments, as a tuple the caller owns. */
const collector = (lang: NodeLang, e: CExport): string => {
  const params = e.func.params;
  const tuple = params.map((p) => `${p.name}: ${lang.raw(p.type)}`).join(", ");
  const cells = params.flatMap((p) => outCell(lang, p));
  const args = [
    "inv",
    ...params.flatMap((p) =>
      needsLength(p.type) ? [`${p.name}$`, `${p.name}$len`] : [`${p.name}$`],
    ),
  ];

  return `export const ${e.symbol} = (inv: number): [${tuple}] => {
${[
  ...cells,
  `${e.symbol}$(${args.join(", ")});`,
  "",
  `return [${params.map((p) => collected(lang, p)).join(", ")}];`,
]
  .map((l) => (l ? `  ${l}` : ""))
  .join("\n")}
};`;
};

/**
 * The answer to a two-way callback, in the C shape `_Return` takes. `undefined` is what a
 * failed answer carries, and has to marshal to something the library will ignore — a struct
 * crosses by value, so its nothing is a zeroed struct rather than NULL.
 */
const answerToC = (lang: NodeLang, type: Type, expr: string): string[] => {
  if (lang.isModel(type)) {
    return ["value$", "value$?.length ?? 0"];
  }
  if (type === "Uint8Array") {
    return [`${expr} ?? null`, `${expr}?.length ?? 0`];
  }
  if (lang.isArray(type)) {
    return [
      `${expr} === undefined ? null : ${toC(lang, type, expr)}`,
      `${expr}?.length ?? 0`,
    ];
  }
  if (type === "string") {
    return [`${expr} ?? null`];
  }
  if (lang.isStruct(type)) {
    return [`${expr} === undefined ? {} : ${toC(lang, type, expr)}`];
  }
  if (type === "boolean") {
    return [`${expr} ? 1 : 0`];
  }
  if (type === "bigint") {
    return [`${expr} ?? 0n`];
  }

  return [`${expr} ?? 0`];
};

/** `<Iface>_<Method>_Return`: hands a two-way callback's answer back to the parked goroutine. */
const answerer = (lang: NodeLang, e: CExport): string => {
  const { returnType } = e.func;
  const params = ["inv: number"];
  const args = ["inv"];
  const lines: string[] = [];

  for (const p of e.params) {
    if (p.kind === "value") {
      params.push(`value: ${lang.raw(p.v.type)} | undefined`);

      if (lang.isModel(p.v.type)) {
        lines.push("const value$ = value === undefined ? null : json$(value);");
      }

      args.push(...answerToC(lang, returnType, "value"));
    }
    if (p.kind === "rok") {
      params.push("ok: boolean");
      args.push("ok ? 1 : 0");
    }
    if (p.kind === "rerr") {
      params.push("err: string | null");
      args.push("err");
    }
  }

  return `export const ${e.symbol} = (${params.join(", ")}): void => {
${[...lines, `${e.symbol}$(${args.join(", ")});`].map((l) => `  ${l}`).join("\n")}
};`;
};

//=== the file ===

const helpers: Chunk[] = [
  { name: "utf8$", code: "const utf8$ = new TextEncoder();" },
  { name: "fromUtf8$", code: "const fromUtf8$ = new TextDecoder();" },
  {
    name: "json$",
    code: `// A \`bigint\` field is an int64 the Go side reads as a plain JSON number, which
// \`JSON.stringify\` refuses to write without a replacer. \`rawJSON\` exists since Node 21,
// but TypeScript's lib does not declare it yet.
const { rawJSON } = JSON as JSON & { rawJSON: (text: string) => unknown };
const json$ = (value: unknown): Uint8Array =>
  utf8$.encode(
    JSON.stringify(value, (_key, field: unknown) =>
      typeof field === "bigint" ? rawJSON(field.toString()) : field,
    ),
  );`,
  },
  {
    name: "string$",
    code: `const string$ = (p: Native$): string => koffi.decode(p, "char", -1);`,
  },
  {
    name: "bytes$",
    code: `/** A copy, sized by the length that crossed beside it: the payload may contain NUL. */
const bytes$ = (p: Native$, n: number): Uint8Array =>
  n === 0 ? new Uint8Array() : new Uint8Array(koffi.decode(p, koffi.array("uint8_t", n, "Typed")));`,
  },
  {
    name: "elements$",
    code: `const elements$ = (p: Native$, n: number, type: string): Native$[] =>
  n === 0 ? [] : koffi.decode(p, koffi.array(type, n, "Array"));`,
  },
  {
    name: "FreeString$",
    code: `const FreeString$ = lib.func("void FreeString(void *p)");`,
  },
  {
    name: "FreeBytes$",
    code: `const FreeBytes$ = lib.func("void FreeBytes(void *p)");`,
  },
  {
    name: "FreeArray$",
    code: `const FreeArray$ = lib.func("void FreeArray(void *p)");`,
  },
  {
    name: "takeString$",
    code: `/** A Go string is never NULL, so NULL means the export panicked and returned its zero value. */
const takeString$ = (p: Native$): string => {
  if (p === null) {
    throw new FfiError("the library returned no value: the call panicked inside it (see stderr)");
  }
  try {
    return string$(p);
  } finally {
    FreeString$(p);
  }
};`,
  },
  {
    name: "takeBytes$",
    code: `const takeBytes$ = (p: Native$, n: number): Uint8Array => {
  try {
    return bytes$(p, n);
  } finally {
    FreeBytes$(p);
  }
};`,
  },
  {
    name: "takeJson$",
    code: `/**
 * Go encodes even a nil value as \`null\`, so no bytes at all means the export panicked and
 * returned its zero value; the panic itself went to stderr.
 */
const takeJson$ = (p: Native$, n: number): unknown => {
  if (p === null) {
    throw new FfiError("the library returned no value: the call panicked inside it (see stderr)");
  }
  return JSON.parse(fromUtf8$.decode(takeBytes$(p, n)));
};`,
  },
];

/** The same, for a model type holding a `bigint`; only emitted when one does. */
const bigintHelpers: Chunk[] = [
  {
    name: "takeJson$",
    code: `/** As \`takeJson$\`, giving the \`bigint\`s of the model type \`shape\` describes back. */
const takeJson$ = (p: Native$, n: number, shape?: Shape$): unknown => {
  if (p === null) {
    throw new FfiError("the library returned no value: the call panicked inside it (see stderr)");
  }
  const text = fromUtf8$.decode(takeBytes$(p, n));

  return shape ? parseBigints$(text, shape) : JSON.parse(text);
};`,
  },
  {
    name: "parseBigints$",
    code: `/**
 * Where the \`bigint\`s sit in a model type, so a received one gets them back: plain
 * \`JSON.parse\` makes every number a \`number\`, and one above 2^53 loses digits on the way.
 */
type Shape$ =
  | "bigint"
  | { fields: { [name: string]: Shape$ } }
  | { items: Shape$ }
  | { values: Shape$ }
  | { ref: string }
  | { tag: string; cases: { [literal: string]: Shape$ } }
  | { anyOf: Shape$[] };

/**
 * Parses, then turns the numbers at the shape's \`bigint\` positions into \`bigint\`s. A number
 * too large for a \`number\` keeps its source text, read off the reviver's context (Node 21+),
 * so it converts exactly; everything else stays as \`JSON.parse\` made it.
 */
const parseBigints$ = (text: string, shape: Shape$): unknown => {
  const top: { [key: string]: unknown } = {};
  const exact = new WeakMap<object, Map<string, string>>();

  top[""] = JSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if (typeof value === "number" && !Number.isSafeInteger(value) && /^-?\\d+$/.test(context?.source ?? "")) {
      const holder = key === "" ? top : this;
      exact.set(holder, (exact.get(holder) ?? new Map()).set(key, context!.source!));
    }
    return value;
  });

  const revive = (holder: { [key: string]: unknown }, key: string, shape: Shape$): void => {
    const value = holder[key];

    if (value === null || value === undefined) {
      return;
    }
    if (shape === "bigint") {
      if (typeof value === "number") {
        holder[key] = BigInt(exact.get(holder)?.get(key) ?? value);
      }
      return;
    }
    if (typeof value !== "object") {
      return;
    }
    const object = value as { [key: string]: unknown };

    if ("ref" in shape) {
      revive(holder, key, shapes$[shape.ref]);
    } else if ("anyOf" in shape) {
      shape.anyOf.forEach((branch) => revive(holder, key, branch));
    } else if ("tag" in shape) {
      const branch = shape.cases[String(object[shape.tag])];
      if (branch) {
        revive(holder, key, branch);
      }
    } else if ("items" in shape) {
      Object.keys(object).forEach((index) => revive(object, index, shape.items));
    } else if ("values" in shape) {
      Object.keys(object).forEach((name) => revive(object, name, shape.values));
    } else {
      Object.entries(shape.fields).forEach(([name, field]) => revive(object, name, field));
    }
  };
  revive(top, "", shape);

  return top[""];
};`,
  },
];

const futures = `
export const Ffi_WaitAny: (timeoutMs: number) => number = lib.func("int64_t Ffi_WaitAny(int timeout_ms)");`;

const callbacks = `
export const Callback_Register: () => number = lib.func("int64_t Callback_Register(void)");

/** Returns 1 once the listener's backlog has been collected, 0 when \`timeoutMs\` ran out first. */
export const Callback_Unregister: (id: number, timeoutMs: number) => number = lib.func(
  "int16_t Callback_Unregister(int64_t listener, int timeout_ms)",
);

const Callback_Next$ = lib.func(
  "int64_t Callback_Next(int timeout_ms, _Out_ int64_t *listener, _Out_ int *method)",
);

/** One posted invocation: what to collect it with, whom it is for and which method. */
export type Upcall = { inv: number; listener: number; method: number };

export const Callback_Next = (timeoutMs: number): Upcall | undefined => {
  const listener: Native$[] = [0];
  const method: Native$[] = [0];
  const inv = Callback_Next$(timeoutMs, listener, method);

  return inv === 0 ? undefined : { inv, listener: listener[0], method: method[0] };
};`;

export const generateNodeFfi = (
  api: ApiType,
  exports: Exports,
  lang: NodeLang,
  lib: string,
  /** The specifier `GenModel` is imported from, when the api names a model type. */
  modelImport: string | undefined,
  /** Downcalls a call worker runs, by symbol. */
  blocking: string[],
  /** Where the `bigint`s sit in each model type holding one. */
  shapes: Map<string, Shape> = new Map(),
): string => {
  const async = api.interfaces.some((i) => i.functions.some((f) => f.async));
  const hasCallbacks = api.interfaces.some((i) => i.callback);
  const libraryEnv = envName("LIBRARY", lib);
  const ordered = registrationOrder(api.structs);

  const chunks: Chunk[] = [
    ...(shapes.size > 0
      ? [
          ...helpers.filter((h) => h.name !== "takeJson$"),
          ...bigintHelpers,
          {
            name: "shapes$",
            code: `const shapes$: { [ref: string]: Shape$ } = ${JSON.stringify(Object.fromEntries(shapes), null, 2)};`,
          },
        ]
      : helpers),
    ...api.structs.map((s) => ({
      name: `Free${s.name}$`,
      code: `const Free${s.name}$ = lib.func("void Free${s.name}(${lang.struct(s.name, "out")} *value)");`,
    })),
    ...api.structs.map((s) => structWrite(lang, s)),
    ...ordered.flatMap((s) => structRead(lang, s)),
    ...elementTypes(lang, api, exports).flatMap((t) => arrayWalks(lang, t)),
  ];

  const declarations = exports.exports
    .map((e) => `const ${e.symbol}$ = lib.func("${prototype(lang, e)}");`)
    .join("\n");

  const functions = exports.exports
    .map((e) =>
      e.upcall?.phase === "args"
        ? collector(lang, e)
        : e.upcall?.phase === "return"
          ? answerer(lang, e)
          : downcall(lang, e),
    )
    .join("\n\n");

  const root = `${async ? futures : ""}${hasCallbacks ? callbacks : ""}

${declarations}

${functions}${
    blocking.length > 0
      ? `

/** The calls a call worker may run: the ones that block on something only the main thread can do. */
export const blocking = {
${blocking.map((b) => `  ${b},`).join("\n")}
};`
      : ""
  }`;

  const used = needed(chunks, root);
  const types = mentions(`${used.join("\n")}${root}`, "api")
    ? `\nimport type * as api from "./api.ts";`
    : "";

  return `import koffi from "koffi";
import { constants } from "node:os";
import { isMainThread } from "node:worker_threads";
${types}${modelImport ? `\nimport type { GenModel } from "${modelImport}";` : ""}

/**
 * Loading the Go runtime swallows SIGINT and SIGTERM, so Ctrl-C would stop doing anything.
 * A JS listener installed *before* the load still receives them, and this one restores
 * Node's default exit unless the host installed a listener of its own.
 */
if (isMainThread) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (process.listenerCount(signal) === 1) {
        process.exit(128 + constants.signals[signal]);
      }
    });
  }
}

/**
 * The native boundary, shared by the main thread and every worker. Internal: import
 * \`api.ts\` instead.
 *
 * Set ${libraryEnv} to load one exact file; otherwise the platform's file name is
 * handed to the dynamic loader's own search.
 */
const lib = koffi.load(
  process.env.${libraryEnv} ??
    (process.platform === "darwin"
      ? "lib${lib}.dylib"
      : process.platform === "win32"
        ? "${lib}.dll"
        : "lib${lib}.so"),
);

export const InitLibrary: () => void = lib.func("void InitLibrary(void)");

/** Anything koffi decoded from the library: a pointer, or a struct as an object of its fields. */
type Native$ = any;

export class FfiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FfiError";
  }
}
${ordered.length > 0 ? `\n//=== STRUCTS ===\n\n${ordered.map((s) => structTypes(lang, s)).join("\n\n")}\n` : ""}
${used.join("\n\n")}

//=== EXPORTS ===
${root}
`.replace(/\n{3,}/g, "\n\n");
};
