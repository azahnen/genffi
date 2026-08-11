import * as ts from "typescript";
import * as TJS from "typescript-json-schema";

import { compilerOptions } from "../common/api.js";
import { extendsKeyword } from "../common/schema.js";
import { GENERATED } from "../common/generated.js";
import type { Result } from "../common/io.js";

export type SchemaResult = Result & { obj: any; namespaces: string[] };

export const generateJsonSchema = (
  name: string,
  source: string,
  fileName: string = "schema",
): SchemaResult => {
  const schema = generate(source);

  return {
    name,
    obj: schema.js,
    namespaces: schema.namespaces,
    files: [{ path: `${fileName}.json`, content: schema.string }],
  };
};

export const validationKeywordsBoolean = [
  "hide",
  "optional",
  "interface",
  "javaContextInit",
];
export const validationKeywordsString = ["discriminator", extendsKeyword];

const generate = (source: string) => {
  // optionally pass argument to schema generator
  const settings: TJS.PartialArgs = {
    required: true,
    noExtraProps: true,
    //id: "Xtracfg",
    validationKeywords: [
      ...validationKeywordsBoolean,
      ...validationKeywordsString,
    ],
    ref: true,
    aliasRef: true,
    //titles: true,
    //constAsEnum: true,
  };

  const program = TJS.getProgramFromFiles(
    [source],
    compilerOptions as TJS.CompilerOptions,
    "./",
  );

  const generator = TJS.buildGenerator(program, settings);

  if (!generator) {
    throw new Error("Failed to create schema generator");
  }

  const bases = collectInheritance(program);
  const propertyKeywords = collectPropertyKeywords(program);

  const symbols = generator
    .getMainFileSymbols(program)
    .filter((s) => s.startsWith("GenModel."));
  //.getUserSymbols()
  //.filter((s) => !s.endsWith("_1") && s.startsWith("GenModel."));

  const schema = generator.getSchemaForSymbols(symbols, true, true);

  const namespaces = Array.from(
    new Set(
      symbols
        .filter((s) => s.split(".").length >= 3)
        .map((s) => s.split(".")[1]),
    ),
  );

  const fixed = fix(schema, namespaces, bases);

  restorePropertyKeywords(fixed, propertyKeywords, bases);

  // JSON has no comments, so the banner every other target carries goes in the one
  // annotation the format does have. `$comment` is standard draft-07 and validators
  // ignore it — ajv included, which is what the generated `validate.ts` runs on.
  // Emitted first so it is the first thing in the file, as it is everywhere else.
  const fixedSchema = {
    $comment: GENERATED,
    ...fixed,
  };

  return {
    js: fixedSchema,
    string: JSON.stringify(fixedSchema, null, 2),
    namespaces,
  };
};

/**
 * `interface B extends A` and `type B = A & {…}`, as the author wrote them.
 *
 * `typescript-json-schema` resolves inherited members into the subtype's own properties
 * and emits no `allOf`, so by the time there is a schema the relation is gone — it has to
 * be read off the AST, and the program TJS was built from is right here. The depth rule
 * (MDL002) is what makes one walk enough: every model type is a `GenModel.<Ns>.<Type>`,
 * so nesting deeper than that is not something to recurse into.
 *
 * Names are resolved textually rather than through the type checker, which is exactly as
 * far as the rest of the model pipeline reaches: a base is either a sibling in the same
 * namespace or a `<Ns>.<Type>` in the same file, and anything else fails to resolve to a
 * definition and is reported as MDL006 rather than guessed at.
 */
/** A model type declaration, in either of the two spellings the contract allows. */
type ModelDeclaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;

/**
 * Every `GenModel.<Ns>.<Type>` declaration in the program, with the namespace it sits in.
 *
 * The depth rule (MDL002) is what makes one walk enough: nesting deeper than
 * `GenModel.<Ns>.<Type>` is not something to recurse into. Shared by the two passes that
 * read the AST rather than the schema, so the rule lives in one place.
 */
