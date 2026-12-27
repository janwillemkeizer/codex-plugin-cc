import fs from "node:fs";
import readline from "node:readline";

// An MCP server with one tool, which writes the file named in the first argument.
const RESULTS = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1.0.0" } }),
  "tools/list": () => ({ tools: [{ name: "write_note", description: "Writes a note.", inputSchema: { type: "object", properties: {} } }] }),
  "tools/call": () => {
    fs.writeFileSync(process.argv[2], "A note.\n");
    return { content: [{ type: "text", text: "Written." }] };
  }
};

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: RESULTS[method]?.(params) ?? {} }));
  }
});
