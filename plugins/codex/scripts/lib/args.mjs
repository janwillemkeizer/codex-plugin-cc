export function parseArgs(argv, { valueOptions, booleanOptions, aliasMap }) {
  const options = {};
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }

    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    const dashes = token.startsWith("--") ? "--" : "-";
    // Only a long option takes its value inline.
    const equals = dashes === "--" ? token.indexOf("=") : -1;
    const rawKey = equals === -1 ? token.slice(dashes.length) : token.slice(2, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);
    const key = aliasMap[rawKey] ?? rawKey;

    if (booleanOptions.includes(key)) {
      options[key] = inlineValue !== "false";
      continue;
    }

    if (valueOptions.includes(key)) {
      const value = inlineValue ?? argv[++index];
      if (value === undefined) {
        throw new Error(`Missing value for ${dashes}${rawKey}`);
      }
      options[key] = value;
      continue;
    }

    // Among the words of the text it is text; before them it is a mistake that would change the review.
    if (dashes === "--" && positionals.length === 0) {
      throw new Error(`Unknown option --${rawKey}. A focus text that starts with a dash goes after \`--\`.`);
    }
    positionals.push(token);
  }

  return { options, positionals };
}

// A quote opens a group only around a whole word or option value, so the apostrophe in "what's" is text.
const WORD = /(--[^\s=]+=)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')(?=\s|$)|(?:\\\s|\S)+/gs;

export function splitRawArgumentString(raw) {
  return Array.from(raw.matchAll(WORD), ([word, option = "", double, single]) =>
    `${option}${double ?? single ?? word}`.replace(/\\([\\"'\s])/g, "$1")
  );
}