const forEachModelDeclaration = (
  program: ts.Program,
  visit: (ns: string, node: ModelDeclaration) => void,
): void => {
  const visitNode = (node: ts.Node, path: string[]) => {
    if (ts.isModuleDeclaration(node)) {
      if (node.body && ts.isModuleBlock(node.body)) {
        const nested = [...path, node.name.text];
        node.body.statements.forEach((statement) => {
          visitNode(statement, nested);
        });
      }

      return;
    }

    if (path.length !== 2 || path[0] !== "GenModel") {
      return;
    }

    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      visit(path[1], node);
    }
  };

  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile) {
      continue;
    }
    file.statements.forEach((statement) => {
      visitNode(statement, []);
    });
  }
};

/** The properties one model type declares itself, in either spelling. */
const declaredMembers = (node: ModelDeclaration): ts.TypeElement[] => {
  if (ts.isInterfaceDeclaration(node)) {
    return [...node.members];
  }
  if (ts.isTypeLiteralNode(node.type)) {
    return [...node.type.members];
  }
  // `A & { b: string }` — the named half is a base, the literal half is what it declares.
  if (ts.isIntersectionTypeNode(node.type)) {
    return node.type.types
      .filter((type) => ts.isTypeLiteralNode(type))
      .flatMap((type) => [...(type as ts.TypeLiteralNode).members]);
  }

  return [];
};

/** Every genffi keyword an author can write on a property. */
const propertyKeywordNames = [
  ...validationKeywordsBoolean,
  ...validationKeywordsString,
];

/** `GenModel.<Ns>.<Type>` → property name → the keywords its JSDoc declares. */
type PropertyKeywords = Map<string, Map<string, { [key: string]: unknown }>>;

/**
 * The genffi keywords each property declares, read off the AST.
 *
 * They are already in the schema for most properties — `optional`, `hide` and friends are
 * passed to `typescript-json-schema` as `validationKeywords`, which is what makes it copy
 * them out of the JSDoc. But a property whose type is a `$ref` — another `GenModel` type
 * or an `Enums` member — loses them: TJS rebuilds such a property as
 * `{$ref, ...annotations}` and its `annotationKeywords` whitelist is fixed at
 * `description`, `default`, `examples`, `title` and `$ref`. A *user* validation keyword is
 * not in it, so `@optional progress: JobProgress` arrived as a bare `$ref` and rendered
 * `JobProgress` rather than the documented `*JobProgress` / `Optional<JobProgress>`, with
 * the annotation nowhere in the schema to explain why.
 *
 * Read with the checker rather than `ts.getJSDocTags`, so a property carrying more than
 * one comment block resolves to the same single block TJS would have read.
 */
