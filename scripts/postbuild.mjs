import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";

for (const rel of ["dist/adapters/cli/index.js", "dist/adapters/mcp/index.js"]) {
	const full = resolve(process.cwd(), rel);
	if (existsSync(full)) {
		chmodSync(full, 0o755);
	}
}
