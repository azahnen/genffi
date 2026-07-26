import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type File = { path: string; content: string };

export type Result = { name: string; files: File[] };

/**
 * What happened to one file. `unchanged` is not a detail worth hiding: it is the answer
 * to "did this run change anything", which is what the CLI turns into a summary line and
 * what a watch loop would turn into a decision to rebuild.
 *
 * Under `dryRun`, `written` means *would be written* — the content comparison is real,
 * only the `writeFileSync` is skipped.
 */
export type WriteStatus = "written" | "unchanged";

export type WrittenFile = {
  /** Full path, `basePath` included, so a caller can report it without recomposing it. */
  path: string;
  status: WriteStatus;
};

export type WriteOptions = {
  verbose?: boolean;
  /** Compare and report, but leave the filesystem alone. */
  dryRun?: boolean;
};

export const write = (
  result: Result,
  basePath: string,
  { verbose, dryRun }: WriteOptions = {},
): WrittenFile[] => {
  const written: WrittenFile[] = [];
  const messages = [];

  for (const { path, content } of result.files) {
    const fullPath = `${basePath}/${path}`;
    const oldContent = existsSync(fullPath)
      ? readFileSync(fullPath, "utf8")
      : "";

    if (oldContent === content) {
      written.push({ path: fullPath, status: "unchanged" });

      if (verbose) messages.push(`  - ${path}: NO CHANGES`);
      continue;
    }

    if (!dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }

    written.push({ path: fullPath, status: "written" });

    if (verbose) {
      messages.push(`  - ${path}: ${dryRun ? "WOULD UPDATE" : "UPDATED"}`);
    }
  }

  if (messages.length > 0) {
    // `verbose` is documented as logging per-file UPDATED / NO CHANGES, and a build
    // script is the only caller, so stdout is the contract rather than a stray debug
    // print — hence the local exemption instead of widening the rule in .oxlintrc.json.
    // oxlint-disable-next-line no-console
    console.log([`${result.name}:`, ...messages].join("\n"));
  }

  return written;
};
