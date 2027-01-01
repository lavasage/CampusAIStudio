import { ESLint } from 'eslint';
import { dirname, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import tseslint from 'typescript-eslint';
import { fileLines, legacyLimits } from '../eslint.config.mjs';

const root = resolve(import.meta.dirname, '..');
const fromRoot = (path) => relative(root, path).split(sep).join('/');
const sources = [
  'apps/web/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  'packages/shared/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
];

const wrappers = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'ParenthesizedExpression',
]);

function unwrap(node) {
  while (wrappers.has(node?.type)) node = node.expression;
  return node;
}

function forbidden(file, specifier) {
  const name = specifier.replaceAll('\\', '/').split(/[?#]/)[0];
  const web = fromRoot(file).startsWith('apps/web/');
  if (name.startsWith('.') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    const target = fromRoot(resolve(dirname(file), name));
    return !target.startsWith(web ? 'apps/web/' : 'packages/shared/');
  }
  const blocked = web
    ? /^(?:@prisma\/client|@campus-ai\/api|apps\/api\/src)(?:\/|$)/i
    : /^(?:apps|@campus-ai\/(?:api|web|worker))(?:\/|$)/i;
  return blocked.test(name);
}

const boundaries = {
  create(context) {
    function check(source, owner) {
      const node = unwrap(source);
      const name =
        node?.type === 'TemplateLiteral' && !node.expressions.length
          ? node.quasis[0].value.cooked
          : node?.type === 'Literal'
            ? node.value
            : undefined;
      if (typeof name !== 'string') {
        context.report({ node: source ?? owner, message: 'Expected a static module specifier.' });
      } else if (forbidden(context.filename, name)) {
        context.report({ node, message: 'Forbidden cross-layer import: ' + name });
      }
    }
    return {
      'ImportDeclaration, ExportNamedDeclaration[source], ExportAllDeclaration, ImportExpression, TSImportType':
        (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type === 'Identifier' && callee.name === 'require')
          check(node.arguments[0], node);
      },
    };
  },
};

// Use ESLint's own line counting even when run separately, with no inline overrides.
const ceilings = Object.entries(legacyLimits)
  .filter(([, limits]) => limits[2] !== undefined)
  .map(([file, [, , max]]) => ({ files: [file], rules: { 'max-lines': fileLines(max) } }));
const eslint = new ESLint({
  cwd: root,
  allowInlineConfig: false,
  overrideConfigFile: true,
  overrideConfig: [
    { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**'] },
    {
      languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
    },
    {
      files: sources,
      plugins: { arch: { rules: { boundaries } } },
      rules: { 'arch/boundaries': 'error' },
    },
    ...ceilings,
  ],
});

try {
  const results = await eslint.lintFiles([...sources, ...ceilings.flatMap(({ files }) => files)]);
  const failures = results.filter(({ errorCount }) => errorCount);
  if (failures.length) {
    const formatter = await eslint.loadFormatter('stylish');
    process.stderr.write(formatter.format(failures));
    process.exitCode = 1;
  } else {
    process.stdout.write(`Architecture checks passed (${ceilings.length} line ceilings).\n`);
  }
} catch (error) {
  process.stderr.write(`Architecture checks failed: ${error.message}\n`);
  process.exitCode = 1;
}
