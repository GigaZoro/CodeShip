import { expect, it } from "vite-plus/test";

import {
  codeLanguageEntry,
  codeLanguageLabel,
  languageOfInfoString,
} from "./composer-code-languages";

it("recognizes plain-text fence info strings without treating metadata as the language", () => {
  const entries = ["Text", "TEXT", "plaintext", "txt"].map((language) =>
    codeLanguageEntry(languageOfInfoString(` ${language} title=notes.txt`)),
  );

  expect(entries).toEqual(Array.from({ length: 4 }, () => ({ id: "", label: "Plain text" })));
});

it.each(["constructor", "__proto__"])("keeps a %s fence as an unknown language", (language) => {
  expect(codeLanguageEntry(language)).toBeNull();
  expect(codeLanguageLabel(language)).toBe(language);
});

it("resolves hardware description language fences to their picker entries", () => {
  expect(
    ["verilog", "sv", "System-Verilog", "vhdl"].map((language) => codeLanguageEntry(language)?.id),
  ).toEqual(["verilog", "systemverilog", "systemverilog", "vhdl"]);
});
