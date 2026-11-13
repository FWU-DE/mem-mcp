import { readFileSync } from "node:fs";

// package.json sits one level above this module in the source tree (src/),
// in the build (build/) and in the image (/app/build next to /app/package.json).
export const SERVER_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
).version;
