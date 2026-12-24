#!/usr/bin/env node
// Verifies every local relative import in the plugin resolves to a file
// covered by package.json's "files" allowlist before publishing or installing.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const allowed = Array.isArray(pkg.files) ? pkg.files.map((entry) => entry.replace(/\/+$/, "")) : [];

const sourceExts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const resolveExts = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const scanRoots = ["server.ts", "deep-think.ts", "app.tsx", "lib", "components", "hooks"];
const importRe = /(?:from|import)\s*\(?["'](\.[^"']+|@\/[^"']+)["']/g;

function walk(target, out) {
  if (!fs.existsSync(target)) return;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    if (sourceExts.has(path.extname(target))) out.push(target);
    return;
  }
  for (const name of fs.readdirSync(target)) {
    walk(path.join(target, name), out);
  }
}

function isCoveredByFiles(relPath) {
  if (allowed.length === 0) return true;
  const normalized = relPath.split(path.sep).join("/");
  if (normalized === "package.json") return true;
  return allowed.some((entry) => normalized === entry || normalized.startsWith(`${entry}/`));
}

function resolveImport(fromFile, spec) {
  const base = spec.startsWith("@/")
    ? path.join(root, spec.slice(2))
    : path.resolve(path.dirname(fromFile), spec);
  const candidates = [base];
  if (/\.(?:js|jsx|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
    candidates.push(stem);
  }
  for (const prefix of candidates) {
    for (const ext of resolveExts) {
      const candidate = prefix + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs"]) {
      const idx = path.join(prefix, `index${ext}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return idx;
    }
  }
  return null;
}

const files = [];
for (const entry of scanRoots) walk(path.join(root, entry), files);

const problems = [];
for (const file of files) {
  const content = fs.readFileSync(file, "utf8");
  const relFrom = path.relative(root, file);
  if (!isCoveredByFiles(relFrom)) {
    problems.push(`UNPACKAGED SOURCE: ${relFrom} is not covered by package.json "files"`);
  }
  for (const match of content.matchAll(importRe)) {
    const spec = match[1];
    const resolved = resolveImport(file, spec);
    if (!resolved) {
      problems.push(`MISSING IMPORT: ${relFrom} -> "${spec}"`);
      continue;
    }
    const relTarget = path.relative(root, resolved);
    if (!isCoveredByFiles(relTarget)) {
      problems.push(`UNPACKAGED IMPORT: ${relFrom} -> "${spec}" (${relTarget} missing from package.json "files")`);
    }
  }
}

if (problems.length > 0) {
  console.error("Packaging check failed:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`Packaging check passed (${files.length} source files verified against package.json "files").`);
