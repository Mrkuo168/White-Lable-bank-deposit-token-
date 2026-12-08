// Writes docs/openapi.json from src/api/openapi.ts.  `--check` fails if the file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { openApiDocument } from "../src/api/openapi.js";

const path = new URL("../docs/openapi.json", import.meta.url);
const text = JSON.stringify(openApiDocument(), null, 2) + "\n";
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(path, "utf8");
  } catch {
    /* missing */
  }
  if (current !== text) {
    console.error("docs/openapi.json is out of date: run npm run openapi");
    process.exit(1);
  }
  console.log("docs/openapi.json is up to date");
} else {
  writeFileSync(path, text);
  console.log("wrote docs/openapi.json");
}
