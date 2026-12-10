import { existsSync } from "node:fs";
import * as ts from "typescript";

import type { Cfg } from "../index.ts";
import { javaReserved } from "../java/lang.ts";
import type { ApiType, InterfaceType, Loc, VarType } from "./api.ts";
import {
  basicTypes,
  elementOf,
  isModelType,
  isUnreadablePromise,
  modelTypeOf,
  twoWay,
} from "./api.ts";
import { foldOrder } from "./lang.ts";
import {
  baseRefs,
  baseTypes,
  constsNs,
  enumsNs,
  firstLetterToLowerCase,
  getType,
  lookupRef,
  sameSchema,
  type TypeRef,
} from "./schema.ts";

/**
 * One thing wrong with the input. Everything genffi reports is an error — there is no
 * warning level, because a rule only earns a place here once producing output anyway
 * would be worse than refusing.
 *
 * Reporting is opt-in via `Cfg.strict`: with it unset, `generate()` collects
 * diagnostics, returns them, and carries on exactly as it always has, so adding a rule
 * cannot break an existing consumer's build. With it set, the first stage that
 * produces any diagnostic throws them all at once.
 */
export type Diagnostic = {
  /** Stable identifier, e.g. `API002`. Never reused, so it can be cited in docs. */
  code: string;
  /** A full sentence. What is wrong, then — after an em dash — what to do about it. */
  message: string;
  file?: string;
  line?: number;
};

const at = (loc: Loc | undefined) =>
  loc ? { file: loc.file, line: loc.line } : {};

/** Renders diagnostics the way `tsc` does, sorted so the output is diffable. */
export const formatDiagnostics = (diagnostics: Diagnostic[]): string =>
  [...diagnostics]
    .sort(
      (a, b) =>
        (a.file ?? "").localeCompare(b.file ?? "") ||
        (a.line ?? 0) - (b.line ?? 0) ||
        a.code.localeCompare(b.code),
    )
    .map(
      (d) =>
        `${d.file ? `${d.file}:${d.line ?? 0} - ` : ""}${d.code} - ${d.message}`,
    )
    .join("\n");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export const validateCfg = (cfg: Cfg): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const { source, schema, ts: tsCfg, java, go } = cfg;

  if (typeof source !== "string" || source.length === 0) {
    diagnostics.push({
      code: "CFG001",
      message:
        "`source` is required — the path to the .ts file declaring `GenApi` / `GenModel`.",
    });
  } else {
    if (!source.endsWith(".ts")) {
      diagnostics.push({
        code: "CFG002",
        message: `\`source\` must be a TypeScript file — got \`${source}\`.`,
      });
    }
    if (!existsSync(source)) {
      diagnostics.push({
        code: "CFG003",
        message: `\`source\` not found: \`${source}\` — the path is resolved against the current working directory, \`${process.cwd()}\`.`,
      });
    }
  }

  // CFG005 — "`<target>.basePath` is required" — was retired when `basePath` became the
  // optional `path`, defaulting to the target's own key. There is no longer a way to
  // configure a target with nowhere to write. The code is not reused.

  if (![schema, tsCfg, java, go].some(Boolean)) {
    diagnostics.push({
      code: "CFG004",
      message:
        "nothing to generate — configure at least one of `schema`, `ts`, `java`, `go`.",
    });
  }

  // The emitted `validate.ts` reads the schema at runtime — `import schema from
  // "…/schema.json"`, resolved against wherever the `schema` target wrote. Without that
  // target nothing writes it, so the validator cannot resolve and the whole `ts` output
  // is inert.
  if (tsCfg && !schema && !tsCfg.api) {
    diagnostics.push({
      code: "CFG009",
      message:
        "`ts` requires `schema` — the generated validators import the emitted `schema.json` at runtime, and nothing else writes it. (`ts.api` alone, the Node binding, needs no schema.)",
    });
  }

  // `java.pkg` selects the `GenModel` half, `java.api` the `GenApi` one. Either alone is
  // a complete configuration — the api binding stopped needing a model when it grew its
  // own extraction pass — so what is reported is neither of them, the `java` counterpart
  // of CFG011.
  if (java && !java.pkg && !java.api) {
    diagnostics.push({
      code: "CFG006",
      message:
        "`java` selects no generator — set `java.pkg` to emit the `GenModel` records, add `java.api` to emit the `GenApi` binding, or drop `java`.",
    });
  }

  // The default is `<java.pkg>.api`, which needs a `java.pkg`. Without either there is no
  // package for the binding to declare, and Java has no way to spell "no package" that
  // `javac` will take from a file in a directory.
  if (java?.api && !java.pkg && !java.api.pkg) {
    diagnostics.push({
      code: "CFG012",
      message:
        "`java.api.pkg` is required when there is no `java.pkg` — the binding's package defaults to `<java.pkg>.api`, and with the model half switched off there is nothing to derive it from.",
    });
  }

  // Both targets write `<pkg>/<TypeName>.java`, and `write()` resolves a collision by
  // letting the second one win, silently. The two namespaces are independent — nothing
  // stops `GenModel` and `GenApi` from each declaring a `Status` — so the packages are
  // kept apart by default and sharing one has to be deliberate.
  if (java?.api?.pkg && java.api.pkg === java.pkg) {
    diagnostics.push({
      code: "CFG010",
      message: `\`java.api.pkg\` is the same as \`java.pkg\` (\`${java.pkg}\`) — a \`GenModel\` and a \`GenApi\` type of the same name would then write the same file, and the second one would overwrite the first with no error. Leave \`java.api.pkg\` unset to get \`${java.pkg}.api\`.`,
    });
  }

  if (go && !go.module) {
    diagnostics.push({
      code: "CFG007",
      message:
        "`go.module` is required — it is interpolated into the generated imports.",
    });
  }

  // Unlike `java`, which emits its model half from the presence of the key alone, every
  // Go generator hangs off a sub-target. A `go` block with none of them is therefore a
  // complete, valid-looking configuration that writes no files and says nothing — the
  // one shape where "enabled by key presence" reads as a promise genffi does not keep.
  if (go && !go.mod && !go.model && !go.api && !go.cgo && !go.impl) {
    diagnostics.push({
      code: "CFG011",
      message:
        "`go` is configured but selects no generator, so nothing would be written — add at least one of `mod`, `model`, `api`, `cgo`, `impl` (an empty object is enough, e.g. `api: {}`), or drop `go`.",
    });
  }

  // Both sub-targets are only read inside `if (go.api)`, so today this configuration
  // generates nothing at all and says nothing about it.
  for (const sub of ["cgo", "impl"] as const) {
    if (go?.[sub] && !go.api) {
      diagnostics.push({
        code: "CFG008",
        message: `\`go.${sub}\` requires \`go.api\` — the ${sub === "cgo" ? "CGo wrapper" : "stubs"} import the generated API package, and without it nothing is emitted for either.`,
      });
    }
  }

  return diagnostics;
};

