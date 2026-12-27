/** Puts text in a code block, with a fence longer than any row of backticks in the text itself. */
export function codeBlock(text, language = "") {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), ([row]) => row.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}
