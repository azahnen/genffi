import * as ts from "typescript";
import * as TJS from "typescript-json-schema";

export type BasicType =
  | "boolean"
  | "number"
  | "bigint"
  | "int"
  | "string"
  | "Uint8Array"
  | "void";

export const basicTypes: BasicType[] = [
  "boolean",
  "number",
  "bigint",
  "int",
  "string",
  "Uint8Array",
  "void",
];

/**
 * Basic types that exist only as a *marker alias* the consumer declares, because
 * TypeScript has no syntax of its own for them. `number` is the only numeric type in
 * the language, so a 32-bit integer needs a name genffi can recognize (#8).
 *
 * The alias has to be **branded** — `number & { readonly __int: unique symbol }` — and
 * the brand is what makes it work: `tc.typeToString` resolves a plain `type int =
 * number` straight back to `number`, so an unbranded alias is invisible to the
 * extractor and would silently degrade to `float64`. An intersection carries an
 * `aliasSymbol`, so it prints under its own name in every position — struct property,
 * array element, parameter and return type alike, which is what made a JSDoc tag
 * unnecessary.
 */
export const markerTypes: BasicType[] = ["int"];

/** A declared marker alias, and whether its brand survived type printing. */
export type MarkerType = { name: string; branded: boolean; loc?: Loc };

// `tc.typeToString` prints a type's arguments, and since the TypeScript 5.7 libs
// `Uint8Array` is generic — it prints as `Uint8Array<ArrayBufferLike>`. That name is
// capitalized, so it sails past the "assume any capitalized name is a declared custom
// type" fall-through in `typeToLang` and reaches the emitters verbatim as
// `C.Uint8Array<ArrayBufferLike>`, a C type nothing declares; it also misses the exact
// string comparisons in `needsLength` and in every language mapper, so the length
// companion that makes byte payloads null-safe is silently dropped too.
//
// Strip the argument list from the *basic* types only. A genuine generic keeps its
// `<…>` so that validation can report it as unsupported rather than let it be mangled
// into a plausible-looking struct name — which is the very bug being fixed here.
const basicTypeArguments = new RegExp(
  `\\b(${basicTypes.join("|")})<[^<>]*>`,
  "g",
);

export const normalizeTypeName = (type: string): string =>
  type.replaceAll(basicTypeArguments, "$1");

export type BasicArrayType =
  | "boolean[]"
  | "number[]"
  | "bigint[]"
  | "int[]"
  | "string[]";

export type CustomType = Capitalize<string>;

export type Type = BasicType | BasicArrayType | CustomType;

export type VarType = { name: string; type: Type; enum?: boolean };

/** Where a declaration sits in the source, so a diagnostic can point at it. */
export type Loc = { file: string; line: number };

export type FunctionType = {
  name: string;
  params: VarType[];
  /**
   * The type that crosses the boundary. For an `async` function this is the type the
   * declared `Promise` resolves to, not the `Promise` itself — see `unwrapPromise`.
   */
  returnType: Type;
  returnOptional: boolean;
  throws: boolean;
  /**
   * Declared as returning a `Promise`. Orthogonal to `throws` and `returnOptional`: an
   * async function still reports its error through `cerr` and its presence through
   * `cok`, only later. The C ABI splits it into a `_Start` that returns a future id and
   * an `_Await` that produces the value — see `exportsOf`.
   */
  async: boolean;
  loc?: Loc;
};

export type InterfaceType = {
  name: string;
  singleton: boolean;
  handle: boolean;
  fold: boolean;
  functions: FunctionType[];
  /**
   * Members whose printed signature `parseFunction` could not read at all, and which
   * are therefore absent from `functions`. Recorded rather than discarded so that the
   * omission can be reported instead of silently shrinking the generated FFI.
   */
  dropped?: VarType[];
  loc?: Loc;
};

export type StructType = {
  name: string;
  properties: VarType[];
  loc?: Loc;
};

export type ApiType = {
  interfaces: InterfaceType[];
  structs: StructType[];
  enums: StructType[];
  /** Marker aliases the source declares — see `markerTypes`. */
  markers?: MarkerType[];
};

export const generateApi = (source: string): ApiType =>
  analyzeSource(source).api;

/**
 * The options both passes build their `ts.Program` with. Shared rather than repeated,
 * because the two have to agree: they read the same file, and an option that changes
 * what typechecks in one changes what the other emits from it.
 *
 * `skipLibCheck` is not a style preference. The moment a definitions file imports
 * anything from genffi — `import type { Cfg }`, so that the config next to the
 * declarations is typed — the program pulls in `build/index.d.ts`, and through the
 * re-exported `Definition` it pulls in the whole of `typescript.d.ts`. Without
 * `skipLibCheck` that file is typechecked against the default ES5 lib and produces
 * several hundred `Cannot find name 'Map'` errors: `buildGenerator` returns null and the
 * run dies as `Failed to create schema generator`, with nothing pointing at the import
 * that caused it. Worse, whether it happens at all depends on the working directory the
 * driver is run from, so it surfaces intermittently.
 *
 * `moduleResolution` is deliberately left at the default. genffi resolves as node10,
 * through the top-level `types` field, and asking for `bundler` here would look for a
 * `types` condition in `exports` instead.
 */
