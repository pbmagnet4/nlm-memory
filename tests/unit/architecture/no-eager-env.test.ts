import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function eagerReads(source: string, filename: string): string[] {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const lines: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) {
      let callee: ts.Node = node;
      while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;
      if (!ts.isCallExpression(callee.parent) || callee.parent.expression !== callee) return;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'env' &&
        ts.isIdentifier(node.expression) && node.expression.text === 'process') {
      lines.push(`${filename}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  for (const statement of file.statements) visit(statement);
  return lines;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

it('detects eager reads but permits lazy functions', () => {
  expect(eagerReads(`process.env.X;
export const a = process.env.X;
class C { x = process.env.X; static { process.env.X; } method() { return process.env.X; } }
const b = () => process.env.X;`, 'sample.ts')).toEqual(['sample.ts:1', 'sample.ts:2', 'sample.ts:3', 'sample.ts:3']);
});

it('detects immediately invoked functions but permits deferred functions', () => {
  expect(eagerReads(`(() => process.env.X)();
(function () { return process.env.X; })();
const later = () => process.env.X;
function deferred() { return process.env.X; }`, 'sample.ts')).toEqual(['sample.ts:1', 'sample.ts:2']);
});

it('does not read process.env in module-level initializers', () => {
  const root = process.cwd();
  const violations = sources(join(root, 'src')).flatMap(path => eagerReads(readFileSync(path, 'utf8'), relative(root, path)));
  expect(violations).toEqual([]);
});