// ---------------------------------------------------------------------------
// TypeScript diagnostics
// ---------------------------------------------------------------------------

/**
 * Neither extraction pass used to look at the compiler's own diagnostics, so a
 * definitions file that does not typecheck produced silently degraded output: an
 * unresolved type name still prints, and still passes the "capitalized, so assume it
 * is declared" test that every custom type relies on.
 */
export const validateTsDiagnostics = (
  diagnostics: ts.Diagnostic[],
): Diagnostic[] =>
  diagnostics.map((d) => {
    const loc =
      d.file && d.start !== undefined
        ? d.file.getLineAndCharacterOfPosition(d.start)
        : undefined;

    return {
      code: "TS001",
      message: `${ts.flattenDiagnosticMessageText(d.messageText, " ")} (TS${d.code})`,
      ...(d.file ? { file: d.file.fileName } : {}),
      ...(loc ? { line: loc.line + 1 } : {}),
    };
  });

// ---------------------------------------------------------------------------
// GenApi
// ---------------------------------------------------------------------------

/**
 * Identifiers the CGo wrapper introduces into the scope of an exported function. A
 * parameter sharing one of these names shadows it and the emitted Go stops compiling —
 * or worse, compiles against the wrong thing.
 */
const reservedNames = new Set([
  "handle",
  "folded",
  "result",
  "ok",
  "err",
  "cerr",
  "cok",
  "clen",
  "init",
  "api",
  "clib",
  // The alias the wrapper imports the Go model package under, whatever `go.model.pkg`
  // calls it — fixed for the same reason `api` and `clib` are, and shadowed the same way.
  "model",
  "C",
  // An async method's `_Start` hands its marshaled arguments to a goroutine as closure
  // parameters, so that the conversions happen in the calling goroutine while the C
  // memory is still alive. `recv` carries the resolved receiver and `fut` the slot; both
  // are closure parameters, so a declared parameter of the same name would be *shadowed*
  // rather than duplicated — the goroutine would silently read the wrong value. `future`
  // is the `_Await` parameter.
  "future",
  "fut",
  "recv",
  // A `GenModel` return type is marshaled to JSON before it can be measured, so the bytes
  // need a local of their own next to the `result` the call produced. The two per-parameter
  // names the decode introduces — `<name>_value` and `<name>_err` — are derived rather than
  // fixed, so they cannot be listed here; they collide the same way `<name>_length` does.
  "result_json",
]);

/**
 * Two more, in scope only inside a `@listener` interface's own generated code: `inv` is the
 * arguments accessor's parameter and `args` its local.
 *
 * Kept apart from `reservedNames` rather than merged into it because these are reachable
 * from nowhere else — `args` is a perfectly ordinary parameter name on an ordinary method,
 * and reserving it globally would report a collision that cannot happen.
 *
 * The proxy method's receiver is deliberately `recv`, which `reservedNames` already claims
 * for the async closure, so the one identifier that would otherwise have needed a third
 * list needs none.
 *
 * `<name>_arg`, the local each argument is bound to, is derived rather than fixed and so
 * cannot be listed: it collides the way `<name>_length` does, and is documented rather than
 * checked.
 */
const callbackReserved = new Set(["inv", "args"]);

/**
 * Four more again, in scope only inside a **two-way** listener method's proxy: the answer it
 * parks for, whether one arrived, the zero value it falls back to, and the answer's value once
 * asserted back out of the `any` that carried it.
 *
 * Narrower than `callbackReserved` for exactly the reason that set is narrower than
 * `reservedNames`: a fire-and-forget method's proxy declares none of these, so `onBlob(value
 * string)` is fine and reporting it would be a collision that cannot happen. `twoWay` is what
 * decides, so the reserved surface follows the shape rather than the tag.
 */
const answerReserved = new Set(["answer", "delivered", "zero", "value"]);

const promiseMessage = (code: "ASY001" | "ASY002" | "ASY005"): string => {
  if (code === "ASY001") {
    return "a parameter cannot be a `Promise`. Only a return type makes a method asynchronous, and the value a parameter carries has to exist by the time the call is made.";
  }
  if (code === "ASY005") {
    return "a `Promise` cannot be a field of a data type. Asynchrony belongs to behavior: move it to a method's return type on a `GenApi` interface.";
  }

  return "genffi could not read the `Promise` it is wrapped in. Write exactly one type argument — `Promise<string>`, not a bare `Promise`, a nested `Promise<Promise<T>>`, or a union inside the promise (a union return is truncated at the first space before the promise is ever unwrapped).";
};

const upperFirst = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);

const basic = new Set<string>(basicTypes);

/**
 * The schema definition of `<ns>.<name>`, or `null` when the model does not declare one at
 * the depth the marshalers need.
 *
 * `undefined` — meaning "no schema to look in" — is a third answer, and the one a caller
 * driving `validateApi` with only half the input gets: the reference is then taken on
 * trust, the same latitude every other rule gives it.
 */
const modelLookup =
  (schema?: any) =>
  (ns: string, name: string): any => {
    const definitions = schema?.definitions;

    return definitions ? (definitions[ns]?.[name] ?? null) : undefined;
  };

