import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';

// Per-file legacy ceilings: [function lines, complexity, optional non-comment file lines].
// Lower each ceiling as code is extracted. New files always use the defaults.
export const legacyLimits = {
  'apps/api/src/adapters/ai-gateway/ark.ts': [120, 24],
  'apps/api/src/adapters/ai-gateway/capabilities.ts': [80, 42],
  'apps/api/src/app.ts': [153, 17],
  'apps/api/src/modules/appeals/routes.ts': [87, 15],
  'apps/api/src/modules/auth-edu/access.ts': [90, 20],
  'apps/api/src/modules/auth-edu/account-routes.ts': [115, 15],
  'apps/api/src/modules/auth-edu/boards.ts': [174, 16],
  'apps/api/src/modules/auth-edu/education.ts': [80, 16],
  'apps/api/src/modules/auth-edu/enrollment.ts': [80, 16],
  'apps/api/src/modules/auth-edu/identity.ts': [266, 21, 356],
  'apps/api/src/modules/auth-edu/invitations.ts': [256, 20, 472],
  'apps/api/src/modules/auth-edu/ledger-routes.ts': [738, 15, 795],
  'apps/api/src/modules/auth-edu/routes.ts': [301, 15, 354],
  'apps/api/src/modules/auth-edu/school-controls.ts': [659, 15, 726],
  'apps/api/src/modules/auth-edu/session.ts': [157, 33],
  'apps/api/src/modules/auth-edu/teams.ts': [234, 29, 369],
  'apps/api/src/modules/auth-edu/verification.ts': [118, 19],
  'apps/api/src/modules/ledger/audit.ts': [81, 22],
  'apps/api/src/modules/ledger/member-funds.ts': [80, 29],
  'apps/api/src/modules/ledger/reversals.ts': [165, 52],
  'apps/api/src/modules/ops/patrol-queue.ts': [84, 15],
  'apps/api/src/modules/ops/routes.ts': [233, 15],
  'apps/api/src/modules/workflow/admission.ts': [238, 76],
  'apps/api/src/modules/workflow/callback.ts': [83, 22],
  'apps/api/src/modules/workflow/execution.ts': [157, 59, 472],
  'apps/api/src/modules/workflow/finalize.ts': [380, 107, 473],
  'apps/api/src/modules/workflow/legacy.ts': [130, 38],
  'apps/api/src/modules/workflow/reconcile.ts': [80, 21],
  'apps/web/src/adapters/campus-data.ts': [98, 17, 403],
  'apps/web/src/adapters/canvas.ts': [90, 15],
  'apps/web/src/adapters/http.ts': [80, 19],
  'apps/web/src/adapters/policy.ts': [80, 24],
  'apps/web/src/adapters/prototype-views.ts': [1678, 68, 1905],
  'apps/web/src/adapters/roster.ts': [120, 27],
  'apps/web/src/adapters/studio-board.ts': [230, 15, 328],
  'apps/web/src/adapters/workspace.ts': [2566, 253, 2667],
  'apps/web/src/App.tsx': [310, 33],
  'apps/web/src/components/AccountSecurityPanel.tsx': [503, 35, 508],
  'apps/web/src/components/AppealsPanel.tsx': [557, 26, 578],
  'apps/web/src/components/IdentityClaimsPanel.tsx': [220, 15],
  'apps/web/src/components/StudentInvitesPanel.tsx': [367, 20, 367],
  'apps/web/src/components/TeacherAdmissionPanel.tsx': [723, 32, 725],
  'apps/web/src/components/TeamsPanel.tsx': [683, 33, 681],
  'apps/web/src/pages/CampusWorkspace.tsx': [149, 40],
  'apps/web/src/pages/LoginPage.tsx': [599, 48, 610],
  'apps/web/src/pages/OpsPortal.tsx': [387, 20, 463],
  'apps/web/src/pages/StudentGate.tsx': [448, 38, 445],
  'apps/worker/src/consumer.ts': [94, 35],
  'apps/worker/src/runtime.ts': [208, 15],
  'apps/worker/src/transfer.ts': [123, 27],
};

export const fileLines = (max) => ['error', { max, skipBlankLines: true, skipComments: true }];
const tests = ['**/*.test.*', '**/*.spec.*'];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      'docs/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    files: ['apps/*/src/**/*.{ts,tsx,mts,cts}', 'packages/*/src/**/*.{ts,tsx,mts,cts}'],
    ignores: tests,
    rules: {
      'max-lines': fileLines(350),
      'max-lines-per-function': ['error', 80],
      complexity: ['error', 15],
      'no-restricted-syntax': ['error', 'CatchClause > BlockStatement[body.length=0]'],
    },
  },
  ...Object.entries(legacyLimits).map(([file, [length, complexity, lines]]) => ({
    files: [file],
    rules: {
      'max-lines-per-function': ['error', length],
      complexity: ['error', complexity],
      ...(lines ? { 'max-lines': fileLines(lines) } : {}),
    },
  })),
  {
    files: ['apps/web/src/**/*.{ts,tsx,mts,cts}'],
    ignores: [
      ...tests,
      'apps/web/src/adapters/workspace.ts',
      'apps/web/src/adapters/prototype-views.ts',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        { property: 'innerHTML' },
        { property: 'outerHTML' },
        { property: 'insertAdjacentHTML' },
      ],
    },
  },
  ...['packages/shared', 'apps/web', 'apps/api', 'apps/worker'].map((pkg) => ({
    files: [`${pkg}/src/**/*.{ts,tsx,mts,cts}`],
    ignores: tests,
    languageOptions: {
      parserOptions: { project: `./${pkg}/tsconfig.json`, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
    },
  })),
  prettierConfig,
);
