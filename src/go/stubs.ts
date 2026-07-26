import type { ApiType, FunctionType, InterfaceType } from "../common/api.ts";
import type { Generator } from "../common/index.ts";
import type { Result } from "../common/io.ts";
import type { Special } from "../common/lang.ts";
import { funcHeaderPkg, generateFile } from "./shared.ts";

export const generateGoStubs = (
  name: string,
  api: ApiType,
  pkg: string,
  pkgApi: string,
  module: string,
  _dataNs: string[],
  filePrefixes: Record<string, string> = {},
) => {
  const result: Result = { name, files: [] };

  const specialTypes = {
    handle: api.interfaces.filter((i) => i.handle).map((i) => i.name),
    fold: api.interfaces.filter((i) => i.fold).map((i) => i.name),
    folded: {},
  };

  //TODO: only write if the file does not exist yet
  result.files.push(
    generateFile(
      "gen",
      "",
      pkg,
      filePrefixes,
      generateStubs(api, module, pkg, pkgApi, specialTypes),
      // The one target whose whole purpose is to be filled in, so the plain banner would
      // be misleading on its own — while still being true, because `write()` rewrites
      // this file whenever the api changes. Both halves have to be said.
      `Implementation skeletons: every method panics. This file is rewritten on every
run, so implement the api package in a file of your own and keep this one as the
list of what is still missing.`,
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
  ): Generator =>
  (_name: string, pkg: string): string => {
    const body = api.interfaces.map(intfaceToGo(special)).join("\n");

    // Only emitted when a signature actually names a type from the api package. A
    // surface built entirely from basic types — the command-bus pattern's
    // `(Uint8Array) => Uint8Array` is exactly that — references nothing from it, and
    // Go rejects the unused import.
    const imports = body.includes("api.")
      ? `\nimport api "${module}/${pkgApi}"\n`
      : "";

    const code = `package ${pkg}
		${imports}
${body}

    `;

    return code;
  };

export const intfaceToGo =
  (special: Special) =>
  (i: InterfaceType): string => {
    const funcs = i.functions.map((f) => funcToGo(i, f, special)).join("\n\n");

    return `
	//=== ${i.name} ===

type ${i.name} struct {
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
