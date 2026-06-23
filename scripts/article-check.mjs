import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const slug = process.argv[2];

if (!slug || !/^[a-z0-9-]+$/u.test(slug)) {
  console.error("Usage: npm run article:check -- <slug>");
  process.exit(1);
}

const articlePath = path.join(
  process.cwd(),
  "src",
  "content",
  "articles",
  slug,
  "index.md",
);
const prettierPath = path.join(
  process.cwd(),
  "node_modules",
  "prettier",
  "bin",
  "prettier.cjs",
);

if (!existsSync(articlePath)) {
  console.error(`Article not found: ${articlePath}`);
  process.exit(1);
}

if (!existsSync(prettierPath)) {
  console.error("Dependencies are missing. Run npm.cmd ci first.");
  process.exit(1);
}

const format = spawnSync(
  process.execPath,
  [prettierPath, "--write", articlePath],
  {
    cwd: process.cwd(),
    stdio: "inherit",
  },
);

if (format.status !== 0) {
  process.exit(format.status ?? 1);
}

const validate = spawnSync(
  process.execPath,
  [path.join(process.cwd(), "scripts", "validate.mjs")],
  {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ASTRO_TELEMETRY_DISABLED: "1",
    },
    stdio: "inherit",
  },
);

process.exit(validate.status ?? 1);
