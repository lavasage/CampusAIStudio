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
  await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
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
const act = (p: Page, a: string, value?: string) =>
  p
    .locator('[data-a="' + a + '"]' + (value ? '[data-v="' + value + '"]' : ''))
    .first()
    .click();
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
  return { base, assignmentId, other, spaceId, submit, studentId };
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
          const listed = p.waitForResponse((r) => r.url().endsWith(f.base + '/submissions'));
          await act(p, 'nav', 'reviews');
          expect((await listed).status()).toBe(200);
          await expect(p.locator('#main')).toHaveAttribute('data-page', 'reviews');
          await expect(p.locator('[aria-busy="true"] #main')).toHaveCount(0);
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
          const refreshed = t.waitForResponse((r) => r.url().endsWith(f.base + '/submissions'));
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
          await save.click();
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
