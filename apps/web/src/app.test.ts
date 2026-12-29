import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { POINTS_PER_RMB, SEMESTER_BUDGET_DEFAULTS } from '@campus-ai/shared';

describe('web shared contract integration', () => {
  it('consumes integer pricing baseline without Prisma dependency', () => {
    expect(POINTS_PER_RMB).toBe(100);
    expect(SEMESTER_BUDGET_DEFAULTS.circuitBreakerPoints).toBe(7_840_000);
  });
});

it('keeps the web entry, sources and public assets white-label', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = globSync(
    ['index.html', '{src,public}/**/*.{html,ts,tsx,js,jsx,css,svg,json,webmanifest,txt}'],
    { cwd: root },
  );
  const blocked = [
    ['logo', 'icon'],
    ['\u5149\u8f89', '\u57ce\u5e02'],
  ].map((parts) => parts.join(''));
  expect(files).toContain('index.html');
  expect(files).toContain(join('src', 'pages', 'LoginPage.tsx'));
  const hits = files.filter((file) => {
    const content = readFileSync(join(root, file), 'utf8').toLowerCase();
    return blocked.some((term) => content.includes(term) || file.toLowerCase().includes(term));
  });
  expect(hits).toEqual([]);
});

it('keeps Chinese copy out of web source files', () => {
  const src = fileURLToPath(new URL('./', import.meta.url));
  const files = globSync('**/*.{html,ts,tsx,js,jsx,css,svg,json,webmanifest,txt}', { cwd: src });
  expect(files).toContain(join('pages', 'LoginPage.tsx'));
  expect(
    files.filter((file) => /\p{Script=Han}/u.test(readFileSync(join(src, file), 'utf8'))),
  ).toEqual([]);
});

it('keeps database and server dependencies out of the web app and its shared DTO package', () => {
  for (const url of [
    new URL('../', import.meta.url),
    new URL('../../../packages/shared/', import.meta.url),
  ]) {
    const root = fileURLToPath(url);
    const sources = globSync(['package.json', 'src/**/*.{ts,tsx,js,jsx}'], { cwd: root }).filter(
      (file) => !file.includes('.test.'),
    );
    expect(sources.length).toBeGreaterThan(3);
    expect(
      sources.filter((file) =>
        /@prisma\/|@campus-ai\/api\b/.test(readFileSync(join(root, file), 'utf8')),
      ),
    ).toEqual([]);
  }
});
