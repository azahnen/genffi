import type { ApiType, FunctionType, InterfaceType } from "../common/api.ts";
import type { Generator } from "../common/index.ts";
import type { Result } from "../common/io.ts";
import type { Special } from "../common/lang.ts";
import { MODEL_PKG } from "./lang.ts";
import { funcHeaderPkg, generateFile } from "./shared.ts";

/**
 * The rewritten form's banner. Both halves have to be said: the file's purpose is to be
 * filled in, and it is nevertheless regenerated — which is what makes it the inventory of
 * what the api declares and nobody has implemented.
 */
const REWRITTEN_NOTE = `Implementation skeletons: every method panics. This file is rewritten on every
run, so implement the api package in a file of your own and keep this one as the
list of what is still missing.`;

/**
 * The scaffolded form's banner. It has to replace what the rewrite was doing, not just
 * announce that there is no rewrite: the `var _ api.X = (*X)(nil)` line each section
 * carries is where "what is still missing" moved to.
 */
const SCAFFOLD_NOTE = `Implementation skeletons: every method panics. Fill them in here — this file is
written once and every later run leaves it alone, so it is yours from now on.
Delete it to get the skeletons back.

Each section is pinned to its interface with a \`var _ api.X = (*X)(nil)\` line.
That is what replaces the rewrite: add a method to \`GenApi\` and the line stops
compiling, naming the method you have not written yet. Drop a section you do not
implement here, and drop its line with it.

The fingerprint below is the coarser half of the same job: a later run compares
it and reports that the definitions have moved on from this file — a renamed or
removed interface included, which a pin can only turn into an error about a
symbol. The file is still left alone. Remove the line and nothing is reported.`;

export const generateGoStubs = (
  name: string,
  api: ApiType,
  pkg: string,
  pkgApi: string,
  module: string,
  _dataNs: string[],
  filePrefixes: Record<string, string> = {},
  /**
   * Write `impl.go` once and leave it alone afterwards, instead of rewriting `gen.go` on
   * every run. See `GoImplCfg.scaffold`.
   */
  scaffold: boolean = false,
  /**
   * The Go model package, when `GenApi` names a `GenModel` type — the stub signatures are
   * the api's, so they name `model.<T>` too. See `generateGoApi`.
   */
  pkgModel?: string,
) => {
  const result: Result = { name, files: [] };

  const specialTypes = {
    handle: api.interfaces.filter((i) => i.handle).map((i) => i.name),
    fold: api.interfaces.filter((i) => i.fold).map((i) => i.name),
    callback: api.interfaces.filter((i) => i.callback).map((i) => i.name),
    folded: {},
  };

  result.files.push(
    generateFile(
      // A different filename, because the two modes mean opposite things and `gen.go` is a
      // promise the scaffold does not keep. It also makes the migration a `git mv`: rename
      // an existing `gen.go` to `impl.go` and the first scaffolded run finds a file already
      // there, so whatever was filled in survives untouched.
      scaffold ? "impl" : "gen",
      "",
      pkg,
      filePrefixes,
      generateStubs(api, module, pkg, pkgApi, specialTypes, scaffold, pkgModel),
      scaffold ? SCAFFOLD_NOTE : REWRITTEN_NOTE,
      scaffold,
    ),
  );

  return result;
};

export const generateStubs =
  (
    api: ApiType,
    module: string,
    _pkgClib: string,
    pkgApi: string,
    special: Special,
    scaffold: boolean = false,
    pkgModel?: string,
  ): Generator =>
  (_name: string, pkg: string): string => {
    // A `@callback` interface is implemented by the *wrapper*, not by the consumer — the
    // generated proxy in `main/clib.go` is what satisfies it — so there is no skeleton to
    // fill in here. A stub for one would be a type that compiles, pins the interface, and
    // panics the first time the implementation calls the listener it was handed.
    const body = api.interfaces
      .filter((i) => !i.callback)
      .map(intfaceToGo(special, scaffold))
      .join("\n");

    // Only emitted when a signature actually names a type from the package. A surface
    // built entirely from basic types references nothing from the api package, and Go
    // rejects the unused import; the model package is the same question asked twice.
    const imports = [
      ...(body.includes("api.") ? [`import api "${module}/${pkgApi}"`] : []),
      ...(pkgModel && body.includes(`${MODEL_PKG}.`)
        ? [`import ${MODEL_PKG} "${module}/${pkgModel}"`]
        : []),
    ];

    const code = `package ${pkg}
		${imports.length > 0 ? `\n${imports.join("\n")}\n` : ""}
${body}

    `;

    return code;
  };

export const intfaceToGo =
  (special: Special, scaffold: boolean = false) =>
  (i: InterfaceType): string => {
    const funcs = i.functions.map((f) => funcToGo(i, f, special)).join("\n\n");

    // The compile-time assertion that this type still implements its interface. Only in
    // the scaffolded form, and only there because it is the *frozen* file that needs it: in
    // the rewritten one it could never fail, since both sides come from the same api on the
    // same run, and it would be a line that means nothing.
    //
    // In the scaffold it is what the rewrite used to do. A method added to `GenApi` reaches
    // the regenerated `api` package and nothing else, so without this line the omission
    // surfaces only where the type happens to be used as an `api.X` — which for a
    // `@handle` or `@fold` is in the consumer's own code, if anywhere.
    const pin = scaffold ? `var _ api.${i.name} = (*${i.name})(nil)\n\n` : "";

    return `
	//=== ${i.name} ===

${pin}type ${i.name} struct {
}

func New${i.name}() *${i.name} {
	return &${i.name}{}
}
	
${funcs}
	`;
  };

const funcToGo = (
  i: InterfaceType,
  f: FunctionType,
  _special: Special,
): string => {
  const header = funcHeaderPkg(f, "api");

  return `
func (s *${i.name}) ${header} {
    panic("not implemented yet")
}
	`;
};
