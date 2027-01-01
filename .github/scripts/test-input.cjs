// The one reader of a test's `// @test-input <relative glob>` lines, which name the files it reads while it runs:
// check-changed.ts selects tests with it, and the lint rule that asks for the lines must accept no other form.
const TEST_INPUT = /^\s*\/\/\s*@test-input\s+(\.{1,2}\/\S+)\s*$/gm;

/** @param {string} text */
const declaredInputs = (text) => Array.from(text.matchAll(TEST_INPUT), ([, glob]) => glob);

module.exports = { declaredInputs };