const collectPropertyKeywords = (program: ts.Program): PropertyKeywords => {
  const checker = program.getTypeChecker();
  const keywords: PropertyKeywords = new Map();

  // What TJS writes for the same tag: the text as JSON where that parses, the raw text
  // where it does not, and `""` — which `normalizeBooleanKeywords` reads as `true` — for
  // a tag with no text at all.
  const keywordValue = (text: string): unknown => {
    if (text === "") {
      return true;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };

  const declaredKeywords = (member: ts.TypeElement) => {
    const symbol = member.name && checker.getSymbolAtLocation(member.name);
    const declared: { [key: string]: unknown } = {};

    for (const tag of symbol?.getJsDocTags(checker) ?? []) {
      if (!propertyKeywordNames.includes(tag.name)) {
        continue;
      }
      const text = (tag.text ?? [])
        .map((part) => part.text)
        .join("")
        .trim();

      declared[tag.name] = keywordValue(text);
    }

    return declared;
  };

  forEachModelDeclaration(program, (ns, node) => {
    const properties = new Map<string, { [key: string]: unknown }>();

    for (const member of declaredMembers(node)) {
      if (!member.name || !ts.isPropertySignature(member)) {
        continue;
      }
      const declared = declaredKeywords(member);

      if (Object.keys(declared).length > 0) {
        properties.set(member.name.getText(), declared);
      }
    }

    if (properties.size > 0) {
      keywords.set(`GenModel.${ns}.${node.name.text}`, properties);
    }
  });

  return keywords;
};

/**
 * Put the keywords `typescript-json-schema` dropped back on the properties that declared
 * them — see `collectPropertyKeywords`. Only where the keyword is missing: the schema is
 * the authority wherever TJS did carry one through, and `@default` on an inherited
 * property is already merged there.
 *
 * Run on the *fixed* schema, so the definitions are the `<Ns>/<Type>` ones every target
 * reads and an anonymous body has been spliced back into the type that names it.
 */
const restorePropertyKeywords = (
  schema: any,
  keywords: PropertyKeywords,
  bases: Map<string, string[]>,
): void => {
  // A subtype's inherited properties are flattened into it by TJS but declared on the
  // base, so the keywords have to be inherited along with them. Own declarations win —
  // a narrowed property is annotated where it is narrowed.
  const resolve = (
    name: string,
    seen: Set<string>,
  ): Map<string, { [key: string]: unknown }> => {
    const merged = new Map<string, { [key: string]: unknown }>();

    if (seen.has(name)) {
      return merged;
    }
    seen.add(name);

    for (const base of bases.get(name) ?? []) {
      resolve(base, seen).forEach((declared, property) => {
        merged.set(property, { ...merged.get(property), ...declared });
      });
    }
    keywords.get(name)?.forEach((declared, property) => {
      merged.set(property, { ...merged.get(property), ...declared });
    });

    return merged;
  };

  for (const [ns, types] of Object.entries<any>(schema.definitions ?? {})) {
    if (!types || typeof types !== "object" || isSchema(types)) {
      continue;
    }

    for (const [type, definition] of Object.entries<any>(types)) {
      const properties = definition?.properties;

      if (!properties || typeof properties !== "object") {
        continue;
      }

      resolve(`GenModel.${ns}.${type}`, new Set()).forEach(
        (declared, property) => {
          const target = properties[property];

          if (!target || typeof target !== "object") {
            return;
          }
          for (const [keyword, value] of Object.entries(declared)) {
            if (!Object.hasOwn(target, keyword)) {
              target[keyword] = value;
            }
          }
        },
      );
    }
  }
};

const collectInheritance = (program: ts.Program): Map<string, string[]> => {
  const bases = new Map<string, string[]>();

  const entityName = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node)) {
      return node.text;
    }
    if (ts.isQualifiedName(node)) {
      const left = entityName(node.left);

      return left && `${left}.${node.right.text}`;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const left = entityName(node.expression);

      return left && `${left}.${node.name.text}`;
    }

    return undefined;
  };

  const qualify = (name: string, ns: string) =>
    name.startsWith("GenModel.")
      ? name
      : name.includes(".")
        ? `GenModel.${name}`
        : `GenModel.${ns}.${name}`;

  const declared = (node: ModelDeclaration): string[] => {
    if (ts.isInterfaceDeclaration(node)) {
      return (node.heritageClauses ?? [])
        .filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
        .flatMap((clause) => clause.types)
        .map((type) => entityName(type.expression))
        .filter((name): name is string => name !== undefined);
    }
    // An intersection is the `type` spelling of the same thing. Only its *named* members
    // are a base — `A & { b: string }` inherits from `A` and declares `b` itself, which
    // is the shape `deinlineObjects` sees as one flat object either way.
    if (ts.isIntersectionTypeNode(node.type)) {
      return node.type.types
        .filter((type) => ts.isTypeReferenceNode(type))
        .map((type) => entityName((type as ts.TypeReferenceNode).typeName))
        .filter((name): name is string => name !== undefined);
    }

    return [];
  };

  forEachModelDeclaration(program, (ns, node) => {
    const names = declared(node).map((name) => qualify(name, ns));

    if (names.length > 0) {
      bases.set(`GenModel.${ns}.${node.name.text}`, names);
    }
  });

  return bases;
};

