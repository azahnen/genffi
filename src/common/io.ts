import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { fingerprintOf } from "./generated.ts";

export type File = {
  path: string;
  content: string;
  /**
   * A **scaffold**: written when it is absent and left alone whenever it exists, however
   * far it has since diverged. For the two files whose whole purpose is to be edited — the
   * CGo factory (`go.cgo.init`) and the implementation skeletons (`go.impl.scaffold`),
   * where genffi can write the shape but only the consumer knows what goes in it.
   *
   * Left alone is not the same as unexamined: if the file carries a `FINGERPRINT` marker,
   * the status comes back `drifted` rather than `skipped` once the generated shape has
   * moved on from the one that was handed over.
   *
   * Every other generated file is the opposite: it is rewritten from the definitions on
   * every run, which is what makes it safe to treat as output rather than source.
   */
  once?: boolean;
};

export type Result = { name: string; files: File[] };

/**
 * What happened to one file. `unchanged` is not a detail worth hiding: it is the answer
 * to "did this run change anything", which is what the CLI turns into a summary line and
 * what a watch loop would turn into a decision to rebuild.
 *
 * `skipped` is a `once` file that was already there. It is deliberately *not* `unchanged`:
 * both leave the file as it is, but `unchanged` means genffi generated the same bytes that
 * are on disk, and `skipped` means it did not look at them at all.
 *
 * `drifted` is a `skipped` file whose **fingerprint** no longer matches the scaffold genffi
 * would write now — the definitions moved and the consumer's copy did not follow. It is the
 * one thing `skipped` could not say, and the file is left alone either way: what changes is
 * that the run reports it. See `FINGERPRINT` in `generated.ts`.
 *
 * Under `dryRun`, `written` means *would be written* — the content comparison is real,
 * only the `writeFileSync` is skipped.
 */
export type WriteStatus = "written" | "unchanged" | "skipped" | "drifted";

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

  for (const { path, content, once } of result.files) {
    const fullPath = `${basePath}/${path}`;
    const exists = existsSync(fullPath);

    const oldContent = exists ? readFileSync(fullPath, "utf8") : "";

    // A scaffold that exists has been handed over: it is never rewritten, and whether its
    // bytes still match is not a question genffi is entitled to an opinion on. The one thing
    // it may say is whether the *generated* shape has moved on since — fingerprint against
    // fingerprint, so the consumer's own edits are not what is being compared.
    if (once && exists) {
      const before = fingerprintOf(oldContent);
      const now = fingerprintOf(content);
      const drifted = before !== undefined && before !== now;

      written.push({ path: fullPath, status: drifted ? "drifted" : "skipped" });

      if (verbose) {
        messages.push(
          `  - ${path}: ${drifted ? "DRIFTED, LEFT ALONE" : "EXISTS, LEFT ALONE"}`,
        );
      }
      continue;
    }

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
      // A scaffold that is not there yet is *created*, not updated — the distinction is
      // the whole point of the file, and "UPDATED" would suggest genffi will do it again.
      const what = once
        ? dryRun
          ? "WOULD CREATE"
          : "CREATED"
        : dryRun
          ? "WOULD UPDATE"
          : "UPDATED";

      messages.push(`  - ${path}: ${what}`);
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
