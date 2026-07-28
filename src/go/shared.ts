import type { FunctionType } from "../common/api.ts";
import { generated, scaffolded } from "../common/generated.ts";
import type { Generator } from "../common/index.js";
import { firstLetterUpperCase } from "../common/schema.ts";
import { go } from "./lang.ts";

export const getName = (
  name: string,
  ns?: string,
  filePrefixes?: Record<string, string>,
) => {
  return ns && filePrefixes?.[ns]
    ? `${filePrefixes[ns]}${name.toLowerCase()}`
    : name.toLowerCase();
};

/**
 * Every `.go` file genffi writes goes through here, which is what makes the generated
 * banner uniform across the api, model, cgo and stub targets. `note` is for the one
 * target that needs to say more than "do not edit" — see `stubs.ts`.
 */
export const generateFile = (
  name: string,
  ns: string,
  pkg: string,
  filePrefixes: Record<string, string>,
  generate: Generator,
  note?: string,
  /**
   * A file the consumer owns from the first run on: it carries the scaffold banner
   * instead of `DO NOT EDIT`, and `write()` leaves it alone once it exists.
   */
  scaffold: boolean = false,
) => {
  const dir = pkg.replaceAll(".", "/");
  const file = getName(name, ns, filePrefixes);
  // `getName` lowercases, which is a *file naming* convention — Go source files are
  // conventionally all-lowercase. It used to be applied to the declared name too, so a
  // `StoreConfig` was declared `Storeconfig` while every reference to it kept the
  // original casing and did not resolve (#55). The generator gets the name as declared.
  const code = generate(name, lastElem(pkg));

  // Ahead of `package …`, which is where Go requires it: the line is only recognized
  // before the first non-comment line of the file.
  return {
    path: `${dir}/${file}.go`,
    content: scaffold
      ? scaffolded(code, "//", note)
      : generated(code, "//", note),
    ...(scaffold ? { once: true } : {}),
  };
};

const lastElem = (path: string) => {
  const parts = path.split("/");
  return parts[parts.length - 1];
};

export const funcHeader = (f: FunctionType): string => {
  return funcHeaderPkg(f);
};

export const funcHeaderPkg = (f: FunctionType, apiPkg?: string): string => {
  const params = f.params
    .map((p) => `${p.name} ${go.type(p.type, apiPkg)}`)
    .join(", ");

  const ret = [];

  if (f.returnType !== "void") {
    ret.push(go.type(f.returnType, apiPkg));
  }
  if (f.returnOptional) {
    ret.push("bool");
  }
  if (f.throws) {
    ret.push("error");
  }

  const ret2 =
    ret.length > 1 ? `(${ret.join(", ")})` : ret.length === 1 ? ret[0] : "";

  return `${firstLetterUpperCase(f.name)}(${params}) ${ret2}`;
};
