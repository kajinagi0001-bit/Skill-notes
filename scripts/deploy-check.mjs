import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";

const args = new Map();

for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1]);
}

const slug = args.get("--slug");

if (!slug || !/^[a-z0-9-]+$/u.test(slug)) {
  console.error("Usage: npm run deploy:check -- --slug <slug>");
  process.exit(1);
}

const sha = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: process.cwd(),
  encoding: "utf8",
}).trim();
const branch = execFileSync("git", ["branch", "--show-current"], {
  cwd: process.cwd(),
  encoding: "utf8",
}).trim();
const repository =
  process.env.GITHUB_REPOSITORY ?? "kajinagi0001-bit/Skill-notes";
const siteUrl =
  process.env.SITE_URL ?? "https://kajinagi0001-bit.github.io/Skill-notes/";
const articleUrl = new URL(`articles/${slug}/`, siteUrl).href;
const articlePath = path.join(
  process.cwd(),
  "src",
  "content",
  "articles",
  slug,
  "index.md",
);
const article = await readFile(articlePath, "utf8");
const title = article.match(/^title:\s*["'](.+)["']\s*$/mu)?.[1];

if (!title) {
  console.error(`Frontmatter title not found: ${articlePath}`);
  process.exit(1);
}

const headers = {
  Accept: "application/vnd.github+json",
  "User-Agent": "Skill-Notes-deploy-check",
  ...(process.env.GITHUB_TOKEN
    ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
    : {}),
};
const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function getJson(url) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`GitHub API returned HTTP ${response.status}`);
  }

  return response.json();
}

const deployDeadline = Date.now() + 15 * 60_000;
let run;

while (Date.now() < deployDeadline) {
  const result = await getJson(
    `https://api.github.com/repos/${repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=20`,
  );
  run = result.workflow_runs.find(
    (candidate) =>
      candidate.head_sha === sha && candidate.name === "Deploy to GitHub Pages",
  );

  if (run?.status === "completed") {
    break;
  }

  await sleep(20_000);
}

if (!run || run.status !== "completed") {
  console.error("Deploy workflow did not finish within 15 minutes.");
  process.exit(1);
}

if (run.conclusion !== "success") {
  console.error(`Deploy failed: ${run.html_url}`);
  process.exit(1);
}

const publishDeadline = Date.now() + 5 * 60_000;

while (Date.now() < publishDeadline) {
  const response = await fetch(`${articleUrl}?v=${sha.slice(0, 7)}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const html = await response.text();

  if (response.ok && html.includes(title)) {
    console.log(`Deploy: success (${run.html_url})`);
    console.log(`Article: ${articleUrl}`);
    process.exit(0);
  }

  await sleep(15_000);
}

console.error(`Published article was not confirmed: ${articleUrl}`);
process.exit(1);
