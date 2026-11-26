import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("../frontend/node_modules/typescript/lib/typescript.js");

const MAX_PARAMS = 5;
const MAX_PUBLIC_METHODS = 5;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SRC_DIR = path.join(REPO_ROOT, "frontend", "src");

function collectTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

function isClassMember(node) {
  return ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node);
}

function isPublicMethod(member, sourceFile) {
  if (!ts.isMethodDeclaration(member)) return false;
  const mods = member.modifiers ?? [];
  const hidden = mods.some(
    (m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
  );
  if (hidden) return false;
  const name = member.name.getText(sourceFile);
  return !name.startsWith("_");
}

function countEffectiveParams(node, sourceFile) {
  const raw = node.parameters.length;
  if (!isClassMember(node)) return raw;
  const hasExplicitThis = node.parameters.some((p) => p.name.getText(sourceFile) === "this");
  return hasExplicitThis ? raw : raw + 1;
}

function scanFile(filePath, violations) {
  const source = fs.readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");

  function visit(node) {
    if (ts.isFunctionLike(node)) {
      const total = countEffectiveParams(node, sourceFile);
      if (total > MAX_PARAMS) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const name = node.name ? node.name.getText(sourceFile) : "<anonymous>";
        violations.push(`${rel}:${line} function ${name} has ${total} params (>${MAX_PARAMS})`);
      }
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const methods = node.members.filter((m) => isPublicMethod(m, sourceFile));
      if (methods.length > MAX_PUBLIC_METHODS) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const name = node.name ? node.name.getText(sourceFile) : "<anonymous>";
        violations.push(
          `${rel}:${line} class ${name} has ${methods.length} public methods (>${MAX_PUBLIC_METHODS})`,
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}

const targetDirs = process.argv.slice(2);
const dirs = targetDirs.length > 0 ? targetDirs.map((d) => path.resolve(d)) : [DEFAULT_SRC_DIR];
const files = dirs.flatMap((d) => collectTsFiles(d));
const violations = [];
for (const file of files) {
  scanFile(file, violations);
}
if (violations.length > 0) {
  for (const item of violations) {
    console.error(`[TS BUDGET VIOLATION] ${item}`);
  }
  process.exit(1);
}
console.log(`[OK] TypeScript AST budgets passed (${files.length} files checked).`);