export const validateApi = (
  api: ApiType,
  cfg: Cfg,
  /** The JSON Schema the model pass produced, so a `GenModel` reference can be resolved. */
  schema?: any,
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const { interfaces, structs, enums, markers } = api;
  const modelDeclares = modelLookup(schema);
  const modelBases = baseTypes(schema?.definitions ?? {});

  // Checked before anything else, and regardless of whether there are interfaces: an
  // unbranded marker is not an error anywhere downstream, it just quietly stops being a
  // marker. `tc.typeToString` resolves `type int = number` back to `number`, so every
  // use degrades to `float64` and nothing else in the pipeline can tell.
  for (const marker of markers ?? []) {
    if (!marker.branded) {
      diagnostics.push({
        code: "API012",
        message: `\`GenApi.${marker.name}\` is declared as a plain alias, so it resolves back to \`number\` and every use of it silently becomes \`float64\`. Brand it: \`export type ${marker.name} = number & { readonly __${marker.name}: unique symbol };\`.`,
        ...at(marker.loc),
      });
    }
  }

  if (interfaces.length === 0) {
    const empty = [
      cfg.go?.api && "go.api",
      cfg.java?.api && "java.api",
      cfg.ts?.api && "ts.api",
    ].filter(Boolean) as string[];

    if (empty.length > 0) {
      diagnostics.push({
        code: "API001",
        message: `no \`GenApi\` interfaces found — declare \`namespace GenApi { … }\` containing the interfaces whose methods become FFI functions, or drop \`${empty.join("` and `")}\`.`,
      });
    }

    return diagnostics;
  }

  // A `GenModel` type in a signature makes the two extraction passes dependent on each
  // other for the first time: the api package's method takes `model.Base`, so the model
  // target has to have emitted one. Reported here rather than in `validateCfg`, which runs
  // before the source is read and cannot know whether any model type is named at all.
  const models = api.models ?? [];

  if (models.length > 0) {
    const named = models.map((m) => `\`${m.type}\``).join(", ");

    if (cfg.go?.api && !cfg.go.model) {
      diagnostics.push({
        code: "CFG013",
        message: `\`GenApi\` names ${named}, but \`go.model\` is not configured — the generated api, wrapper and stub packages import the model package for the type and its marshalers, and nothing else emits it. Add \`go: { model: {} }\`.`,
      });
    }

    if (cfg.java?.api && !cfg.java.pkg) {
      diagnostics.push({
        code: "CFG013",
        message: `\`GenApi\` names ${named}, but \`java.pkg\` is not configured — the binding takes and returns the generated records, and only the \`GenModel\` half emits them. Add \`java: { pkg: … }\`.`,
      });
    }
  }

  const declared = new Set([
    ...structs.map((s) => s.name),
    ...enums.map((e) => e.name),
    ...interfaces.map((i) => i.name),
  ]);

  const folds = new Set(interfaces.filter((i) => i.fold).map((i) => i.name));
  const handles = new Set(
    interfaces.filter((i) => i.handle).map((i) => i.name),
  );
  const callbacks = new Set(
    interfaces.filter((i) => i.callback).map((i) => i.name),
  );

  /**
   * `position` is where in a declaration the type was written, and two rules read it
   * because the same shape means different things in each place. A `Promise` in a return
   * position is one the extractor could not take apart (**ASY002**), while in a parameter
   * (**ASY001**) or a struct field (**ASY005**) it is a shape with no asynchronous meaning
   * at all; and a `GenModel` type is a supported parameter or return (it crosses as JSON)
   * but not a supported struct field (**API015**), because the C struct carries its fields
   * by value and there is nowhere in it to put a payload of unknown extent.
   */
  const checkType = (
    type: string | undefined,
    where: string,
    loc?: Loc,
    position: "param" | "return" | "field" = "return",
  ) => {
    const promiseCode = (
      { param: "ASY001", return: "ASY002", field: "ASY005" } as const
    )[position];

    // A **guard, not a case**, since #17: the regex parser could split a parameter into a
    // fragment with no colon and hand on a parameter with no type at all, which reached the
    // emitters as `Cannot read properties of undefined`. `tc.typeToString` always returns
    // something, so this arm is now unreachable from `generateApi` — it stays because
    // `validateApi` is exported and a caller can hand it any `ApiType`.
    if (!type) {
      diagnostics.push({
        code: "API002",
        message: `${where} has no type at all — every parameter and return type must be one of ${basicTypes.join(", ")}, an array of one, or a type declared in \`GenApi\`.`,
        ...at(loc),
      });
      return;
    }

    const element = elementOf(type);

    // Before the generic rule below, which would otherwise claim every one of these:
    // `Promise<T>` *is* a generic, and reporting "generics are not supported" for a
    // perfectly ordinary async signature would send the reader in the wrong direction.
    // Anything still naming `Promise` here is one `unwrapPromise` could not read, since a
    // well-formed single-argument promise has already been taken apart by the extractor.
    if (isUnreadablePromise(element)) {
      diagnostics.push({
        code: promiseCode,
        message: `${where} has the type \`${type}\` — ${promiseMessage(promiseCode)}`,
        ...at(loc),
      });
      return;
    }

    // Ahead of the punctuation rule below, because a type argument list usually contains a
    // comma and a space — `Map<string, string>` — and "not representable" would be a
    // vaguer answer than "generics are not supported".
    if (element.includes("<")) {
      diagnostics.push({
        code: "API003",
        message: `${where} has the generic type \`${type}\` — generics are not supported; declare a concrete \`export type\` inside \`GenApi\` instead.`,
        ...at(loc),
      });
      return;
    }

    // A type the extractor read correctly and the C boundary cannot express: a
    // function-typed parameter prints its own parentheses, a union its `|`, an object
    // literal type its braces and spaces. Reported before the unknown-type rule, because
    // "unknown type `(value: string) => void`" would send the reader looking for a
    // declaration to add. (Until #17 these were *fragments* of a signature the regex
    // parser had torn apart — the shapes are the same, the diagnosis is now honest.)
    if (/[()|\s{}]/.test(element)) {
      diagnostics.push({
        code: "API002",
        message: `${where} has the type \`${type}\`, which cannot cross the C boundary. Only \`(a: T, b: U) => R\` signatures of basic or \`GenApi\`-declared types are supported: a parameter cannot be function-typed, a return type cannot be a union (use \`@optional\` for a value that may be absent), and neither may be an inline object type — declare an \`export type\` for it.`,
        ...at(loc),
      });
      return;
    }

    // A `@listener` type is a *registration*, not a value: it crosses as the `int64` id of
    // an object living on the caller's side of the boundary, which the caller registered and
    // will close. That makes exactly one position meaningful — a parameter, which is how the
    // library is handed one — and every other one incoherent rather than merely unsupported.
    // Reported before the rules below for the same reason a `GenModel` type is: it is
    // `declared`, so nothing further would object, and the emitters would go on to write
    // `C.ProgressListener`, a type nothing declares.
    if (callbacks.has(element)) {
      const why =
        position === "field"
          ? "a `GenApi` struct crosses by value, and a listener is a registration the caller owns rather than data"
          : position === "return"
            ? "the library cannot hand back a listener it never owned — a listener crosses inwards only, as a parameter"
            : "one length covers a whole array, and a listener is registered and closed one at a time";

      if (position !== "param" || type.endsWith("[]")) {
        diagnostics.push({
          code: "CB003",
          message: `${where} has the type \`${type}\`, which is a \`@listener\` — ${why}. Take \`${element}\` as a plain parameter of a method on a non-listener interface instead.`,
          ...at(loc),
        });
        return;
      }
    }

    // A `GenModel` type, which crosses as JSON bytes rather than as a C declaration —
    // so none of the rules below apply to it and none of them could answer it: it is
    // neither basic nor `declared`, and the unknown-type arm would tell the author to
    // declare it inside `GenApi`, which is the opposite of what they wrote.
    if (isModelType(element)) {
      const ref = modelTypeOf(element);

      if (type.endsWith("[]")) {
        diagnostics.push({
          code: "API014",
          message: `${where} has the type \`${type}\` — an array of \`GenModel\` types cannot cross the boundary. One JSON payload crosses per value, so declare a \`GenModel\` type with the array as a field and name that instead.`,
          ...at(loc),
        });
      } else if (position === "field") {
        diagnostics.push({
          code: "API015",
          message: `${where} has the type \`${type}\` — a \`GenModel\` type cannot be a field of a \`GenApi\` \`export type\`, whose fields all cross by value in a C struct. Name it as a parameter or return type instead, or declare the field inside a \`GenModel\` type of its own.`,
          ...at(loc),
        });
      } else if (!ref) {
        diagnostics.push({
          code: "API013",
          message: `${where} names \`${type}\`, which is not a \`GenModel\` type — a model type is nested exactly one namespace deep, as \`GenModel.<Namespace>.<Type>\` (MDL002).`,
          ...at(loc),
        });
      } else {
        const def = modelDeclares(ref.ns, ref.name);

        if (def === null) {
          diagnostics.push({
            code: "API013",
            message: `${where} names \`${type}\`, which the model does not declare — only symbols in \`cfg.source\` are collected, so a type imported from another file is invisible to the model pass.`,
            ...at(loc),
          });
        } else if (def?.interface && !def.anyOf && !def.discriminator) {
          // A marker-interface base becomes a Go `interface`, which `json.Unmarshal` has
          // no concrete type to fill in — the decode is the discriminator switch, and
          // without a `@discriminator` there is nothing to switch on. Refused rather than
          // emitted, because the missing `Unmarshal<Base>` would surface as a Go compile
          // error in generated code naming a function genffi decided not to write.
          diagnostics.push({
            code: "API013",
            message: `${where} names \`${type}\`, an \`@interface\` base with no \`@discriminator\` — it becomes a Go interface, and decoding one means reading a discriminator to find the concrete type. Annotate the base \`@discriminator <prop>\`, or name a concrete type instead.`,
            ...at(loc),
          });
        } else if (modelBases.has(`${ref.ns}/${ref.name}`)) {
          // A type something extends is abstract, and in Java that is an interface with
          // no `@JsonSubTypes` to name a concrete type — Jackson has nothing to
          // instantiate, and it fails at run time rather than at compile time.
          diagnostics.push({
            code: "API016",
            message: `${where} names \`${type}\`, which another model type extends — a base is abstract, so it is a Java interface with nothing to instantiate on decode. Name the subtype, or a type nothing extends.`,
            ...at(loc),
          });
        }
      }

      return;
    }

    // Every other array carries one `_length` for the whole array, which is enough
    // because every element is fixed-width or NUL-terminated. `Uint8Array` elements are
    // neither: each one needs its own extent, and there is nowhere in the C shape to put
    // it. Reported rather than emitted, because the emitted form would silently truncate
    // at the first NUL.
    if (type.endsWith("[]") && element === "Uint8Array") {
      diagnostics.push({
        code: "API011",
        message: `${where} has the type \`${type}\` — an array of \`Uint8Array\` cannot cross the boundary, because the C shape carries one length for the whole array and each element would need its own. Wrap the elements in an \`export type\` with an explicit length field, or concatenate them into a single \`Uint8Array\`.`,
        ...at(loc),
      });
      return;
    }

    if (!basic.has(element) && !declared.has(element)) {
      diagnostics.push({
        code: "API004",
        message: `${where} has the unknown type \`${type}\` — declare it as an \`export type\` or \`export enum\` inside \`GenApi\`, or use one of ${basicTypes.join(", ")}.`,
        ...at(loc),
      });
    }
  };

  for (const struct of structs) {
    for (const prop of struct.properties) {
      checkType(
        prop.type,
        `property \`${struct.name}.${prop.name}\``,
        struct.loc,
        "field",
      );
    }
  }

  const exported = new Map<string, string>();

  for (const iface of interfaces) {
    const tags = [
      iface.singleton && "@singleton",
      iface.handle && "@handle",
      iface.fold && "@fold",
      iface.callback && "@listener",
    ].filter(Boolean) as string[];

    if (tags.length === 0) {
      diagnostics.push({
        code: "API005",
        message: `interface \`${iface.name}\` has no lifecycle tag — the wrapper would call methods on a package-level variable that \`InitLibrary\` never creates, so the generated package does not compile. Add \`@singleton\`, \`@handle\`, \`@fold\` or \`@listener\`.`,
        ...at(iface.loc),
      });
    } else if (tags.length > 1) {
      diagnostics.push({
        code: "API006",
        message: `interface \`${iface.name}\` is tagged ${tags.join(" and ")} — the lifecycle tags are mutually exclusive.`,
        ...at(iface.loc),
      });
    }

    for (const prop of iface.dropped ?? []) {
      diagnostics.push({
        code: "API007",
        message: `member \`${iface.name}.${prop.name}\` is not in the generated FFI — its type \`${prop.type}\` is not a signature genffi can read, and members it cannot read are dropped without a trace. Declare it as \`${prop.name}: (…) => T\`, or move it to an \`export type\` if it is data rather than behavior.`,
        ...at(iface.loc),
      });
    }

    for (const fn of iface.functions) {
      const where = `\`${iface.name}.${fn.name}\``;

      // `@scoped` asserts that this method does not retain the listener it is handed, which
      // is what lets the Java binding manage the registration around the call instead of
      // making the caller hold a token. Both shapes below are the tag saying nothing at all
      // — reported rather than ignored, because a tag that silently does nothing reads as a
      // guarantee the generated code does not actually give.
      if (fn.scoped) {
        if (!fn.params.some((p) => callbacks.has(p.type))) {
          diagnostics.push({
            code: "CB005",
            message: `${where} is \`@scoped\`, but it takes no \`@listener\` parameter — the tag asserts that a listener handed to this method is not retained beyond the call, and there is none to assert it about. Remove it, or add the listener parameter it was meant for.`,
            ...at(fn.loc),
          });
        } else if (folds.has(fn.returnType)) {
          // A fold producer makes no native call at all — it captures its parameters into a
          // chain the *folded* methods replay. There is no call for a registration to be
          // scoped to, and the listener genuinely outlives the producer by construction.
          diagnostics.push({
            code: "CB005",
            message: `${where} is \`@scoped\` and produces the \`@fold\` \`${fn.returnType}\`, so it makes no native call for a registration to be scoped to — the listener is captured into the fold's chain and replayed by every method below it, which is the opposite of not being retained. Remove the tag and let the caller hold the registration.`,
            ...at(fn.loc),
          });
        }
      }

      // A callback that answers back is a **blocking** post: the emitting goroutine parks
      // until the caller's `_Return` arrives. `@throws` is what makes that shape legal, and
      // is the whole of what `twoWay` reads — so a method carrying a value without it is the
      // one shape still refused here. Both halves are named when both apply, because
      // `@optional` on a value-returning method is two reasons rather than one.
      if (iface.callback) {
        const answers = [
          fn.returnType !== "void" && `returns \`${fn.returnType}\``,
          fn.returnOptional && "is `@optional`",
        ].filter(Boolean) as string[];

        if (answers.length > 0 && !fn.throws && !fn.async) {
          diagnostics.push({
            code: "CB001",
            message: `${where} ${answers.join(" and ")} but is not \`@throws\`, and \`${iface.name}\` is a \`@listener\` — a callback that answers back parks the calling goroutine until the answer arrives, and that round trip fails in ways a fire-and-forget one cannot: the registration may already be closed, the queue may have been shut down, and the caller's implementation may throw. Without \`@throws\` there is nowhere to put any of it and the wrapper would have to invent a zero value. Add \`@throws\`, or declare the method \`=> void\` to leave it fire-and-forget.`,
            ...at(fn.loc),
          });
        }

        // The answer crosses **inwards**, which is the direction `checkType` below does not
        // check a return type in — so neither of these is reported by anything else. A
        // `@handle` return means "register a new handle" *outbound*; inbound it would be the
        // caller choosing an index into a table it does not own, unchecked. A `@fold` has no
        // C representation in either direction.
        if (twoWay(fn) && handles.has(fn.returnType)) {
          diagnostics.push({
            code: "CB006",
            message: `${where} answers with \`${fn.returnType}\`, which is a \`@handle\`, and \`${iface.name}\` is a \`@listener\` — a callback's answer travels *inwards*, so this would be the caller picking an index into the library's own handle table rather than the library registering one. Answer with a \`GenApi\` type or a \`GenModel\` type, and let a method on a non-listener interface hand the handle back.`,
            ...at(fn.loc),
          });
        }

        if (twoWay(fn) && folds.has(fn.returnType)) {
          diagnostics.push({
            code: "CB006",
            message: `${where} answers with \`${fn.returnType}\`, which is a \`@fold\`, and \`${iface.name}\` is a \`@listener\` — a fold is a navigation chain the caller replays rather than a value, so it has no C representation to travel back in. Answer with a \`GenApi\` type or a \`GenModel\` type instead.`,
            ...at(fn.loc),
          });
        }

        // Not folded into CB001, because a `Promise` on a listener is a *reasonable* thing to
        // write: it is the author reaching for the answer-back shape and picking the spelling
        // an ordinary method would use for it.
        if (fn.async) {
          diagnostics.push({
            code: "CB002",
            message: `${where} returns a \`Promise\`, but \`${iface.name}\` is a \`@listener\` — the future registry is for *downcalls*, and there is no id for a callback to hand back through it. A callback that has to answer does so by blocking: declare it \`=> ${fn.returnType === "void" ? "void" : fn.returnType}\` with \`@throws\`, or \`=> void\` to leave it fire-and-forget.`,
            ...at(fn.loc),
          });
        }
      }

      for (const param of fn.params) {
        checkType(
          param.type,
          `parameter \`${param.name}\` of ${where}`,
          fn.loc,
          "param",
        );

        // A listener handed to a listener. The proxy would have to register a *second*
        // listener on the caller's behalf and hand back its id, which is the caller's own
        // job — and there is no export for it, because the id crosses inwards only.
        if (iface.callback && callbacks.has(elementOf(param.type))) {
          diagnostics.push({
            code: "CB003",
            message: `parameter \`${param.name}\` of ${where} is a \`@listener\`, and \`${iface.name}\` is one too — a callback cannot carry another listener, because a listener id is allocated by the caller and only ever crosses inwards. Take it on the method that installs \`${iface.name}\` instead.`,
            ...at(fn.loc),
          });
        }

        // Only inside a `@listener`, because these three are locals of the generated proxy
        // and accessor and are in scope nowhere else — reserving them everywhere would
        // reject `args` and `recv` on an ordinary method that has never met them.
        if (iface.callback && callbackReserved.has(param.name)) {
          diagnostics.push({
            code: "API009",
            message: `parameter \`${param.name}\` of ${where} collides with an identifier the generated callback proxy or arguments accessor introduces (${[...callbackReserved].join(", ")}) — rename it.`,
            ...at(fn.loc),
          });
        }

        // Only on a method that answers back, whose proxy parks for an answer and unpacks it.
        // A fire-and-forget proxy declares none of these, so the narrower rule is the honest
        // one — see `answerReserved`.
        if (iface.callback && twoWay(fn) && answerReserved.has(param.name)) {
          diagnostics.push({
            code: "API009",
            message: `parameter \`${param.name}\` of ${where} collides with an identifier the generated proxy introduces for a callback that answers back (${[...answerReserved].join(", ")}) — rename it, or drop \`@throws\` to leave the method fire-and-forget, where none of them is declared.`,
            ...at(fn.loc),
          });
        }

        if (param.type === "void") {
          diagnostics.push({
            code: "API008",
            message: `parameter \`${param.name}\` of ${where} is \`void\` — \`void\` is a return type only.`,
            ...at(fn.loc),
          });
        }

        if (reservedNames.has(param.name)) {
          diagnostics.push({
            code: "API009",
            message: `parameter \`${param.name}\` of ${where} collides with an identifier the generated wrapper introduces (${[...reservedNames].join(", ")}) — rename it.`,
            ...at(fn.loc),
          });
        }
      }

      checkType(fn.returnType, `the return type of ${where}`, fn.loc);

      if (fn.async) {
        // A method producing a `@fold` is not exported at all — it contributes a link in
        // a navigation chain and has no C-representable return value. There is therefore
        // nothing for a future id to stand in for, and the `await` would have to hand
        // back an object that never crosses the boundary.
        if (folds.has(fn.returnType)) {
          diagnostics.push({
            code: "ASY003",
            message: `${where} returns \`Promise<${fn.returnType}>\`, but \`${fn.returnType}\` is a \`@fold\` — a fold-producing method has no C export of its own, so there is nothing to await. Make the method synchronous; the fold's own methods can each be async instead.`,
            ...at(fn.loc),
          });
        }

        // The closer is recognized structurally — one `@handle` parameter, returning
        // void — and the handle table slot is released by the export that runs it. Made
        // async, the slot would stay live until the caller happened to await, and a
        // caller that never awaited would leak it with no way left to notice.
        if (
          fn.params.length === 1 &&
          handles.has(fn.params[0].type) &&
          fn.returnType === "void"
        ) {
          diagnostics.push({
            code: "ASY004",
            message: `${where} is a closer — one \`@handle\` parameter returning void — and closers cannot be async, because the handle slot is released by the call and an awaited release leaves it live for an unbounded time. Return \`void\` rather than \`Promise<void>\`, and do the asynchronous teardown behind it in Go.`,
            ...at(fn.loc),
          });
        }
      }

      // An async method exports a *pair*, so it claims two symbols rather than one. Both
      // go in the map: the flat C namespace means an async `resolve` and a sync
      // `resolveStart` on the same interface would otherwise collide silently in the
      // emitted wrapper, having each passed this check on its own.
      // A `@listener` method exports no downcall at all — what it claims is the arguments
      // accessor the caller collects through, which lands in the same flat C namespace and
      // can collide with an ordinary method just as readily. One that answers back claims a
      // second, exactly as an async method claims both halves of its pair.
      const symbols = iface.callback
        ? [
            `${iface.name}_${upperFirst(fn.name)}_Args`,
            ...(twoWay(fn)
              ? [`${iface.name}_${upperFirst(fn.name)}_Return`]
              : []),
          ]
        : fn.async
          ? [
              `${iface.name}_${upperFirst(fn.name)}_Start`,
              `${iface.name}_${upperFirst(fn.name)}_Await`,
            ]
          : [`${iface.name}_${upperFirst(fn.name)}`];

      for (const symbol of symbols) {
        const previous = exported.get(symbol);
        if (previous) {
          diagnostics.push({
            code: "API010",
            message: `${where} and \`${previous}\` both export the C symbol \`${symbol}\` — the C symbol namespace is flat, so method names must stay distinct once capitalized. An async method claims both \`_Start\` and \`_Await\`.`,
            ...at(fn.loc),
          });
        } else {
          exported.set(symbol, `${iface.name}.${fn.name}`);
        }
      }
    }
  }

  // A listener reaches the library exactly one way: as a parameter. One nothing takes can
  // never be registered against anything, so its proxy is dead code and its accessors are
  // exports no caller can reach — the same dead end `HDL001` reports for a `@handle` no
  // method returns.
  for (const iface of interfaces.filter((i) => i.callback)) {
    const taken = interfaces.some(
      (other) =>
        !other.callback &&
        other.functions.some((fn) =>
          fn.params.some((p) => p.type === iface.name),
        ),
    );

    if (!taken) {
      diagnostics.push({
        code: "CB004",
        message: `\`${iface.name}\` is a \`@listener\` that no method takes as a parameter, so nothing can ever install one — the generated proxy is unreachable and its \`_Args\` accessors are exports no caller has an id for. Add a parameter of type \`${iface.name}\` to the method that should report through it.`,
        ...at(iface.loc),
      });
    }
  }

  diagnostics.push(
    ...validateFolds(interfaces, Boolean(cfg.java?.api || cfg.ts?.api)),
  );

  if (cfg.java?.api) {
    diagnostics.push(...validateJavaNames(api));
  }

  if (cfg.ts?.api) {
    diagnostics.push(...validateNodeNames(api));

    if (
      (api.models ?? []).length > 0 &&
      api.modelNamespace?.exported === false
    ) {
      diagnostics.push({
        code: "NODE002",
        message:
          "The Node binding imports the `GenModel` types it names from the definitions file, so `GenModel` has to be exported from a module — write `export namespace GenModel`.",
        ...at(api.modelNamespace.loc),
      });
    }
  }

  return diagnostics;
};

