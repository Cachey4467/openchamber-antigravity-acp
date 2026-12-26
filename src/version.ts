import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const pkg = require("../package.json") as { readonly version?: string }

export const PLUGIN_VERSION: string =
  typeof pkg?.version === "string" && pkg.version.length > 0 ? pkg.version : "1.0.0"