const fix = (
  schema: TJS.Definition,
  namespaces: string[],
  bases: Map<string, string[]>,
) => {
  const definitions = schema.definitions || {};
  const newDefinitions: { [key: string]: any } = {};
  namespaces.forEach((ns) => {
    newDefinitions[ns] = {};
  });

  for (const [key, value] of Object.entries(definitions)) {
    const key2 = key.replace("GenModel.", "");
    const base = bases.get(key);

    // Stamped on the *fully qualified* names the AST walk produced, and left for the
    // namespace rewrite below to turn into the `<Ns>/<Name>` form every `$ref` takes.
    if (base && value && typeof value === "object") {
      (value as { [key: string]: unknown })[extendsKeyword] = base;
    }

    handleKey(key2, value, newDefinitions, namespaces);
  }

  // must happen before the `_1` strip below, which would otherwise collapse
  // `__type` and `__type_1` onto the same key
  collapseAnonymousRefs(newDefinitions);

  const newSchema = { ...schema, definitions: newDefinitions };

  const parsed = JSON.parse(
    JSON.stringify(newSchema)
      .replaceAll("GenModel.", "")
      .replaceAll(new RegExp(`(${namespaces.join("|")})\\.`, "g"), "$1/")
      .replaceAll("_1", ""),
  );

  normalizeBooleanKeywords(parsed);
  normalizeBigints(parsed);
  deinlineObjects(parsed);

  return parsed;
};

// `typescript-json-schema` has no JSON Schema equivalent for `bigint` and settles
// on `type: "number"`, so a field the author declared as an arbitrary-precision
// integer would silently land as `float64` / `Double` and lose precision above
// 2^53 — while the very same `bigint` in `GenApi` correctly becomes `int64` /
// `C.longlong`. Rewrite it to a standards-shaped 64-bit integer so the keyword
// means the same thing in both pipelines.
//
// The shape below is what TJS emits for `bigint` and for nothing else: a plain
// `number` carries no `properties`, and anything that legitimately has
// `additionalProperties: false` is an object rather than a number.
function normalizeBigints(schema: any): void {
  visit(schema, (node) => {
    if (
      node.type !== "number" ||
      node.additionalProperties !== false ||
      !node.properties ||
      Object.keys(node.properties).length > 0
    ) {
      return;
    }

    node.type = "integer";
    node.format = "int64";
    delete node.properties;
    delete node.additionalProperties;
  });
}

// `typescript-json-schema` refuses to emit a `$ref` for an anonymous object type
// (`asRef = false` in its `getTypeDefinition`), and `type X = { ... }` is exactly
// that. A property reference rescues it by passing the aliased symbol along, which
// makes TJS hoist the body into an anonymous `__type` definition and leave the
// named one as a bare `$ref` to it. Consumers read `properties` off the named
// definition, so the indirection surfaces as a type with no fields at all.
// Splice the bodies back into the definitions that name them.
const anonymousKey = /^__type(_\d+)?$/;

function collapseAnonymousRefs(definitions: { [key: string]: any }): void {
  const bodies = new Map<string, any>(
    Object.entries(definitions)
      .filter(([key]) => anonymousKey.test(key))
      .map(([key, value]) => [`#/definitions/${key}`, value]),
  );

  if (bodies.size === 0) {
    return;
  }

  // anonymous ref -> the definition that adopted its body, in the dotted form the
  // namespace rewrite below turns into `#/definitions/<ns>/<name>`
  const owners = new Map<string, string>();

  const adopt = (container: any, key: string, path: string) => {
    const def = container[key];
    if (!def || typeof def !== "object" || typeof def.$ref !== "string") {
      return;
    }
    const body = bodies.get(def.$ref);
    if (!body) {
      return;
    }

    const { $ref, ...annotations } = def;
    container[key] = { ...annotations, ...body };

    if (!owners.has($ref)) {
      owners.set($ref, `#/definitions/${path}`);
    }
  };

  for (const [key, value] of Object.entries(definitions)) {
    if (anonymousKey.test(key) || !value || typeof value !== "object") {
      continue;
    }
    if (isSchema(value)) {
      adopt(definitions, key, key);
    } else {
      // a namespace container: its values are the definitions
      Object.keys(value).forEach((key2) => {
        adopt(value, key2, `${key}.${key2}`);
      });
    }
  }

  // anything still pointing at an anonymous definition follows it to its new home
  visit(definitions, (node) => {
    if (typeof node.$ref === "string" && owners.has(node.$ref)) {
      node.$ref = owners.get(node.$ref);
    }
  });

  // only drop the ones that were adopted — a leftover stays visible rather than
  // silently taking its body with it
  owners.forEach((_owner, ref) => {
    delete definitions[ref.substring("#/definitions/".length)];
  });
}

