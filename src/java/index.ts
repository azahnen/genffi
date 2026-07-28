import type { Definition } from "typescript-json-schema";
import { generated } from "../common/generated.js";
import type { Generator } from "../common/index.js";
import type { File, Result } from "../common/io.js";
import {
  constsNs,
  type Defs,
  defs,
  enumsNs,
  getValue,
} from "../common/schema.js";
import {
  generateDataRecord,
  generateIdentifiersClass,
  generateInterface,
  JACKSON,
} from "./data.js";

export type OnNamespace = (
  ns: string,
  nsInterface?: string,
  nsInterfaceDef?: Definition,
) => void;

export type OnClass = (ns: string, name: string, def?: any) => void;

export type ClassGenerator = {
  name: string;
  pkg: string;
  codeOrGenerator: string | Generator;
};

export type ClassGenerators = (() => ClassGenerator[]) | ClassGenerator[];

export type Hooks = {
  onNamespace?: OnNamespace;
  onClass?: OnClass;
};

export const generateJava = (
  name: string,
  schema: Definition,
  pkg: string,
  dataNs: string[],
  suffixNs: string[],
  additionalClasses: ClassGenerators = [],
  hooks?: Hooks,
  /** Where the Jackson annotations come from; see `JavaCfg.jacksonPkg` (#18). */
  jacksonPkg: string = JACKSON,
): Result => {
  const definitions = schema.definitions || {};
  let consts: Defs = [];
  let enums: Defs = [];
  const result: Result = { name, files: [] };

  for (const [ns, entries] of Object.entries(definitions)) {
    if (ns === constsNs) {
      consts = defs(entries);
      continue;
    }
    if (ns === enumsNs) {
      enums = defs(entries);
      continue;
    }
    let nsInterface: string | undefined;
    let nsInterfaceDef: Definition | undefined;
    let nsDiscriminator: string | undefined;
    const nsDiscriminators: { [key: string]: string } = {};

    for (const [key, def] of Object.entries(entries)) {
      if (dataNs.includes(ns) && def?.interface) {
        nsInterface = getName(key, ns, suffixNs);
        nsInterfaceDef = def as Definition;
        if (def.discriminator) {
          nsDiscriminator = def.discriminator as string;
        }
      }
    }

    if (hooks?.onNamespace) {
      hooks.onNamespace(ns, nsInterface, nsInterfaceDef);
    }

    for (const [key, def] of Object.entries(entries)) {
      if (dataNs.includes(ns) && def && !def.interface) {
        if (nsDiscriminator && def.properties?.[nsDiscriminator]) {
          // getValue returns a quoted string literal (e.g. `"OpenStore"`); the
          // @JsonSubTypes.Type template re-quotes it, so strip the outer quotes here.
          nsDiscriminators[getName(key, ns, suffixNs)] = getValue(
            def.properties[nsDiscriminator],
            "",
            true,
            `${key}.${nsDiscriminator}`,
          ).replace(/^"|"$/g, "");
        }

        if (hooks?.onClass) {
          hooks.onClass(ns, getName(key, ns, suffixNs), def);
        }

        result.files.push(
          ownClass(
            getName(key, ns, suffixNs),
            pkg,
            generateDataRecord(def, suffixNs, nsInterface),
          ),
        );
      }
    }
    if (nsInterface) {
      result.files.push(
        ownClass(
          nsInterface,
          pkg,
          generateInterface(
            nsInterfaceDef as Definition,
            suffixNs,
            nsDiscriminators,
            nsDiscriminator,
            jacksonPkg,
          ),
        ),
      );
    }
  }

  result.files.push(
    ownClass(
      "Identifiers",
      pkg,
      generateIdentifiersClass(consts, enums, suffixNs),
    ),
  );

  const classes =
    typeof additionalClasses === "function"
      ? additionalClasses()
      : additionalClasses;

  classes.forEach((cls) => {
    if (typeof cls.codeOrGenerator === "string") {
      result.files.push(toFile(cls.name, cls.pkg, cls.codeOrGenerator));
    } else {
      result.files.push(generateClass(cls.name, cls.pkg, cls.codeOrGenerator));
    }
  });

  return result;
};

/**
 * The class name a model type is emitted under. Exported because the `GenApi` binding has
 * to name the same class when a signature carries a `GenModel` type across, and deriving
 * it a second time is how the two would come to disagree about `classSuffixes`.
 */
export const getName = (name: string, ns: string, suffixNs: string[]) => {
  return suffixNs.includes(ns) && name !== ns ? name + ns : name;
};

const generateClass = (
  name: string,
  pkg: string,
  generate: Generator,
): File => {
  return toFile(name, pkg, generate(name, pkg));
};

/**
 * A class genffi wrote itself, and therefore the only kind that carries the generated
 * banner. `additionalClasses` — in both its verbatim and its generator form — is the
 * consumer's own content; genffi decides where that file lands, not what it says, so
 * stamping its own authorship on it would be a lie. A consumer who wants the banner
 * there can emit one.
 */
const ownClass = (name: string, pkg: string, generate: Generator): File => {
  const file = generateClass(name, pkg, generate);

  return { ...file, content: generated(file.content) };
};

const toFile = (name: string, pkg: string, code: string): File => {
  const dir = pkg.replaceAll(".", "/");

  return { path: `${dir}/${name}.java`, content: code };
};
