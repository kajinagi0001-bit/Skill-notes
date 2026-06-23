import { spawnSync } from "node:child_process";

const scripts = [
  "lint",
  "format:check",
  "typecheck",
  "test",
  "build",
  "check:links",
];

const env = {
  ...process.env,
  ASTRO_TELEMETRY_DISABLED: "1",
};

for (const script of scripts) {
  const npmExecPath = process.env.npm_execpath;
  const command = npmExecPath
    ? process.execPath
    : process.platform === "win32"
      ? "npm.cmd"
      : "npm";
  const args = npmExecPath ? [npmExecPath, "run", script] : ["run", script];
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.status !== 0) {
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    process.exit(result.status ?? 1);
  }

  console.log(`✓ ${script}`);
}