/**
 * Names that are legal TypeScript and reserved Java. Only the Java target can be broken
 * by one, so this runs only when it is configured — otherwise a perfectly good Go-only
 * definitions file would start reporting problems it does not have.
 *
 * Same treatment as `API009` gives the wrapper's own reserved names: reported, not
 * renamed. A generator that silently rewrote `class` to `class_` would put a name in the
 * public Java API that appears nowhere in the source of truth.
 */
const validateJavaNames = (api: ApiType): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];

  const check = (name: string, what: string, loc?: Loc) => {
    if (javaReserved.has(name)) {
      diagnostics.push({
        code: "JAVA001",
        message: `${what} is named \`${name}\`, which is reserved in Java — the generated binding would not compile. Rename it.`,
        ...at(loc),
      });
    }
  };

  for (const struct of api.structs) {
    check(struct.name, `struct \`${struct.name}\``, struct.loc);

    for (const prop of struct.properties) {
      check(prop.name, `property \`${struct.name}.${prop.name}\``, struct.loc);
    }
  }

  for (const e of api.enums) {
    check(e.name, `enum \`${e.name}\``, e.loc);

    for (const member of e.properties) {
      check(member.name, `member \`${e.name}.${member.name}\``, e.loc);
    }
  }

  for (const iface of api.interfaces) {
    check(iface.name, `interface \`${iface.name}\``, iface.loc);

    for (const fn of iface.functions) {
      check(fn.name, `method \`${iface.name}.${fn.name}\``, fn.loc);

      for (const param of fn.params) {
        check(
          param.name,
          `parameter \`${param.name}\` of \`${iface.name}.${fn.name}\``,
          fn.loc,
        );
      }
    }
  }

  return diagnostics;
};

