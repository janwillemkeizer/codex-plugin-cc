import fs from "node:fs";

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function isProbablyText(buffer) {
  return !buffer.subarray(0, 4096).includes(0);
}
