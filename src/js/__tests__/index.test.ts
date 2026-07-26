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

  it("should emit both the per-type validators and the Command dispatcher", () => {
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

  // Both names were the emitter's own vocabulary until #18, so a model whose envelope is
  // called anything else got no dispatcher and no explanation. `Event` in the fixture is
  // that model: same shape, different names, and it must come out with per-type validators
  // only — until the configuration points the dispatcher at it, discriminator and all.
  it("should emit no dispatcher for a union that is not the configured one", () => {
    expect(validator.content).toMatch(/export const validateEventStarted =/);
    expect(validator.content).not.toMatch(/export const validateEvent =/);
  });

  it("should dispatch on the configured namespace and base", () => {
    const custom = generateJsValidators(
      schema,
      "test",
      "validate",
      "./s.json",
      {
        ns: "Event",
        base: "Head",
      },
    ).files[0].content;

    expect(custom).toMatch(
      /export const validateEvent = \(data: \{ type: string/,
    );
    expect(custom).toMatch(
      /if \(data\.type === "Started"\) \{validateEventStarted\(data\); return;\}/,
    );
    // The base is excluded from the branches, and the other union no longer gets one.
    expect(custom).not.toMatch(/validateEventHead\(data\); return;/);
    expect(custom).not.toMatch(/export const validateCommand =/);
    expect(custom).toMatch(/throw new Error\("invalid Event"\)/);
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