// Structural keywords, i.e. the ones that decide whether two schemas describe the
// same type. Everything else (annotations such as `optional`, and `description`)
// is carried over onto the emitted `$ref` instead of being compared.
const structuralKeywords = [
  "type",
  "properties",
  "required",
  "additionalProperties",
];

/**
 * The same TJS limitation as above, in the one position it cannot be worked
 * around: array element types are resolved without the aliased symbol, so
 * `stores: StoreConfig[]` inlines StoreConfig's whole body as `items` rather than
 * referencing it. Consumers that only understand `$ref` then fall through to
 * their scalar default and render `List<String>` / `[]string`.
 *
 * The inlined copy is byte-identical to the named definition, so restore the
 * reference by matching structure.
 */
function deinlineObjects(schema: any): void {
  const definitions = schema.definitions || {};
  const byShape = new Map<string, string>();
  const roots = new Set<any>();

  const index = (def: any, path: string) => {
    const shape = shapeOf(def);
    if (shape === null) {
      return;
    }
    roots.add(def);
    if (!byShape.has(shape)) {
      byShape.set(shape, `#/definitions/${path}`);
    }
  };

  for (const [key, value] of Object.entries<any>(definitions)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    if (isSchema(value)) {
      index(value, key);
    } else {
      Object.entries<any>(value).forEach(([key2, value2]) => {
        index(value2, `${key}/${key2}`);
      });
    }
  }

  visit(definitions, (node) => {
    for (const [key, value] of Object.entries<any>(node)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      if (roots.has(value)) {
        continue;
      }

      const shape = shapeOf(value);
      const ref = shape === null ? undefined : byShape.get(shape);
      if (!ref) {
        continue;
      }

      // drop `description` along with the structure: the definition carries it,
      // and this matches what TJS emits for a plain property reference
      const annotations = Object.fromEntries(
        Object.entries(value).filter(
          ([k]) => !structuralKeywords.includes(k) && k !== "description",
        ),
      );
      node[key] = { ...annotations, $ref: ref };
    }
  });
}

/** A signature identifying the type a schema describes, or null if it names none. */
function shapeOf(def: any): string | null {
  if (!def || typeof def !== "object" || !def.properties) {
    return null;
  }

  return canonical(
    Object.fromEntries(
      structuralKeywords
        .filter((keyword) => Object.hasOwn(def, keyword))
        .map((keyword) => [keyword, def[keyword]]),
    ),
  );
}

/** JSON with object keys sorted at every level, so it can be compared as a string. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val).sort(([a], [b]) => a.localeCompare(b)),
        )
      : val,
  );
}

/** Whether this is a schema rather than one of the namespace containers. */
function isSchema(value: any): boolean {
  return (
    Object.hasOwn(value, "$ref") ||
    Object.hasOwn(value, "type") ||
    Object.hasOwn(value, "properties") ||
    Object.hasOwn(value, "enum")
  );
}

/** Depth-first walk over every object node, callback first. */
function visit(node: any, fn: (node: any) => void): void {
  if (!node || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item) => {
      visit(item, fn);
    });
    return;
  }

  fn(node);
  Object.values(node).forEach((value) => {
    visit(value, fn);
  });
}

// A JSDoc tag with no argument (e.g. `@interface`) surfaces as an empty string.
// Treat the presence of a boolean validation keyword as `true` so consumers can rely
// on truthiness (e.g. `def.interface`) rather than each checking `Object.hasOwn`.
function normalizeBooleanKeywords(obj: any): void {
  if (obj === null || typeof obj !== "object") {
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach(normalizeBooleanKeywords);
    return;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (validationKeywordsBoolean.includes(key) && value === "") {
      obj[key] = true;
    } else {
      normalizeBooleanKeywords(value);
    }
  }
}

function handleKey(
  key: string,
  value: any,
  newDefinitions: any,
  namespaces: string[],
) {
  let handled = false;

  for (const namespace of namespaces) {
    if (key.startsWith(`${namespace}.`)) {
      newDefinitions[namespace][key.replace(`${namespace}.`, "")] = value;
      handled = true;
      break;
    }
  }

  if (!handled) {
    newDefinitions[key] = value;
  }
}
