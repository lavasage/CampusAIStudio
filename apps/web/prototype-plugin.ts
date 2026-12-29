import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { Plugin } from 'vite';

// Only presentation declarations are compiled. The simulator, seed, identity picker,
// persistent business state and demo images never become part of the web bundle.
const fragments = [
  'icons',
  'ic',
  'btn',
  'badge',
  'field',
  'inp',
  'sel',
  'actions',
  'card',
  'heading',
  'stat',
  'stats',
  'metrics',
  'empty',
  'row',
  'todo',
  'table',
  'textCell',
  'track',
  'chips',
  'usageBar',
  'spaceTable',
  'spaceList',
  'dashboard',
  'memberList',
  'workTable',
  'logTable',
  'ledgerPage',
  'studioToolbar',
  'monitorView',
  'pipeline',
  'workspaceTools',
] as const;
const context = [
  'ui',
  'db',
  'esc',
  'fmt',
  'isStudent',
  'isAdmin',
  'isOps',
  'canWrite',
  'mayCreate',
  'demoSpace',
  'spaces',
  'spaceOf',
  'spaceMedia',
  'spaceCode',
  'spaceTitle',
  'project',
  'available',
  'pool',
  'used',
  'frozen',
  'locked',
  'stateBadge',
  'pendingWorks',
  'pendingAssignments',
  'mineTasks',
  'visibleWorks',
  'held',
  'total',
  'titlePage',
  'gatewayBadge',
  'nameOf',
  'lookupT',
  'ART',
  'studioPreview',
  'STUDIO_MODS',
  'CAMERAS',
  'RATIOS',
  'titles',
  'optionsSpace',
  'sampleShots',
  'area',
  'validLedger',
  'filteredLedger',
  'ledgerEventOptions',
  'dtime',
  'ledgerAmount',
  'consumed',
];
const prototype = fileURLToPath(new URL('./prototype.html', import.meta.url));
const copyPath = fileURLToPath(
  new URL('../../packages/shared/src/copy/zh-CN.json', import.meta.url),
);
const textFragments =
  /(?:[A-Za-z0-9]+ )?\p{Script=Han}+(?:[\p{Script=Han}，。·、（）\u3000？！…：]|[ /＋0-9A-Za-z%↓↑-]+(?=\p{Script=Han}))*/gu;

