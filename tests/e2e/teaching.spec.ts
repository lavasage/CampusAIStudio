import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { teachingReceipt } from '../../apps/api/tests/teaching-storage.js';
import copy from '../../packages/shared/src/copy/zh-CN.json';

const c = copy.campus;
async function login(p: Page, role: 'TEACHER' | 'STUDENT' | 'SCHOOL_ADMIN') {
  await p.goto('/');
  await p.getByRole('button', { name: copy.roles[role], exact: true }).click();
  await p
    .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles[role]) })
    .click();
  await p.getByRole('button', { name: copy.login.submit, exact: true }).click();
  await expect(p.locator('#main')).toHaveAttribute('data-page', 'home', { timeout: 15000 });
}
async function request(p: Page, path: string, data?: object, status = 200) {
  const res = await p.request.fetch('/api/v1' + path, {
    method: data ? 'POST' : 'GET',
    data,
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(res.status(), await res.text()).toBe(status);
  return res.json();
}
import { act } from './actions.js';
test('every list filter stays in sync during a rejected refresh', async ({ page }) => {
  test.setTimeout(120000);
  const cases = [
    ['TEACHER', 'reviews', ['filter']],
    ['TEACHER', 'ledger', ['filterSpace', 'filterActor', 'filterEvent', 'ledgerSort']],
    ['SCHOOL_ADMIN', 'accounts', ['accountRoleFilter', 'accountStatusFilter']],
    ['STUDENT', 'gallery', ['gallerySpace', 'galleryType']],
  ] as const;
  let current = '';
  for (const [role, view, ids] of cases) {
    if (role !== current) {
      await page.context().clearCookies();
      await login(page, role);
      current = role;
    }
    await act(page, 'nav', view);
    await expect(page.locator('#main')).toHaveAttribute('data-page', view);
    await expect(page.locator('[aria-busy="true"] #main')).toHaveCount(0);
    const selections = () =>
      page.locator('#main select').evaluateAll((elements) =>
        elements.map((el) => {
          const s = el as HTMLSelectElement;
          return { id: s.id, disabled: s.disabled, value: s.value };
        }),
      );
    const before = await selections();
    expect(before.map((o) => o.id)).toEqual(expect.arrayContaining([...ids]));
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    await page.route(
      '**/api/v1/spaces',
      async (route) => {
        started.resolve();
        await release.promise;
        await route.fulfill({ status: 503, json: { code: 'REQUEST_FAILED' } });
      },
      { times: 1 },
    );
    try {
      await act(page, 'refresh');
      await started.promise;
      const during = await selections();
      const unlocked = during.filter((o) => !o.disabled).map((o) => o.id);
      console.log('FILTER LOCK', JSON.stringify({ view, ids, unlocked }));
      expect.soft(unlocked).toEqual([]);
      if (unlocked.includes('filter')) await page.locator('#filter').selectOption('REVIEWED');
    } finally {
      release.resolve();
    }
    await expect(page.locator('[aria-busy="true"] #main')).toHaveCount(0);
    expect.soft(await selections()).toEqual(before);
  }
});

test('teacher review wall does not depend on an unrelated ledger read', async ({ page }) => {
  await login(page, 'TEACHER');
  const release = Promise.withResolvers<void>();
  let reads = 0;
  await page.route('**/api/v1/ledger', async (route) => {
    reads++;
    await release.promise;
    await route.continue();
  });
  try {
    await act(page, 'nav', 'reviews');
    await expect(page.locator('#main')).toHaveAttribute('data-page', 'reviews');
    await expect(page.locator('#filter')).toBeEnabled();
    expect(reads).toBe(0);
  } finally {
    console.log('REVIEW WALL ledger requests', reads);
    release.resolve();
  }
});

async function setup(t: Page, s: Page, admin: Page) {
  await login(t, 'TEACHER');
  await login(s, 'STUDENT');
  await login(admin, 'SCHOOL_ADMIN');
  await act(t, 'create');
  const semesterId = await t.locator('#semester').inputValue();
  const name = 'Light ' + randomUUID().slice(0, 8);
  const { id: spaceId } = await request(t, '/spaces', { name, type: 'COURSE', semesterId });
  const base = '/spaces/' + spaceId;
  const studentId = (await request(s, '/auth/me')).user.userId;
  await request(t, base + '/roster/import', {
    csv: 'studentNumber,name\nS2401,Student\nS2403,Peer',
  });
  await request(admin, base + '/allocations', { points: 300, reason: 'Course' });
  await request(t, base + '/members/' + studentId + '/allowance', {
    action: 'GRANT',
    points: 150,
    reason: 'Study',
  });
  const assign = async (title: string) =>
    (
      await request(t, base + '/assignments', {
        title,
        manualSubmission: true,
        groupWork: false,
        isClassroomMode: true,
        allowedModelIds: ['seedream-5.5'],
        billingUnit: 'PER_STEP',
      })
    ).id as string;
  const assignmentId = await assign('Still life');
  const other = await assign('Contrast');
  const submit = async (task = assignmentId) => {
    const { runId } = await request(
      s,
      '/workflows/runs',
      {
        spaceId,
        assignmentId: task,
        prompt: name + ' daylight',
        steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
      },
      202,
    );
    const read = async () =>
      (await request(s, base + '/runs')).find((x: { id: string }) => x.id === runId);
    await expect
      .poll(read, { timeout: 60000 })
      .toMatchObject({ status: 'SUCCEEDED', studentId, settledPoints: 13, frozenPoints: 0 });
    const asset = (await read()).nodes[0].assets[0];
    const before = await request(t, base + '/runs');
    expect(before.some((r: { id: string }) => r.id === runId)).toBe(false);
    await request(s, base + '/runs/' + runId + '/submit-work', {});
    const delivered = (await request(t, base + '/submissions')).find(
      (x: { workflowRunId: string }) => x.workflowRunId === runId,
    );
    expect(delivered).toMatchObject({ studentId, assignmentId: task, review: null });
    const receipt = await teachingReceipt(spaceId, delivered.id, asset.id);
    expect(receipt.run).toEqual({
      id: runId,
      studentId,
      accountingFinalized: true,
      settledPoints: 13,
      frozenPoints: 0,
    });
    console.log('B2 DELIVERY', JSON.stringify(receipt));
    return { asset, runId, submission: delivered.id as string };
  };
  await t.reload();
  await expect(t.locator('#main')).toHaveAttribute('data-page', 'home');
  return { base, assignmentId, other, spaceId, submit, studentId, assign };
}

test.describe('Class progress, feedback and portfolio', () => {
  test.describe.configure({ timeout: 140000 });
  for (const scenario of ['progress', 'feedback', 'downloads'] as const)
    test('B2 ' + scenario, async ({ page: t, context, browser }, info) => {
      const s = await browser.newPage({
        baseURL: info.project.use.baseURL,
        viewport: info.project.use.viewport,
      });
      const admin = await browser.newPage({ baseURL: info.project.use.baseURL });
      try {
        const f = await setup(t, s, admin);
        const first = await f.submit();
        const review = f.base + '/submissions/' + first.submission + '/review';
        const peer = { score: 0, comment: 'Peer assessment', recommended: false };
        const readback = () => teachingReceipt(f.spaceId, first.submission, first.asset.id);
        const open = async (p: Page, id: string) => {
          const listed = p.waitForResponse((r) => r.url().endsWith(f.base + '/deliveries'));
          await act(p, 'nav', 'reviews');
          expect((await listed).status()).toBe(200);
          await expect(p.locator('#main')).toHaveAttribute('data-page', 'reviews');
          await expect(p.locator('[aria-busy="true"] #main')).toHaveCount(0);
          await p.getByLabel(copy.screening.spaces, { exact: true }).selectOption(f.spaceId);
          await act(p, 'work', id);
          await expect(p.locator('dialog #score')).toBeVisible();
        };
        if (scenario === 'progress') {
          await request(t, review, peer);
          const second = await f.submit();
          const records = await request(t, f.base + '/submissions');
          expect(records.map((x: { id: string }) => x.id)).toEqual([
            second.submission,
            first.submission,
          ]);
          await act(t, 'nav', 'spaces');
          await act(t, 'space', f.spaceId);
          const list = t.locator('.class-progress');
          await list.locator('#monitor').selectOption(f.assignmentId);
          const expected = c.progressSummary
            .replace('{total}', '2')
            .replace('{submitted}', '1')
            .replace('{graded}', '0');
          await expect(list).toContainText(expected);
          await act(t, 'progressFilter', 'pending');
          await expect(list.locator('.row')).toHaveCount(1);
          await expect(list.locator('[data-a=work]')).toHaveAttribute('data-v', second.submission);
          await list.locator('#studentFilter').fill('2403');
          await expect(list.locator('.row')).toHaveCount(0);
          await act(t, 'progressFilter', 'none');
          await expect(list.locator('.row')).toHaveText(/S2403/);
          await list.locator('#monitor').selectOption(f.other);
          await expect(list.locator('.row')).toHaveCount(2);
          await expect(list.locator('#studentFilter')).toHaveValue('');
          await list.locator('#monitor').selectOption(f.assignmentId);
          await expect(list.locator('[data-a=work]')).toHaveAttribute('data-v', second.submission);
          await list.screenshot({ path: info.outputPath('progress.png') });
          console.log(
            'B2 CLASS',
            JSON.stringify({
              first: first.submission,
              latest: second.submission,
              records,
              expected,
              visible: await list.locator('[data-a=work]').getAttribute('data-v'),
            }),
          );
        } else if (scenario === 'feedback') {
          const other = await f.submit(f.other);
          await open(t, first.submission);
          await t.locator('.queue-toggle').click();
          await expect(t.locator('.grade-queue')).toBeHidden();
          await t.locator('.queue-toggle').click();
          await t.getByRole('button', { name: copy.screening.parameters }).click();
          await expect(t.locator('.grade-info')).toBeVisible();
          await t.getByRole('button', { name: copy.screening.grade }).click();
          const score = t.locator('dialog #score'),
            comment = t.locator('dialog #comment');
          await score.fill('93');
          await comment.fill('First local note');
          await t.locator('#recommend').check();
          const tab = await context.newPage();
          await tab.goto('/');
          await expect(tab.locator('#main')).toHaveAttribute('data-page', 'home');
          await request(tab, review, peer);
          const save = t.locator('dialog button[type=submit]');
          const response = t.waitForResponse((r) => r.url().endsWith(review));
          await save.click();
          const status = (await response).status();
          const before = await readback();
          expect(status).toBe(409);
          expect(before.review).toMatchObject(peer);
          await expect(t.locator('#review-change')).toContainText(peer.comment);
          const refreshed = t.waitForResponse((r) => r.url().endsWith(f.base + '/deliveries'));
          await t
            .locator('dialog')
            .getByRole('button', { name: c.refreshReviews, exact: true })
            .click({ timeout: 10000 });
          expect((await refreshed).status()).toBe(200);
          await expect(t.locator('[aria-busy="true"] dialog')).toHaveCount(0);
          await expect(save).toBeHidden();
          await expect(score).toHaveValue('93');
          await expect(comment).toHaveValue('First local note');
          await expect(t.locator('#recommend')).toBeChecked();
          await t.locator('dialog').screenshot({ path: info.outputPath('feedback.png') });
          await t.keyboard.press('Escape');
          await open(t, other.submission);
          await expect(comment).toHaveValue('');
          await t.keyboard.press('Escape');
          await open(t, first.submission);
          await expect(comment).toHaveValue('First local note');
          await t.locator('#keep-edit').click();
          expect((await readback()).audit).toBe(1);
          let release!: () => void;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          let committed!: () => void;
          const written = new Promise<void>((resolve) => {
            committed = resolve;
          });
          await t.route(
            '**' + review,
            async (route) => {
              const server = await route.fetch();
              committed();
              await held;
              await route.fulfill({ response: server });
            },
            { times: 1 },
          );
          await save.click();
          try {
            await written;
            await comment.fill('Edited after send');
          } finally {
            release();
          }
          await expect(save).toBeEnabled();
          await expect(comment).toHaveValue('Edited after send');
          const middle = await readback();
          expect(middle.review).toMatchObject({
            score: 93,
            comment: 'First local note',
            recommended: true,
          });
          await t.locator('#comment').press('Control+Enter');
          await expect(t.locator('.grade-queue [aria-current=true]')).toHaveAttribute(
            'data-v',
            other.submission,
          );
          await expect(comment).toHaveValue('');
          await t.keyboard.press('Escape');
          await expect(t.locator('dialog')).toBeHidden();
          await t.reload();
          await open(t, first.submission);
          await expect(comment).toHaveValue('Edited after send');
          const final = await readback();
          const owner = (await request(s, f.base + '/submissions')).find(
            (x: { id: string }) => x.id === first.submission,
          );
          console.log('B2 FEEDBACK', JSON.stringify({ status, before, middle, final, owner }));
          expect(final.audit).toBe(3);
          expect(owner.review).toMatchObject({
            score: 93,
            comment: 'Edited after send',
            recommended: true,
          });
          expect(final.review).toMatchObject(owner.review);
          expect(
            (await teachingReceipt(f.spaceId, other.submission, other.asset.id)).review,
          ).toBeNull();
        } else {
          await s.clock.setFixedTime(new Date(Date.parse(first.asset.retainUntil) - 3600000));
          await act(s, 'nav', 'gallery');
          const section = s.locator('#main');
          const tile = section.locator('[data-asset="' + first.asset.id + '"]');
          await expect(tile).toContainText(c.boards.soon);
          await section.locator('#gallerySpace').selectOption(f.spaceId);
          await section.locator('#galleryType').selectOption('audio');
          await expect(section.locator('.worktile')).toHaveCount(0);
          await section.locator('#galleryType').selectOption('image');
          await act(s, 'galleryExpiry', 'soon');
          await tile.locator('input[type=checkbox]').check();
          await act(s, 'gallerySelected');
          await expect(section.locator('.worktile')).toHaveCount(1);
          await s.clock.setFixedTime(new Date(first.asset.retainUntil));
          await act(s, 'galleryExpiry', 'expired');
          await expect(tile).toContainText(c.boards.expired);
          await section.screenshot({ path: info.outputPath('gallery.png') });
          const file = s.waitForEvent('download');
          await tile.locator('a[download]').click();
          const bytes = await readFile(await (await file).path());
          const sha = createHash('sha256').update(bytes).digest('hex');
          const db = await readback();
          expect(bytes.length).toBeGreaterThan(0);
          expect(sha).toBe(db.sha);
          await act(s, 'galleryClear');
          await expect(tile.locator('input[type=checkbox]')).not.toBeChecked();
          const denied = await admin.request.get('/api/v1/assets/' + first.asset.id + '/content');
          expect(denied.status()).toBe(403);
          console.log(
            'B2 FILE',
            JSON.stringify({
              asset: first.asset.id,
              db,
              sha,
              bytes: bytes.length,
              denied: denied.status(),
            }),
          );
        }
      } finally {
        await s.close();
        await admin.close();
      }
    });
});

test.describe('Overlapping requests', () => {
  test.describe.configure({ timeout: 150000 });
  test.beforeEach(() => {
    if (process.env.PLAYWRIGHT_BASE_URL || !process.env.CAIS_E2E_PROJECT)
      throw Error('Use the isolated browser fixture only');
  });
  test('audit teaching: assignment visible after Esc and failed refresh matches persisted grade', async ({
    page: t,
    browser,
  }, info) => {
    test.setTimeout(200000);

    const s = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    const admin = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    const peer = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    try {
      const f = await setup(t, s, admin);
      const A = await f.submit(),
        B = await f.submit(f.other);
      await peer.goto('/');
      await peer.getByRole('button', { name: copy.roles.STUDENT, exact: true }).click();
      await peer
        .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles.STUDENT) })
        .click();
      await peer.getByLabel(copy.login.identifiers.student.label, { exact: true }).fill('S2403');
      await peer.getByRole('button', { name: copy.login.submit, exact: true }).click();
      await expect(peer.locator('#main')).toHaveAttribute('data-page', 'home');
      const peerId = (await request(peer, '/auth/me')).user.userId;
      await request(t, f.base + '/members/' + peerId + '/allowance', {
        action: 'GRANT',
        points: 100,
        reason: 'Study',
      });
      const { runId } = await request(
        peer,
        '/workflows/runs',
        {
          spaceId: f.spaceId,
          assignmentId: f.assignmentId,
          prompt: 'Peer daylight',
          steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
        },
        202,
      );
      const lookup = async () =>
        (await request(peer, f.base + '/runs')).find((r: { id: string }) => r.id === runId);
      await expect
        .poll(lookup, { timeout: 60000 })
        .toMatchObject({ status: 'SUCCEEDED', studentId: peerId, frozenPoints: 0 });
      await request(peer, f.base + '/runs/' + runId + '/submit-work', {});
      await act(t, 'nav', 'spaces');
      await expect(t.locator('#main')).toHaveAttribute('data-page', 'spaces');
      await expect(t.locator('[aria-busy="true"] #main')).toHaveCount(0);
      await act(t, 'space', f.spaceId);
      const panel = t.locator('.class-progress');
      const select = panel.locator('#monitor');
      const work = (account: string) =>
        panel
          .locator('#classProgressList .row')
          .filter({ hasText: account })
          .locator('[data-a=work]');
      await select.selectOption(f.assignmentId);
      await expect(work('S2401')).toHaveAttribute('data-v', A.submission);
      await work('S2403').click();
      await t.locator('dialog #score').fill('80');
      await t.locator('dialog #comment').fill('Grade for S2403 Still life');
      const requested = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      await t.route(
        '**' + f.base + '/deliveries',
        async (route) => {
          requested.resolve();
          await release.promise;
          await route.fulfill({ status: 503, json: { code: 'REQUEST_FAILED' } });
        },
        { times: 1 },
      );
      await t.locator('dialog button[type=submit]').click();
      try {
        await requested.promise;
        await t.keyboard.press('Escape');
        await expect(t.locator('dialog')).toBeHidden();
        if (await select.isEnabled()) await select.selectOption(f.other);
      } finally {
        release.resolve();
      }
      await expect(t.locator('[aria-busy="true"] #main')).toHaveCount(0);
      await expect(panel).toBeHidden();
      await expect(t.locator('#main .load-error')).toBeVisible();
      expect((await teachingReceipt(f.spaceId, A.submission, A.asset.id)).review).toBeNull();
      expect((await teachingReceipt(f.spaceId, B.submission, B.asset.id)).review).toBeNull();
      await t.locator('#main [data-a="refresh"]').click();
      await expect(select).toBeEnabled();
      await select.selectOption(f.other);
      await expect(work('S2401')).toHaveAttribute('data-v', B.submission);

      const title = await select.locator('option:checked').innerText();
      const target = await work('S2401').getAttribute('data-v');
      console.log(
        'GRADING TARGET',
        JSON.stringify({
          title,
          live: await select.inputValue(),
          assignmentA: f.assignmentId,
          assignmentB: f.other,
          workA: A.submission,
          workB: B.submission,
          target,
          toast: await t.locator('#toast').innerText(),
        }),
      );
      await panel.screenshot({ path: info.outputPath('audit-misgrade.png') });
      await work('S2401').click();
      await expect(t.locator('dialog #dlgtitle')).toContainText('Contrast');
      await expect(t.locator('dialog #dlgtitle')).toContainText('S2401');
      await t.locator('dialog #score').fill('92');
      await t.locator('dialog #comment').fill('Grade for S2401 ' + title);
      const posted = t.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/review'),
      );
      await t.locator('dialog button[type=submit]').click();
      const response = await posted;
      expect(response.status()).toBe(200);
      expect(response.url()).toContain('/submissions/' + B.submission + '/review');
      await expect(t.locator('dialog')).toBeHidden();
      const readA = await teachingReceipt(f.spaceId, A.submission, A.asset.id);
      const readB = await teachingReceipt(f.spaceId, B.submission, B.asset.id);
      console.log(
        'GRADING RECEIPT',
        JSON.stringify({
          visible: title,
          post: response.url(),
          status: response.status(),
          reviewA: readA.review,
          reviewB: readB.review,
        }),
      );
      expect.soft(readA.review).toBeNull();
      expect(readB.review).toMatchObject({ score: 92, comment: 'Grade for S2401 Contrast' });
    } finally {
      await peer.close();
      await s.close();
      await admin.close();
    }
  });
  test('audit feedback: acknowledged grade must not conflict with older cache after list 503', async ({
    page: t,
    browser,
  }, info) => {
    test.setTimeout(150000);
    const s = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    const admin = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    try {
      const f = await setup(t, s, admin);
      const first = await f.submit();
      const review = f.base + '/submissions/' + first.submission + '/review';
      const old = { score: 60, comment: 'v1 original grade', recommended: false };
      await request(t, review, old);
      await act(t, 'nav', 'reviews');
      await expect(t.locator('#main')).toHaveAttribute('data-page', 'reviews');
      await expect(t.locator('[aria-busy="true"] #main')).toHaveCount(0);
      await t.getByLabel(copy.screening.spaces, { exact: true }).selectOption(f.spaceId);
      await act(t, 'work', first.submission);
      const dialog = t.locator('dialog');
      const score = dialog.locator('#score');
      const comment = dialog.locator('#comment');
      const save = dialog.locator('button[type=submit]');
      await expect(score).toHaveValue('60');
      await expect(comment).toHaveValue(old.comment);
      await score.fill('80');
      await comment.fill('v2 server acknowledged');
      const committed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await t.route(
        '**' + review,
        async (route) => {
          const response = await route.fetch();
          console.log('AUDIT grade POST', response.status());
          committed.resolve();
          await release.promise;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      const failedList = t.waitForResponse(
        (r) => r.url().endsWith(f.base + '/deliveries') && r.status() === 503,
      );
      await t.route(
        '**' + f.base + '/deliveries',
        (r) => r.fulfill({ status: 503, json: { code: 'REQUEST_FAILED' } }),
        { times: 1 },
      );
      await save.click();
      try {
        await committed.promise;
        await score.fill('90');
        await comment.fill('v3 still editing');
      } finally {
        release.resolve();
      }
      await failedList;
      await expect(save).toBeEnabled();
      await expect(dialog.locator('#form-status')).toContainText(c.reviewLaterEdits);
      const stored = await teachingReceipt(f.spaceId, first.submission, first.asset.id);
      expect(stored.review).toMatchObject({
        version: 2,
        score: 80,
        comment: 'v2 server acknowledged',
      });
      await t.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await act(t, 'work', first.submission);
      await expect(score).toHaveValue('90');
      await expect(comment).toHaveValue('v3 still editing');
      const choice = dialog.locator('#review-change');
      console.log(
        'AUDIT stale grade',
        JSON.stringify({
          persisted: stored.review,
          draft: await comment.inputValue(),
          dialog: await dialog.innerText(),
          offerVisible: await choice.isVisible(),
        }),
      );
      await dialog.screenshot({ path: info.outputPath('audit-stale-grade.png') });
      if (await dialog.locator('#use-latest').isVisible()) {
        await dialog.locator('#use-latest').click();
        console.log(
          'AUDIT after adopting latest',
          await score.inputValue(),
          await comment.inputValue(),
        );
        expect.soft(await score.inputValue()).not.toBe('60');
        expect.soft(await comment.inputValue()).toBe('v2 server acknowledged');
      }
      await expect(choice).not.toContainText(old.comment, { timeout: 800 });
      await expect(choice).toBeHidden();
      await expect(score).toHaveValue('90');
      await expect(comment).toHaveValue('v3 still editing');
      await save.click();
      await expect(dialog).toBeHidden();
      const final = await teachingReceipt(f.spaceId, first.submission, first.asset.id);
      expect(final.review).toMatchObject({ version: 3, score: 90, comment: 'v3 still editing' });
    } finally {
      await s.close();
      await admin.close();
    }
  });
  test('audit progress: avoid false unsubmitted status when the lists straddle delivery', async ({
    page: t,
    browser,
  }, info) => {
    test.setTimeout(120000);

    const s = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    const admin = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    try {
      const f = await setup(t, s, admin);
      await act(t, 'nav', 'spaces');
      await expect(t.locator('#main')).toHaveAttribute('data-page', 'spaces');
      await expect(t.locator('[aria-busy="true"] #main')).toHaveCount(0);
      await act(t, 'space', f.spaceId);
      const panel = t.locator('.class-progress');
      await panel.locator('#monitor').selectOption(f.assignmentId);
      const row = panel.locator('#classProgressList .row').filter({ hasText: 'S2401' });
      await expect(row).toContainText(c.notStarted);
      // Replay the same authentic pre-submit response across both legacy reads.
      const older = await t.request.get('/api/v1' + f.base + '/submissions');
      expect(older.status()).toBe(200);
      expect(await older.json()).toEqual([]);
      const submitted = await f.submit();
      let separateReads = 0;
      await t.route(
        '**' + f.base + '/submissions',
        (route) => {
          separateReads++;
          return route.fulfill({ response: older });
        },
        {
          times: 2,
        },
      );
      const arrived = t.waitForResponse(
        (r) => r.url().endsWith(f.base + '/deliveries') && r.status() === 200,
      );
      await act(t, 'refresh');
      const { runs, submissions } = await (await arrived).json();
      expect(separateReads).toBe(0);
      expect(submissions).toContainEqual(
        expect.objectContaining({ id: submitted.submission, workflowRunId: submitted.runId }),
      );
      expect(runs).toContainEqual(
        expect.objectContaining({ id: submitted.runId, status: 'SUCCEEDED', hasSubmission: true }),
      );
      await expect(t.locator('[aria-busy="true"] #main')).toHaveCount(0);
      const persisted = await teachingReceipt(f.spaceId, submitted.submission, submitted.asset.id);
      expect(persisted.review).toBeNull();
      const shown = await row.innerText();
      console.log(
        'CONCURRENT PROGRESS',
        JSON.stringify({ shown, submission: submitted.submission }),
      );
      await expect(row.locator('[data-a=work]')).toHaveAttribute('data-v', submitted.submission);
      await expect(panel.locator('[data-v=pending] strong')).toHaveText('1');
      await expect(panel.locator('[data-v=ready] strong')).toHaveText('0');
      console.log(
        'AUDIT split reads',
        JSON.stringify({ run: submitted.runId, submission: persisted.submissionId, shown }),
      );
      await panel.screenshot({ path: info.outputPath('audit-split-progress.png') });
      await act(t, 'refresh');
      await expect(row.locator('[data-a=work]')).toHaveAttribute('data-v', submitted.submission);
      console.log('AUDIT after second refresh', await row.innerText());
      expect(shown).not.toContain(c.progressGroups.ready);
    } finally {
      await s.close();
      await admin.close();
    }
  });
  test('adopting the cloud version clears the earlier continuation reference', async ({
    page: t,
    browser,
  }, info) => {
    test.setTimeout(120000);
    const s = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    const admin = await browser.newPage({
      baseURL: info.project.use.baseURL,
      viewport: info.project.use.viewport,
    });
    try {
      const f = await setup(t, s, admin);
      const x = await f.submit();
      const path = f.base + '/assignments/' + f.assignmentId + '/board';
      const original = {
        draft: 'Cloud only',
        shots: ['', '', ''],
        styleRef: '',
        lockStyle: false,
        camera: '',
        ratio: '16:9',
        narration: '',
        soundtrack: '',
      };
      await request(s, path, { version: 0, content: original, share: false });
      await s.reload();
      await expect(s.locator('#main')).toHaveAttribute('data-page', 'home');
      await act(s, 'nav', 'tasks');
      await act(s, 'task', x.runId);
      await act(s, 'useAgain', x.runId);
      await act(s, 'keepRemote');
      await expect(s.locator('#prompt')).toHaveValue(original.draft);
      await s.route('**/api/v1/workflows/runs', (r) => r.fulfill({ status: 503 }), { times: 1 });
      const posted = s.waitForRequest(
        (r) => r.method() === 'POST' && r.url().endsWith('/workflows/runs'),
        { timeout: 10000 },
      );
      await act(s, 'generate');
      const body = (await posted).postDataJSON();
      console.log(
        'AUDIT continuation',
        JSON.stringify({
          run: x.runId,
          prompt: body.prompt,
          visible: await s.locator('#prompt').inputValue(),
        }),
      );
      expect(body.prompt).toContain(original.draft);
      expect(body.prompt).not.toContain(x.runId);
    } finally {
      await s.close();
      await admin.close();
    }
  });
});