export const compilerOptions: ts.CompilerOptions = {
  strictNullChecks: true,
  skipLibCheck: true,
};

/**
 * The extraction plus the TypeScript diagnostics for the same program. Neither pass
 * used to look at them, so a definitions file that does not typecheck produced
 * silently degraded output — an unresolved type prints as `any` or as the bare
 * identifier and sails through as a custom type. Exposed separately from
 * `generateApi` so that reading them costs no second `ts.Program`.
 */
export const analyzeSource = (
  source: string,
): { api: ApiType; diagnostics: ts.Diagnostic[] } => {
  const program = TJS.getProgramFromFiles(
    [source],
    compilerOptions,
    "./",
  ) as unknown as ts.Program;

  const sourceFile = program
    .getSourceFiles()
    .find((f) => f.fileName.endsWith(source.replace(/^\.\//, "")));

  return {
    api: analyze(program),
    diagnostics: [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ],
  };
};

const analyze = (program: ts.Program): ApiType => {
  const typeChecker = program.getTypeChecker();
  const interfaces: InterfaceType[] = [];
  const structs: StructType[] = [];
  const enums: StructType[] = [];
  const markers: MarkerType[] = [];

  const locOf = (node: ts.Node): Loc => {
    const file = node.getSourceFile();

    return {
      file: file.fileName,
      line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    };
  };

  function inspect(node: ts.Node, tc: ts.TypeChecker) {
    if (node.kind === ts.SyntaxKind.InterfaceDeclaration) {
      const symbol: ts.Symbol = (<any>node).symbol;
      const nodeType = tc.getTypeAtLocation(node);
      const fullyQualifiedName = tc.getFullyQualifiedName(symbol);
      const typeName = fullyQualifiedName.replace(/".*"\./, "");
      const name = typeName;
      if (name.startsWith("GenApi.")) {
        const functions: FunctionType[] = [];
        const dropped: VarType[] = [];

        for (const prop of nodeType.getProperties()) {
          const propType = tc.getTypeOfSymbolAtLocation(prop, node);
          const propDocTags = prop.getJsDocTags(tc);
          const propTypeName = normalizeTypeName(tc.typeToString(propType));

          const parsed = parseFunction(
            prop.getName(),
            propTypeName,
            propDocTags,
          );

          if (parsed) {
            const decl = prop.declarations?.[0];
            functions.push(decl ? { ...parsed, loc: locOf(decl) } : parsed);
          } else {
            dropped.push({ name: prop.getName(), type: propTypeName as Type });
          }
        }

        const docTags = symbol.getJsDocTags(tc);

        interfaces.push({
          name: name.replace("GenApi.", ""),
          singleton: docTags.some((tag) => tag.name === "singleton"),
          handle: docTags.some((tag) => tag.name === "handle"),
          fold: docTags.some((tag) => tag.name === "fold"),
          functions,
          ...(dropped.length > 0 ? { dropped } : {}),
          loc: locOf(node),
        });
      }
    } else if (node.kind === ts.SyntaxKind.TypeAliasDeclaration) {
      const symbol: ts.Symbol = (<any>node).symbol;
      const nodeType = tc.getTypeAtLocation(node);
      const fullyQualifiedName = tc.getFullyQualifiedName(symbol);
      const typeName = fullyQualifiedName.replace(/".*"\./, "");
      const name = typeName;

      const local = name.replace("GenApi.", "");

      // A marker alias is a *type*, not a struct: `int` resolves to `number` plus a
      // phantom brand property, so emitting it would produce a bogus struct named
      // `int` whose fields are `Number`'s methods. Record whether the brand took —
      // an unbranded alias prints as `number` and is otherwise undetectable (#8).
      if (
        name.startsWith("GenApi.") &&
        markerTypes.includes(local as BasicType)
      ) {
        markers.push({
          name: local,
          branded: tc.typeToString(nodeType) === local,
          loc: locOf(node),
        });
      } else if (name.startsWith("GenApi.")) {
        const props = nodeType
          .getProperties()
          .map((prop) => {
            const propType = tc.getTypeOfSymbolAtLocation(prop, node);
            const propTypeName = normalizeTypeName(tc.typeToString(propType));

            return {
              name: prop.getName(),
              type: propTypeName as Type,
            };
          })
          .filter((f) => f !== null);

        structs.push({
          name: name.replace("GenApi.", ""),
          properties: props,
          loc: locOf(node),
        });
      }
    } else if (node.kind === ts.SyntaxKind.EnumDeclaration) {
      const symbol: ts.Symbol = (<any>node).symbol;
      const fullyQualifiedName = tc.getFullyQualifiedName(symbol);
      const typeName = fullyQualifiedName.replace(/".*"\./, "");
      const name = typeName;
      if (name.startsWith("GenApi.")) {
        const props: VarType[] = [];

        for (const [key, value] of symbol.exports?.entries() || []) {
          const propDecl = value.valueDeclaration?.getText() || "";
          const propType =
            propDecl.includes("=") && propDecl.includes('"')
              ? "string"
              : "number";
          props.push({ name: key as string, type: propType, enum: false });
        }

        enums.push({
          name: name.replace("GenApi.", ""),
          properties: props,
          loc: locOf(node),
        });
      }
    } else {
      ts.forEachChild(node, (n) => inspect(n, tc));
    }
  }

  program.getSourceFiles().forEach((sourceFile, _sourceFileIdx) => {
    inspect(sourceFile, typeChecker);
  });

  // `enum` flags are resolved here rather than during the walk: `inspect` visits
  // declarations in source order, so a struct or interface that names an enum may
  // well be reached before the enum itself. Resolving against the finished
  // registry is what makes the result independent of declaration order.
  const enumNames = new Set(enums.map((e) => e.name));
  const resolve = (v: VarType): VarType => ({
    ...v,
    enum: enumNames.has(v.type),
  });

  return {
    interfaces: interfaces.map((i) => ({
      ...i,
      functions: i.functions.map((f) => ({
        ...f,
        params: f.params.map(resolve),
      })),
    })),
    structs: structs.map((s) => ({
      ...s,
      properties: s.properties.map(resolve),
    })),
    enums,
    ...(markers.length > 0 ? { markers } : {}),
  };
};

const _toC = (f: FunctionType): string => {
  const params = f.params
    .map((p) => `const ${toCType(p.type)} ${p.name}`)
    .join(", ");

  return `${toCType(f.returnType)} ${f.name}(${params});`;
};

const toCType = (type: string): string => {
  if (type === "boolean") {
    return "bool";
  }
  if (type === "string") {
    return "char*";
  }
  if (type === "bigint") {
    return "long long int";
  }
  if (type === "Uint8Array") {
    return "char*";
  }
  throw new Error(`Unknown type: ${type}`);
};

const _toJavaType = (type: string): string => {
  if (type === "boolean") {
    return "boolean";
  }
  if (type === "string") {
    return "String";
  }
  if (type === "bigint") {
    return "long";
  }
  if (type === "Uint8Array") {
    return "byte[]";
  }
  throw new Error(`Unknown type: ${type}`);
};

/**
 * A `Promise<T>` return, which is how asynchrony is spelled in a definitions file.
 *
 * Applied *after* `normalizeTypeName`, which is what makes the single-argument
 * assumption hold: since the TypeScript 5.7 libs `Uint8Array` is itself generic, so
 * `Promise<Uint8Array>` prints as `Promise<Uint8Array<ArrayBufferLike>>` and only
 * becomes a one-argument generic once the inner argument list has been stripped.
 */
const promiseReturn = /^Promise<(.*)>$/;

/**
 * Split a printed return type into the type that actually crosses the boundary and
 * whether it was wrapped in a `Promise`.
 *
 * The unwrap is deliberately *one* level deep. A `Promise<Promise<T>>` therefore comes
 * back still naming `Promise`, and anything still naming `Promise` after extraction is
 * malformed by construction — which is exactly the test `validateApi` applies to report
 * **ASY002**, rather than each caller re-deriving what a well-formed promise looks like.
 */
export const unwrapPromise = (
  returnType: string,
): { returnType: string; async: boolean } => {
  const match = returnType.match(promiseReturn);

  return match
    ? { returnType: match[1], async: true }
    : { returnType, async: false };
};

/** Whether a printed type still names `Promise`, i.e. one `unwrapPromise` cannot read. */
export const isUnreadablePromise = (type: string): boolean =>
  type === "Promise" || type.startsWith("Promise<");

const parseFunction = (
  name: string,
  body: string,
  docTags: ts.JSDocTagInfo[],
): FunctionType | null => {
  const functionRegex = /\(([^)]*)\)\s*=>\s*([^\s]+)/;
  const match = body.match(functionRegex);
  if (match) {
    const params =
      match[1].length === 0
        ? []
        : match[1].split(",").map((param) => {
            const [name, type] = param
              .trim()
              .split(":")
              .map((p) => p.trim());
            return {
              name,
              type: type as Type,
            };
          });
    const { returnType, async } = unwrapPromise(match[2]);

    const throws = docTags.some((tag) => tag.name === "throws");
    const returnOptional = docTags.some((tag) => tag.name === "optional");

    return {
      name,
      params,
      returnType: returnType as Type,
      returnOptional,
      throws,
      async,
    };
  }
  return null;
};