/**
 * Names the Node binding's `api.ts` declares or uses itself. A `GenApi` type of one of these
 * names is legal TypeScript and still breaks the binding: it shadows the global, or collides
 * with what the module exports beside it. Reported for the reason JAVA001 is, rather than
 * renamed.
 */
export const nodeReserved = new Set([
  "FfiError",
  "Registration",
  "Object",
  "Promise",
  "Symbol",
  "Uint8Array",
  "Disposable",
  "AsyncDisposable",
  "GenModel",
]);

const validateNodeNames = (api: ApiType): Diagnostic[] =>
  [...api.structs, ...api.enums, ...api.interfaces]
    .filter((declared) => nodeReserved.has(declared.name))
    .map((declared) => ({
      code: "NODE001",
      message: `\`${declared.name}\` is a name the generated Node binding already uses — declaring it in \`GenApi\` would shadow it or collide with it, and the binding would not compile. Rename it.`,
      ...at(declared.loc),
    }));

type Producer = {
  iface: InterfaceType;
  method: string;
  params: VarType[];
};

const validateFolds = (
  interfaces: InterfaceType[],
  /** A Java or Node binding is configured: both hold the root handle in a field. */
  bindings: boolean,
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const byName = new Map(interfaces.map((i) => [i.name, i]));

  // The first producer of each folded type — the one whose chain the generator records.
  // Walked in `foldOrder`, which is the order the generators walk, so "first" means the
  // same thing here as it does in `bridgeToLang`: a fold whose producer is itself a fold
  // moves down, and reporting the other producer would then name the wrong one.
  const producers = new Map<string, Producer>();

  foldOrder(interfaces).forEach((iface) => {
    for (const fn of iface.functions) {
      const target = byName.get(fn.returnType);
      if (!target?.fold) {
        continue;
      }

      const existing = producers.get(fn.returnType);
      if (existing) {
        diagnostics.push({
          code: "FOLD001",
          message: `\`@fold\` interface \`${fn.returnType}\` is produced by both \`${existing.iface.name}.${existing.method}\` and \`${iface.name}.${fn.name}\` — only one navigation chain can be recorded per folded type, so every \`${fn.returnType}_*\` export reaches it through \`${existing.iface.name}\` and the other path does not exist at the C boundary at all. Give each parent its own folded type. (An inherited method counts: \`extends\` re-emits the parent's producer under the child's name.)`,
          ...at(fn.loc),
        });
        continue;
      }

      producers.set(fn.returnType, {
        iface,
        method: fn.name,
        params: fn.params,
      });
    }
  });

  for (const iface of interfaces) {
    if (iface.handle && !producers.has(iface.name)) {
      const returned = interfaces.some((other) =>
        other.functions.some((fn) => fn.returnType === iface.name),
      );

      if (!returned) {
        diagnostics.push({
          code: "HDL001",
          message: `\`@handle\` interface \`${iface.name}\` is not returned by any method — no handle can ever be created, so none of its exports is reachable. Add a factory on a \`@singleton\`.`,
          ...at(iface.loc),
        });
      }
    }

    if (!iface.fold) {
      continue;
    }

    const producer = producers.get(iface.name);

    if (!producer) {
      diagnostics.push({
        code: "FOLD002",
        message: `\`@fold\` interface \`${iface.name}\` is not returned by any method — a folded interface is reached only through the method that produces it, so its exports would reference an unassigned \`folded\`.`,
        ...at(iface.loc),
      });
      continue;
    }

    // FOLD003 lived here: a fold declared above its producer used to read a chain that had
    // not been recorded yet. `foldOrder` now orders the walk instead, so declaration order
    // no longer decides anything and the rule has been retired (#50). The code is not
    // reused — see docs/guide/validation.md.

    // A folded method's signature is the whole chain's parameters followed by its own,
    // so a name repeated anywhere down the chain emits duplicate Go parameters.
    const chain: VarType[] = [];
    let root: InterfaceType | undefined;
    for (
      let current: Producer | undefined = producer;
      current;
      current = producers.get(current.iface.name)
    ) {
      chain.unshift(...current.params);
      if (!current.iface.fold) {
        root = current.iface;
        break;
      }
    }

    // The generated Java and Node fold classes hold one field per chain parameter *and* one
    // for the root handle, named after its type — `Store` becomes `store` (`chainField` in
    // `src/java/api.ts` and `src/js/api.ts`). A declared parameter of that name collides
    // with it, and the class comes out with two fields of one name.
    //
    // Only the bindings have such a field: the Go signature calls the handle `handle`,
    // which API009 already reserves. So this half runs only when the binding is
    // configured, on the same reasoning as JAVA001 — a Go-only definitions file must not
    // start reporting a problem it does not have (#66).
    const handleField =
      bindings && root?.handle ? firstLetterToLowerCase(root.name) : undefined;

    for (const fn of iface.functions) {
      const seen = new Map<string, number>();
      for (const param of [...chain, ...fn.params]) {
        seen.set(param.name, (seen.get(param.name) ?? 0) + 1);
      }

      const duplicates = [...seen.entries()]
        .filter(([, count]) => count > 1)
        .map(([paramName]) => paramName);

      if (duplicates.length > 0) {
        diagnostics.push({
          code: "FOLD004",
          message: `the call chain for \`${iface.name}.${fn.name}\` repeats the parameter ${duplicates.map((d) => `\`${d}\``).join(", ")} — a folded method takes the chain's parameters followed by its own, so the generated Go would declare the same name twice. Rename one of them.`,
          ...at(fn.loc),
        });
      }

      if (
        handleField &&
        [...chain, ...fn.params].some((p) => p.name === handleField)
      ) {
        diagnostics.push({
          code: "FOLD004",
          message: `the call chain for \`${iface.name}.${fn.name}\` uses the parameter \`${handleField}\`, which is also the field the generated Java and Node classes for \`${iface.name}\` hold their \`${root?.name}\` handle in — each class would declare two fields of that name. Rename the parameter.`,
          ...at(fn.loc),
        });
      }
    }
  }

  return diagnostics;
};

