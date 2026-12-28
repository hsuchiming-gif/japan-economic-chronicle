import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const publicDir = path.join(root, "public");

fs.rmSync(publicDir, { recursive: true, force: true });
fs.mkdirSync(publicDir, { recursive: true });

const filesToCopy = [
  "index.html",
  "the_japan_economic_language_chronicle.html",
  "_headers",
];

for (const file of filesToCopy) {
  const src = path.join(root, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(publicDir, file));
  }
}

const dirsToCopy = ["assets", "data"];
for (const dir of dirsToCopy) {
  const src = path.join(root, dir);
  if (fs.existsSync(src)) {
    fs.cpSync(src, path.join(publicDir, dir), { recursive: true });
  }
}

// Disable Jekyll processing on GitHub Pages
fs.writeFileSync(path.join(publicDir, ".nojekyll"), "", "utf8");

// Validate static data/issues.js integrity before GitHub Pages deploy
const issuesPath = path.join(root, "data", "issues.js");
const raw = fs.readFileSync(issuesPath, "utf8");
const jsonText = raw
  .replace(/^\s*window\.CHRONICLE_ISSUES\s*=\s*/, "")
  .replace(/;\s*$/, "");
const parsed = JSON.parse(jsonText);

if (!Array.isArray(parsed) || parsed.length === 0) {
  throw new Error("data/issues.js must contain a non-empty array");
}
if (!parsed[0]?.id || !Array.isArray(parsed[0]?.stories) || parsed[0].stories.length < 4) {
  throw new Error("Latest issue in data/issues.js is missing required stories");
}

console.log(
  `Built public/ for GitHub Pages and validated ${parsed.length} issue(s). Latest: ${parsed[0].id}`
);