// Each status in the immutable prototype has one domain code and one editable label.
const statusLabels: Readonly<Record<string, string>> = {
  ACTIVE: 'onRoster',
  PENDING_EXIT: 'pendingExit',
  EXITED: 'exited',
  PENDING: 'pending',
  REVIEWED: 'reviewed',
};
type CopyEntry = string | { readonly status: string };
export function compilePrototype(html: string, copy: Readonly<Record<string, CopyEntry>>) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/i)?.[1];
  const shell = html.match(/<body>([\s\S]*?)<script>/i)?.[1];
  const script = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  if (!css || !shell || !script) throw Error('Missing prototype shell');
  const source = ts.createSourceFile(
    'views.js',
    script,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const nodes = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name)
      nodes.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement))
      for (const d of statement.declarationList.declarations) nodes.set(d.name.getText(source), d);
  }
  // Compile the original text nodes to lookups in the shared copy index. Keys
  // preserve the source phrase so an editor can find it in the prototype.
  function copyExpression(text: string, markup = false) {
    const parts: string[] = [];
    let offset = 0;
    for (const match of text.matchAll(textFragments)) {
      const key = match[0];
      if (!Object.hasOwn(copy, key)) throw Error('Missing prototype copy: ' + key);
      parts.push(JSON.stringify(text.slice(offset, match.index)));
      const entry = copy[key]!;
      const lookup =
        typeof entry === 'string'
          ? 'COPY.prototype[' + JSON.stringify(key) + ']'
          : 'COPY.campus[' + JSON.stringify(statusLabels[entry.status]) + ']';
      parts.push(markup ? 'escapeText(' + lookup + ')' : lookup);
      offset = match.index + key.length;
    }
    parts.push(JSON.stringify(text.slice(offset)));
    return '(' + parts.join('+') + ')';
  }
  function compile(name: string) {
    const node = nodes.get(name);
    if (!node) throw Error('Missing prototype renderer: ' + name);
    const start = node.getStart(source);
    let code = node.getText(source);
    const edits: { start: number; end: number; value: string }[] = [];
    function statusCode(node: ts.Node) {
      const entry = ts.isStringLiteral(node) ? copy[node.text] : undefined;
      if (entry && typeof entry === 'object') {
        if (!Object.hasOwn(statusLabels, entry.status))
          throw Error('Unknown prototype status: ' + entry.status);
        return entry.status;
      }
    }
    const isStatus = (node: ts.Node | undefined): node is ts.PropertyAccessExpression =>
      !!node && ts.isPropertyAccessExpression(node) && node.name.text === 'status';
    function visit(n: ts.Node) {
      // Keep the original controls, but bind their visible labels separately
      // from the user IDs and event codes used by actions and CSV filters.
      if (
        name === 'logTable' &&
        ts.isConditionalExpression(n) &&
        n.whenTrue.getText(source) === 'nameOf(l.actor)'
      ) {
        edits.push({
          start: n.getStart(source) - start,
          end: n.end - start,
          value: 'l.actorLabel',
        });
        return;
      }
      if (name === 'memberList' && ts.isCallExpression(n) && n.getText(source) === 'esc(id)') {
        edits.push({
          start: n.getStart(source) - start,
          end: n.end - start,
          value: 'esc(m.studentNumber)',
        });
        return;
      }
      if (
        name === 'ledgerPage' &&
        ts.isVariableDeclaration(n) &&
        n.name.getText(source) === 'events' &&
        n.initializer
      ) {
        edits.push({
          start: n.initializer.getStart(source) - start,
          end: n.initializer.end - start,
          value: 'ledgerEventOptions()',
        });
        return;
      }
      // The prototype compares localized labels. Compare DTO codes in predicates
      // while preserving localized labels everywhere they are displayed.
      let predicate: string | undefined;
      if (
        ts.isBinaryExpression(n) &&
        isStatus(n.left) &&
        [
          ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ].includes(n.operatorToken.kind)
      ) {
        const code = statusCode(n.right);
        if (code)
          predicate =
            n.left.expression.getText(source) +
            '.statusCode' +
            n.operatorToken.getText(source) +
            JSON.stringify(code);
      } else if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'includes' &&
        ts.isArrayLiteralExpression(n.expression.expression) &&
        isStatus(n.arguments[0])
      ) {
        const codes = n.expression.expression.elements.map(statusCode);
        if (codes.length && codes.every(Boolean))
          predicate =
            JSON.stringify(codes) +
            '.includes(' +
            n.arguments[0].expression.getText(source) +
            '.statusCode)';
      }
      if (predicate) {
        edits.push({ start: n.getStart(source) - start, end: n.end - start, value: predicate });
        return;
      }
      if (ts.isStringLiteral(n) && /\p{Script=Han}/u.test(n.text)) {
        const value = copyExpression(
          n.text,
          /[<>]|(?:placeholder|aria-label|title)="/.test(n.text),
        );
        edits.push({ start: n.getStart(source) - start, end: n.end - start, value });
      } else ts.forEachChild(n, visit);
    }
    visit(node);
    for (const edit of edits.reverse())
      code = code.slice(0, edit.start) + edit.value + code.slice(edit.end);
    return ts.isVariableDeclaration(node) ? 'const ' + code + ';' : code;
  }
  const views = fragments.map(compile).join('\n');
  // Session identity and term come from /me and the budget DTO. Keep the original
  // appbar/nav/stage/dialog structure and replace its demo-only controls.
  const chrome = shell
    .replace(/<span class="term">[^<]*<\/span>/, '<span class="term"></span>')
    .replace(/<button class="helpbtn" data-a="info"[\s\S]*?<\/button>/, '')
    .replace(
      /<button id="identity"[^>]*><\/button>/,
      '<span id="identity" role="status"></span><button class="helpbtn" data-a="logout"></button>',
    )
    .replace(
      /<span class="brand-text">[\s\S]*?<\/strong><span>[^<]*<\/span><\/span>/,
      '<span class="brand-text"><strong></strong><span></span></span>',
    );
  return {
    css,
    shell: chrome,
    module: `import {COPY} from '@campus-ai/shared';\nimport {escapeHtml as escapeText} from '/src/adapters/campus-data.ts';\nexport const shell=${copyExpression(chrome, true)};\nexport function createViews(ctx){const {${context.join(',')}}=ctx;\n${views}\nreturn {${fragments.filter((k) => k !== 'icons').join(',')}};}`,
  };
}
export function prototypePlugin(): Plugin {
  const id = 'virtual:campus-prototype';
  return {
    name: 'campus-prototype',
    resolveId(s) {
      if (s === id) return '\0' + id;
    },
    load(s) {
      if (s !== '\0' + id) return;
      this.addWatchFile(prototype);
      this.addWatchFile(copyPath);
      const { css, module } = compilePrototype(
        readFileSync(prototype, 'utf8'),
        JSON.parse(readFileSync(copyPath, 'utf8')).prototype,
      );
      return 'export const css=' + JSON.stringify(css) + ';' + module;
    },
    handleHotUpdate({ file, server }) {
      if (file === copyPath || file === prototype) {
        const m = server.moduleGraph.getModuleById('\0' + id);
        if (m) {
          server.moduleGraph.invalidateModule(m);
          server.ws.send({ type: 'full-reload' });
        }
      }
    },
  };
}