test('ledger search returns matching ordered IDs on screen, API and CSV', async ({
  page: t,
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const s = await browser.newPage({ baseURL }),
    admin = await browser.newPage({ baseURL, viewport: t.viewportSize() });
  try {
    const f = await setup(t, s, admin);
    await f.submit();
    await f.submit(f.other);
    await admin.reload();
    await expect(admin.locator('#main')).toHaveAttribute('data-page', 'home');
    await act(admin, 'nav', 'ledger');
    await admin.locator('#filterSpace').selectOption(f.spaceId);
    await admin.locator('#ledgerSort').selectOption('amount_asc');
    for (const q of [c.systemActor, 'SyStEm', 'T001', c.ledgerEvents.SETTLED]) {
      await admin.locator('#searchText').fill(q);
      const rows: { id: string }[] = await request(
        admin,
        '/ledger?' + new URLSearchParams({ q, spaceId: f.spaceId, sort: 'amount_asc' }),
      );
      const ids = rows.map((r) => r.id);
      expect(ids.length).toBeGreaterThan(0);
      if (q !== 'T001') expect(ids).toHaveLength(2);
      await expect(admin.locator('#ledgerResults tbody tr td:first-child strong')).toHaveText(
        ids.map((id) => '#' + id),
      );
      const [download] = await Promise.all([
        admin.waitForEvent('download'),
        admin.locator('[data-a=export][data-v=filtered]').click(),
      ]);
      const csv = await readFile(await download.path(), 'utf8');
      expect(
        csv
          .trim()
          .split(/\r?\n/)
          .slice(1)
          .map((line) => line.split('"')[1]),
      ).toEqual(ids);
    }
  } finally {
    await s.close();
    await admin.close();
  }
});

test('dashboard keeps selected assignment through detail and studio', async ({
  page: t,
  browser,
  baseURL,
}) => {
  const s = await browser.newPage({ baseURL }),
    admin = await browser.newPage({ baseURL });
  try {
    const f = await setup(t, s, admin);
    for (const title of ['Tone', 'Shape', 'Light']) await f.assign(title);
    await s.reload();
    const path = s.locator('[data-a=section][data-v^="overview|' + f.spaceId + '|"]').last();
    const task = (await path.getAttribute('data-v'))!.split('|')[2]!;
    const folded = path.locator('xpath=ancestor::details[1]');
    await expect(folded).toHaveCount(1);
    await expect(path).toBeHidden();
    await folded.locator('summary').click();
    await expect(path).toBeVisible();
    await path.click();
    const card = s.locator('.asgn-card[aria-current=true]');
    await expect(card).toBeInViewport();
    await expect(card.locator('[data-a=launch]')).toHaveAttribute('data-v', task);
    await s.locator('.ia-context [data-a=openStudio]').click();
    await expect(s.locator('#assignPick')).toHaveValue(task);
  } finally {
    await s.close();
    await admin.close();
  }
});
