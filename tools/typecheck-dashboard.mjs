// Typecheck the browser dashboard script directly with tsc --checkJs.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const appJs = fileURLToPath(new URL("../packages/dashboard/web/app.js", import.meta.url));
const compiler = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));
execFileSync(
	compiler,
	["--ignoreConfig", "--allowJs", "--checkJs", "--noEmit", "--strict", "--skipLibCheck", "--target", "es2024", appJs],
	{ stdio: "inherit" },
);
