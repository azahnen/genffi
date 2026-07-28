import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateJsonSchema } from "../../json-schema/index.ts";
import { generateJsValidators } from "../index.ts";

// resolved against the repo root, which is vitest's root
const fixture = "src/js/__tests__/validators.fixtures.ts";

const schema = generateJsonSchema("test", fixture).obj;
const result = generateJsValidators(schema, "test", "validate", "../s/x.json");
const validator = result.files[0];

const parse = (content: string) =>
  ts.createSourceFile(
    "validate.ts",
    content,
    ts.ScriptTarget.ESNext,
    /* setParentNodes */ true,
  );

describe("generateJsValidators", () => {
  it("should emit a single validator file", () => {
    expect(result.files.map((file) => file.path)).toEqual(["validate.ts"]);
  });

  it("should emit both the per-type validators and every dispatcher", () => {
    expect(validator.content).toMatchSnapshot();
  });

  it("should emit a parseable module", () => {
    const { diagnostics } = ts.transpileModule(validator.content, {
      compilerOptions: {
        module: ts.ModuleKind.NodeNext,
        target: ts.ScriptTarget.ESNext,
      },
      reportDiagnostics: true,
    });

    expect(
      (diagnostics || []).map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      ),
    ).toEqual([]);
  });

  // genffi emits no TypeScript model types, so the `../index.ts` barrel the file used
  // to import never existed (#47) — and the schema lands wherever the `schema` target
  // was pointed, not next to the validator (#52). Both imports have to come from the
  // caller or not at all.
  it("should import nothing but ajv and the schema it was given", () => {
    expect(
      [...validator.content.matchAll(/^import [^"]*from "([^"]*)"/gm)].map(
        (match) => match[1],
      ),
    ).toEqual(["ajv", "../s/x.json"]);
  });

  // `Command.OpenStore` is a TypeScript type alias, so `data instanceof Command.OpenStore`
  // has no runtime value on its right-hand side and throws before validating anything
  // (#48). The dispatch has to go through the declared discriminator instead.
  it("should dispatch commands on the discriminator, not instanceof", () => {
    expect(validator.content).not.toMatch(/instanceof/);
    expect(validator.content).toMatch(
      /if \(data\.kind === "OpenStore"\) \{validateCommandOpenStore\(data\); return;\}/,
    );
    expect(validator.content).toMatch(
      /if \(data\.kind === "CloseStore"\) \{validateCommandCloseStore\(data\); return;\}/,
    );
  });

  // The dispatcher used to be generated for one namespace picked by name, so a union
  // called anything but `Command` got none and no explanation. `Event` in the fixture is
  // that model — a different namespace name, a different base name and a different
  // discriminator — and it now gets a dispatcher of its own off its annotations alone.
  it("should dispatch every discriminated union, whatever it is named", () => {
    expect(validator.content).toMatch(
      /export const validateEvent = \(data: \{ type: string/,
    );
    expect(validator.content).toMatch(
      /if \(data\.type === "Started"\) \{validateEventStarted\(data\); return;\}/,
    );
    expect(validator.content).toMatch(/throw new Error\("invalid Event"\)/);
  });

  // The base describes what the members have in common, so validating against it would
  // accept every one of them — it is the union, not a case of it.
  it("should exclude the base from the branches", () => {
    expect(validator.content).not.toMatch(/validateEventHead\(data\); return;/);
    expect(validator.content).not.toMatch(
      /validateCommandBase\(data\); return;/,
    );
  });

  // A namespace of plain data types has nothing to branch on, and that is an ordinary
  // shape rather than a mistake: per-type validators, no dispatcher, no diagnostic.
  it("should emit no dispatcher for a namespace with no discriminated base", () => {
    expect(validator.content).toMatch(
      /export const validateConfigStoreConfig =/,
    );
    expect(validator.content).not.toMatch(/export const validateConfig =/);
  });

  // import *assertions* were replaced by import *attributes*, and the old `assert`
  // spelling is gone from Node — a generated file carrying it dies with
  // `SyntaxError: Unexpected identifier 'assert'` before anything runs. Neither
  // `transpileModule` above nor `node --check` rejects it (only the TS checker and
  // actual evaluation do), so the keyword has to be asserted off the AST.
  it("should import the schema with an import attribute, not an assertion", () => {
    const attributes = parse(validator.content)
      .statements.filter((statement) => ts.isImportDeclaration(statement))
      .map((statement) => statement.attributes)
      .filter((clause) => clause !== undefined);

    expect(attributes).toHaveLength(1);
    expect(attributes.map((clause) => ts.tokenToString(clause.token))).toEqual([
      "with",
    ]);
  });
});
