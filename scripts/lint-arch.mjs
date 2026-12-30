import { ESLint } from 'eslint';
import { dirname, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import tseslint from 'typescript-eslint';
import { fileLines, legacyLimits } from '../eslint.config.mjs';

const root = resolve(import.meta.dirname, '..');
const fromRoot = (path) => relative(root, path).split(sep).join('/');
const sources = [
  'apps/web/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  'packages/shared/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
];

function forbidden(file, specifier) {
  const name = specifier.replaceAll('\\', '/').split(/[?#]/)[0];
  const target =
    name.startsWith('.') || name.startsWith('/') || /^[A-Za-z]:\//.test(name)
      ? fromRoot(resolve(dirname(file), name))
      : name;
  const web = fromRoot(file).startsWith('apps/web/');
  const blocked = web
    ? /^(?:@prisma\/client|@campus-ai\/api|apps\/api\/src)(?:\/|$)/i
    : /^(?:apps|@campus-ai\/(?:api|web|worker))(?:\/|$)/i;
  return blocked.test(target) || blocked.test(name.replace(/^\/+/, ''));
}

const boundaries = {
  create(context) {
    function check(node) {
      const name =
        node?.type === 'TemplateLiteral' && !node.expressions.length
          ? node.quasis[0].value.cooked
          : node?.value;
      if (typeof name === 'string' && forbidden(context.filename, name)) {
        context.report({ node, message: 'Forbidden cross-layer import: ' + name });
      }
    }
    return {
      'ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType':
        (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      'CallExpression[callee.name="require"]': (node) => check(node.arguments[0]),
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
    { languageOptions: { parser: tseslint.parser } },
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