// ---------------------------------------------------------------------------
// GenModel
// ---------------------------------------------------------------------------

/**
 * A type as the *language-neutral* mapper renders it — `string`, `array<Config/Store>`,
 * `optional<integer>`. Enough to tell whether two declarations of one property are the
 * same declaration to every target, and no more: which language spells it `Double` or
 * `float64` cannot be the difference that decides.
 */
const neutralType = (entry: unknown): string =>
  getType(entry as any, (type, inner) => (inner ? `${type}<${inner}>` : type));

/**
 * `extends`, once the schema pass has recorded it. Five ways it can be wrong, all of them
 * quiet: four would emit code that does not compile, and the fifth (a second base) would
 * emit code that compiles while ignoring half of what was written.
 */
const validateInheritance = (
  definitions: Record<string, any>,
  namespaces: string[],
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const bases = new Map<string, TypeRef[]>();

  for (const ns of namespaces) {
    if (ns === constsNs || ns === enumsNs) {
      continue;
    }

    for (const [name, member] of Object.entries<any>(definitions[ns] ?? {})) {
      const refs = baseRefs(member);

      if (refs.length === 0) {
        continue;
      }

      bases.set(`${ns}/${name}`, refs);
      const self = `\`GenModel.${ns}.${name}\``;

      if (refs.length > 1) {
        diagnostics.push({
          code: "MDL009",
          message: `${self} extends ${refs.map((ref) => `\`${ref.ref.replace("/", ".")}\``).join(" and ")} — only the first is rendered, as an embedded struct in Go and an implemented interface in Java. Declare the rest of the properties on the type itself.`,
        });
      }

      const [ref] = refs;
      const dotted = `\`${ref.ref.replace("/", ".")}\``;
      const base = lookupRef(definitions, ref);

      if (!base || !namespaces.includes(ref.ns)) {
        diagnostics.push({
          code: "MDL006",
          message: `${self} extends ${dotted}, which the model does not declare — a base is a \`GenModel.<Namespace>.<Type>\` in \`cfg.source\`, and a type imported from another file is invisible to the model pass (MDL002).`,
        });
        continue;
      }

      if (ref.ns === constsNs || ref.ns === enumsNs) {
        diagnostics.push({
          code: "MDL006",
          message: `${self} extends ${dotted}, which is in a reserved namespace — \`${constsNs}\` and \`${enumsNs}\` become identifiers rather than types, so there is no record or struct to inherit from.`,
        });
        continue;
      }

      // `interface` is one of genffi's own schema annotations, so it is not on `Definition`.
      if ((base as { interface?: unknown }).interface) {
        diagnostics.push({
          code: "MDL007",
          message: `${self} extends ${dotted}, which is annotated \`@interface\` — that marks the namespace's polymorphic base, which is a Go interface and carries no fields to inherit. Extend a plain type, and let the \`@interface\` base go on describing what the members have in common.`,
        });
        continue;
      }

      for (const [key, entry] of Object.entries<any>(base.properties ?? {})) {
        const own = member.properties?.[key];

        if (
          own === undefined ||
          sameSchema(entry, own) ||
          neutralType(entry) === neutralType(own)
        ) {
          continue;
        }

        diagnostics.push({
          code: "MDL010",
          message: `${self} redeclares \`${key}\` as \`${neutralType(own)}\`, but ${dotted} declares it as \`${neutralType(entry)}\` — the Java supertype is an interface, and a record cannot implement \`${neutralType(entry)} ${key}()\` with an accessor of another type. Narrow it to a \`const\` of the same type, or rename it.`,
        });
      }
    }
  }

  // Nothing recurses over a base — each type embeds or implements its direct one — so a
  // cycle is not an infinite loop here. It is an infinite *type*, which Go rejects as
  // `invalid recursive type` and Java as a cyclic inheritance error, both of them in
  // generated code the author cannot fix without being told what to look at.
  for (const [child] of bases) {
    const seen = new Set<string>([child]);
    let current = child;

    for (;;) {
      const next = bases.get(current)?.[0]?.ref;

      if (!next) {
        break;
      }
      if (seen.has(next)) {
        if (next === child) {
          diagnostics.push({
            code: "MDL008",
            message: `\`GenModel.${child.replace("/", ".")}\` inherits from itself, through ${[...seen].map((step) => `\`${step.replace("/", ".")}\``).join(" -> ")} — nothing can be generated for a cycle.`,
          });
        }
        break;
      }

      seen.add(next);
      current = next;
    }
  }

  return diagnostics;
};

export const validateModel = (
  schema: { obj: any; namespaces: string[] },
  cfg: Cfg,
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  const definitions: Record<string, any> = schema.obj?.definitions ?? {};
  // `cfg.java.pkg`, not `cfg.java`: the Java target has two independent halves and only
  // the `GenModel` one is selected here. A config asking for `java.api` alone needs no
  // model at all, and reporting MDL001 for it told the author to declare a `GenModel`
  // that nothing would read. `ts` likewise: with `ts.api` and no `schema` it emits only the
  // binding, which needs no model either.
  const modelTargets = [
    cfg.schema && "schema",
    cfg.ts && !cfg.ts.api && "ts",
    cfg.java?.pkg && "java",
    cfg.go?.model && "go.model",
  ].filter(Boolean) as string[];

  if (modelTargets.length === 0) {
    return diagnostics;
  }

  if (schema.namespaces.length === 0) {
    diagnostics.push({
      code: "MDL001",
      message: `no \`GenModel\` namespaces found, but ${modelTargets.map((t) => `\`${t}\``).join(", ")} ${modelTargets.length === 1 ? "is" : "are"} configured — declare \`namespace GenModel { export namespace <Ns> { … } }\`, or drop the target.`,
    });

    return diagnostics;
  }

  // A type declared directly under `GenModel` reaches `schema.json` but is not a
  // namespace member, and the Java and Go model generators only walk namespaces — so
  // it silently produces no record and no struct.
  for (const [key, value] of Object.entries(definitions)) {
    if (
      schema.namespaces.includes(key) ||
      !value ||
      typeof value !== "object"
    ) {
      continue;
    }

    diagnostics.push({
      code: "MDL002",
      message: `\`GenModel.${key}\` is not inside a namespace — it appears in the JSON Schema but the Java and Go model targets only emit namespace members, so nothing is generated for it. Wrap it: \`namespace GenModel { export namespace <Ns> { export type ${key} = … } }\`.`,
    });
  }

  for (const ns of schema.namespaces) {
    if (ns === constsNs || ns === enumsNs) {
      continue;
    }

    // The base is found by its `@interface` annotation, not by being called `Base`. It
    // used to be the literal string, which made this rule blind to a base under any other
    // name — while every emitter that reads the same thing (`src/java/index.ts`,
    // `src/go/model.ts`, `src/js/index.ts`) already went by the annotation. The name is
    // no longer part of the contract at all, so there is nothing left for it to be.
    const members: Record<string, any> = definitions[ns] ?? {};
    const found = Object.entries(members).find(([, m]) => m?.interface);

    if (!found?.[1]?.discriminator) {
      continue;
    }

    const [baseName, base] = found;
    const discriminator = base.discriminator as string;

    for (const [name, member] of Object.entries(members)) {
      if (name === baseName || !member?.properties) {
        continue;
      }

      if (!Object.hasOwn(member.properties, discriminator)) {
        diagnostics.push({
          code: "MDL003",
          message: `\`GenModel.${ns}.${name}\` has no \`${discriminator}\` property, but \`${ns}.${baseName}\` is annotated \`@discriminator ${discriminator}\` — polymorphic dispatch cannot tell it apart from its siblings.`,
        });
      }
    }
  }

  diagnostics.push(...validateInheritance(definitions, schema.namespaces));

  // MDL004 and MDL005 stood here and are retired. Both reported that a namespace or base
  // *named something other than* `Command` / `Base` would silently get no `validate<Ns>`
  // dispatcher — a warning about a naming convention that no longer exists: a dispatcher
  // is now emitted for every namespace whose `@interface` base carries a
  // `@discriminator`, and the absence of one is a fact about the model rather than a
  // mistake in it. Their numbers are not reused.

  return diagnostics;
};
