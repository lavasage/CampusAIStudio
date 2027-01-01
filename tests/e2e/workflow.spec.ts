import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import copy from '../../packages/shared/src/copy/zh-CN.json';

const c = copy.campus;
async function signIn(page: Page, role: 'TEACHER' | 'STUDENT' | 'SCHOOL_ADMIN' | 'TA') {
  await page.goto('/');
  await page.getByRole('button', { name: copy.roles[role], exact: true }).click();
  await page
    .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles[role]) })
    .click();
  await page.getByRole('button', { name: copy.login.submit, exact: true }).click();
  await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
}
import { act } from './actions.js';
const confirm = (page: Page) =>
  page.locator('dialog').getByRole('button', { name: c.save, exact: true }).click();
test('teacher to budget to mobile generation and protected review, then archive', async ({
  browser,
  baseURL,
}, info) => {
  test.setTimeout(150000);
  const teacher = await browser.newPage({ baseURL }),
    admin = await browser.newPage({ baseURL }),
    studentContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } }),
    student = await studentContext.newPage();
  const exceptions: string[] = [];
  for (const p of [teacher, admin, student]) p.on('pageerror', (e) => exceptions.push(e.message));
  const title = 'Studio ' + randomUUID().slice(0, 8),
    assignment = 'Lighting ' + title;
  try {
    await signIn(teacher, 'TEACHER');
    await act(teacher, 'create');
    await teacher.locator('#spaceName').fill(title);
    const made = teacher.waitForResponse(
      (r) => r.url().endsWith('/api/v1/spaces') && r.request().method() === 'POST',
    );
    await confirm(teacher);
    const { id: space } = await (await made).json();
    await expect(teacher.locator('#main')).toHaveAttribute('data-page', 'detail');
    await act(teacher, 'dailyLimit');
    await teacher.locator('#dailyLimit').fill('5');
    await confirm(teacher);
    await expect(teacher.locator('dialog')).not.toBeVisible();
    await expect(teacher.locator('#main')).toContainText(c.spaceDaily + '5');
    await act(teacher, 'publish');
    await teacher.locator('#title').fill(assignment);
    await confirm(teacher);
    await expect(teacher.getByRole('heading', { name: assignment })).toBeVisible();
    const anotherAssignment = 'Editing ' + title;
    await act(teacher, 'publish');
    await teacher.locator('#title').fill(anotherAssignment);
    await teacher.locator('#manualSubmission').check();
    await confirm(teacher);
    await expect(teacher.getByRole('heading', { name: anotherAssignment })).toBeVisible();
    await act(teacher, 'nav', 'members');
    await act(teacher, 'import');
    await teacher.locator('#csv').fill('studentNumber,name\nS2401,Student\nS2402,Robin');
    await confirm(teacher);
    await expect(teacher.locator('.member-row')).toHaveCount(2);
    await expect(teacher.locator('.member-id .spacecode')).toHaveText(['S2401', 'S2402']);
    const author = teacher.locator('.member-row').filter({ hasText: 'S2401' });
    await expect(author.locator('.avatar')).toHaveText('S');
    await author.locator('[data-a=assignGroup]').click();
    await teacher.locator('#groupName').fill('Camera');
    await confirm(teacher);
    await expect(author).toContainText('Camera');
    await signIn(admin, 'SCHOOL_ADMIN');
    await act(admin, 'nav', 'wallet');
    await admin.locator('#spacePick').selectOption(space);
    await admin.locator('#fundamt').fill('1200');
    await admin.locator('#proof').fill('=BUDGET-73');
    await act(admin, 'fund');
    await expect(admin.locator('#fundamt')).toHaveValue('');
    await act(admin, 'nav', 'members');
    await admin
      .locator('.member-row')
      .filter({ hasText: 'S2401' })
      .locator('[data-a=editCap]')
      .click();
    await admin.locator('#points').fill('600');
    await admin.locator('#why').fill('Approved allowance');
    await admin.locator('#approver').fill('Finance');
    const adjusted = admin.waitForRequest((r) => r.url().endsWith('/interventions'));
    await confirm(admin);
    const req = await adjusted;
    expect(req.headers()['idempotency-key']).toBeTruthy();
    expect(req.postDataJSON()).toMatchObject({
      points: 600,
      approver: 'Finance',
      reason: 'Approved allowance',
    });
    await expect(
      admin.locator('.member-row').filter({ hasText: 'S2401' }).locator('.member-avail'),
    ).toContainText('600');
    await signIn(student, 'STUDENT');
    await act(student, 'nav', 'spaces');
    await act(student, 'space', space);
    await student
      .locator('.asgn-card')
      .filter({ hasText: assignment })
      .locator('[data-a=launch]')
      .click();
    await expect(student.locator('.studio-toolbar [data-a=studioMod]')).toHaveCount(5);
    await expect(student.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(student.locator('.bar-top')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await act(student, 'theme');
    await expect(student.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(student.locator('.bar-top')).toHaveCSS('background-color', 'rgb(28, 24, 21)');
    expect((await student.locator('.bar-top').boundingBox())!.height).toBeLessThan(105);
    await student.screenshot({ path: info.outputPath('studio-header-390.png') });
    await student.setViewportSize({ width: 1440, height: 900 });
    await expect(student.locator('.monitor header')).toBeInViewport();
    await expect(student.locator('.tab-host')).toHaveCSS(
      'background-color',
      'rgba(24, 20, 17, 0.88)',
    );
    await act(student, 'theme');
    await expect(student.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(student.locator('.tab-host')).toHaveCSS(
      'background-color',
      'rgba(255, 255, 255, 0.76)',
    );
    await student.screenshot({ path: info.outputPath('studio-desktop.png') });
    await student.setViewportSize({ width: 390, height: 844 });
    const jumps = student.locator('#studio-links button');
    for (const [index, target] of [
      [1, '.inspector-panel'],
      [2, '.monitor'],
      [3, '.studio-bottom'],
      [0, '.studio-toolbar'],
    ] as const) {
      await jumps.nth(index).click();
      await expect(student.locator(target)).toBeFocused();
      await expect(student.locator(target)).toBeInViewport();
      await expect(student.locator('#nav')).toBeInViewport({ ratio: 1 });
      expect(await student.evaluate(() => window.scrollY)).toBe(0);
    }
    await act(student, 'studioMod', 'script');
    await student.locator('[data-shot="0"]').fill('Wide');
    await act(student, 'studioMod', 'asset');
    await student.locator('#styleRef').fill('Ochre');
    await act(student, 'studioMod', 'director');
    await act(student, 'setRatio', '9:16');
    await act(student, 'studioMod', 'audio');
    await student.locator('#narration').fill('Dawn');
    await act(student, 'studioMod', 'canvas');
    await student.locator('#prompt').fill('A sunlit courtyard');
    await expect(student.locator('.quote-line strong')).toContainText('287');
    await expect(student.locator('.billing-space')).toHaveText(title);
    await expect(student.locator('.assignment-brief')).toContainText(c.spaceDaily + ' · 5');
    await act(student, 'savePrivate');
    await expect(student.locator('#toast')).toContainText(c.boards.saved);
    await student.reload();
    await expect(student.locator('#main')).toHaveAttribute('data-page', 'studio');
    await expect(student.locator('.bar-top')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await act(student, 'nav', 'spaces');
    await act(student, 'space', space);
    await student
      .locator('.asgn-card')
      .filter({ hasText: assignment })
      .locator('[data-a=launch]')
      .click();
    await expect(student.locator('#prompt')).toHaveValue('A sunlit courtyard');
    await act(student, 'studioMod', 'script');
    await expect(student.locator('[data-shot="0"]')).toHaveValue('Wide');
    await act(student, 'shareBoard');
    await confirm(student);
    await expect(student.locator('#toast')).toContainText(c.boards.sent);
    await act(student, 'studioMod', 'canvas');
    await student.locator('#prompt').fill('A sunlit courtyard, second shot');
    await student.locator('[data-a=generate]').scrollIntoViewIfNeeded();
    await expect(student.locator('.billing-space')).toBeInViewport();
    await expect(student.locator('.quote-line strong')).toContainText('287');
    expect(await student.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await student.screenshot({ path: info.outputPath('studio-390-light.png') });
    await act(student, 'theme');
    await expect(student.locator('html')).toHaveAttribute('data-theme', 'dark');
    await student.screenshot({ path: info.outputPath('studio-390-dark.png') });
    const accepted = student.waitForResponse(
      (r) => r.url().endsWith('/workflows/runs') && r.request().method() === 'POST',
    );
    await act(student, 'generate');
    const admission = await accepted;
    expect(admission.status()).toBe(202);
    expect(admission.request().headers()['idempotency-key']).toBeTruthy();
    const receipt = await admission.json();
    expect(receipt).toMatchObject({ frozenPoints: 287, availablePoints: '313' });
    expect(admission.request().postDataJSON().prompt).toContain('Ochre');
    await expect(student.locator('#toast')).toContainText('313');
    await expect(student.locator('#main')).toContainText(c.runStatus.SUCCEEDED, { timeout: 60000 });
    await act(student, 'asset');
    await expect(student.locator('dialog')).toContainText(c.boards.retain);
    const image = student.locator('dialog img');
    await expect(image).toBeVisible();
    expect(
      await image.evaluate((el: HTMLImageElement) => el.decode().then(() => el.naturalWidth)),
    ).toBeGreaterThan(0);
    const url = await student.locator('dialog a[download]').getAttribute('href');
    expect(url).toMatch(/^\/api\/v1\/assets\/.+\/content$/);
    const original = await student.request.get(url!);
    expect(original.status()).toBe(200);
    const bytes = await original.body();
    expect(bytes.length).toBeGreaterThan(0);
    await expect
      .poll(
        async () => {
          const response = await student.request.get('/api/v1/spaces/' + space + '/submissions');
          expect(response.status()).toBe(200);
          return ((await response.json()) as { workflowRunId: string }[]).filter(
            (w) => w.workflowRunId === receipt.runId,
          ).length;
        },
        { timeout: 30000 },
      )
      .toBe(1);
    const published = '/api/v1/spaces/' + space + '/teaching-snapshots';
    const snapshots = await (await teacher.request.get(published)).json();
    expect(snapshots).toHaveLength(2);
    const restorer = await student.context().newPage();
    await restorer.goto('/');
    await act(restorer, 'nav', 'spaces');
    await act(restorer, 'space', space);
    await restorer
      .locator('.asgn-card')
      .filter({ hasText: assignment })
      .locator('[data-a=launch]')
      .click();
    await expect(restorer.locator('#prompt')).toHaveValue('A sunlit courtyard, second shot');
    await restorer.locator('#prompt').fill('recovered after submission');
    const restored = restorer.waitForResponse(
      (r) => r.url().endsWith('/board') && r.request().method() === 'POST',
    );
    await restorer.reload();
    await expect(restorer.locator('#main')).toHaveAttribute('data-page', 'studio');
    await expect(restorer.locator('#prompt')).toHaveValue('recovered after submission');
    const savedDraft = await restored;
    expect(savedDraft.request().postDataJSON().share).toBe(false);
    expect((await savedDraft.json()).content.draft).toBe('recovered after submission');
    expect(await (await teacher.request.get(published)).json()).toEqual(snapshots);
    await restorer.close();
    await teacher.reload();
    await expect(teacher.locator('#main')).toHaveAttribute('data-page', 'detail');
    await act(teacher, 'nav', 'spaces');
    await act(teacher, 'space', space);
    await act(teacher, 'teachingSnapshots');
    await expect(teacher.locator('.board-version')).toHaveCount(2);
    await expect(
      teacher.locator('.board-version').filter({ hasText: c.boards.submitted }),
    ).toContainText('second shot');
    await expect(
      teacher.locator('.board-version').filter({ hasText: c.boards.shared }),
    ).not.toContainText('second shot');
    await teacher.locator('.board-version summary').first().click();
    await teacher.screenshot({ path: info.outputPath('teacher-submitted-version.png') });
    await act(teacher, 'close');
    await act(teacher, 'nav', 'reviews');
    await teacher.getByLabel(copy.screening.spaces, { exact: true }).selectOption(space);
    const thumbnail = teacher
      .locator('.review-card')
      .filter({ hasText: assignment })
      .locator('.review-thumb img');
    // In a long single-column queue the browser defers offscreen thumbnails.
    await thumbnail.scrollIntoViewIfNeeded();
    await expect(thumbnail).toBeVisible();
    await expect(thumbnail).toHaveClass(/sample-thumbnail/);
    expect(
      await thumbnail.evaluate((el: HTMLImageElement) => el.decode().then(() => el.naturalWidth)),
    ).toBeGreaterThan(0);
    await teacher.screenshot({ path: info.outputPath('review-wall.png') });
    const publish = thumbnail.locator('xpath=ancestor::article').locator('[data-publish]');
    await publish.click();
    await expect(publish).toHaveText(copy.screening.withdraw);
    const visitor = await browser.newPage({ baseURL });
    try {
      await visitor.goto('/');
      await visitor.locator('.reel button').first().click();
      await expect(visitor.locator('.screening video')).toBeVisible();
      await visitor.keyboard.press('Escape');
      await expect(visitor.locator('.screening')).toHaveCount(0);
    } finally {
      await visitor.close();
    }
    await teacher
      .locator('.review-card')
      .filter({ hasText: assignment })
      .locator('[data-a=work]')
      .click();
    await expect(teacher.locator('.grade-bar [data-publish]')).toHaveText(copy.screening.withdraw);
    await teacher.locator('.grade-bar [data-publish]').click();
    await expect(publish).toHaveText(copy.screening.publish);
    await teacher.locator('#score').fill('93');
    await teacher.locator('#comment').fill('Light and shadow');
    await teacher.locator('#recommend').check();
    const refreshed = teacher.waitForResponse((r) =>
      r.url().endsWith('/spaces/' + space + '/deliveries'),
    );
    await teacher.locator('dialog').getByRole('button', { name: c.refreshReviews }).click();
    const { submissions: latest } = await (await refreshed).json();
    expect(latest.length).toBeGreaterThan(0);
    await expect(teacher.locator('#form-status')).toHaveText(c.reviewsUpdated);
    await expect(teacher.locator('#score')).toHaveValue('93');
    await expect(teacher.locator('#comment')).toHaveValue('Light and shadow');
    await expect(teacher.locator('#recommend')).toBeChecked();
    await teacher
      .locator('dialog')
      .screenshot({ path: info.outputPath('grade-list-refreshed.png') });
    const reviewMedia = teacher.locator('dialog [data-a=asset]');
    const titles = await reviewMedia.allTextContents();
    expect(titles.length).toBeGreaterThan(1);
    await reviewMedia.first().click();
    await expect(teacher.locator('dialog img')).toHaveAttribute('src', url + '?preview=1');
    await expect(teacher.locator('#score')).toHaveValue('93');
    expect(new Set(titles).size).toBe(titles.length);
    const videoPreview = reviewMedia.filter({ hasText: c.video }).first();
    const videoId = await videoPreview.getAttribute('data-v');
    await videoPreview.click();
    await expect(videoPreview).toHaveAttribute('aria-pressed', 'true');
    await expect(reviewMedia.first()).toHaveAttribute('aria-pressed', 'false');
    await expect(teacher.locator('dialog video')).toHaveAttribute(
      'src',
      '/api/v1/assets/' + videoId + '/content?preview=1',
    );
    await expect(teacher.locator('dialog a[download]')).toHaveAttribute(
      'href',
      '/api/v1/assets/' + videoId + '/content',
    );
    await expect(teacher.locator('#score')).toHaveValue('93');
    await expect(teacher.locator('#comment')).toHaveValue('Light and shadow');
    await expect(teacher.locator('#recommend')).toBeChecked();
    await teacher.screenshot({ path: info.outputPath('review-preview.png') });
    await teacher.locator('dialog').getByRole('button', { name: '保存并下一份' }).click();
    await expect(teacher.locator('.review-card').filter({ hasText: assignment })).toContainText(
      '93',
    );
    const progress = teacher.locator('.class-progress');
    const completedRow = progress.locator('.row').filter({ hasText: 'S2401' });
    const openProgress = async () => {
      await act(teacher, 'nav', 'spaces');
      await act(teacher, 'space', space);
      await progress.getByLabel(c.selectAssignment).selectOption({ label: assignment });
    };
    await openProgress();
    await expect(completedRow).toContainText(c.graded.replace('{score}', '93'));
    const waitingRow = progress.locator('.row').filter({ hasText: 'S2402' });
    await expect(waitingRow).toContainText(c.notStarted);
    await expect(completedRow).toBeInViewport();
    await expect(waitingRow).toBeInViewport();
    await teacher.screenshot({ path: info.outputPath('class-progress.png') });
    await progress.getByLabel(c.selectAssignment).selectOption({ label: anotherAssignment });
    await expect(progress.getByText(c.notStarted, { exact: true })).toHaveCount(2);
    await progress.getByLabel(c.selectAssignment).selectOption({ label: assignment });
    await completedRow.getByRole('button', { name: c.task }).click();
    await expect(teacher.locator('#main')).toContainText(receipt.runId);
    await openProgress();
    await completedRow.getByRole('button', { name: c.viewResult }).click();
    await expect(teacher.locator('dialog a[download]')).toBeVisible();
    await act(teacher, 'close');
    await completedRow.getByRole('button', { name: c.reviewNote }).click();
    await expect(teacher.locator('#comment')).toHaveValue('Light and shadow');
    await expect(teacher.locator('#recommend')).toBeChecked();
    await act(teacher, 'close');
    await expect(student.locator('[data-order-status]')).toHaveAttribute(
      'data-order-status',
      'SUCCEEDED',
      { timeout: 30000 },
    );
    await expect(student.locator('dialog [data-a=shareGroup]')).toBeVisible();
    await act(student, 'shareGroup');
    await confirm(student);
    await expect(student.locator('dialog')).not.toBeVisible();
    await act(student, 'nav', 'spaces');
    await act(student, 'space', space);
    await act(student, 'sharedWorks');
    await expect(student.locator('#sharedResults')).toContainText(assignment);
    await student.locator('#mediaType').selectOption('audio');
    await expect(student.locator('#sharedResults')).toContainText(c.boards.noMatch);
    await student.locator('#mediaType').selectOption('image');
    await expect(student.locator('#sharedResults a[download]')).toHaveAttribute('href', url!);
    await expect(student.locator('#sharedResults')).toContainText(c.boards.retain);
    await expect(student.locator('#sharedResults img')).toBeVisible();
    await student.screenshot({ path: info.outputPath('shared-image-390.png') });
    await act(student, 'close');
    // A navigation selected during a slow refresh must reach its destination.
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    await student.route(
      '**/api/v1/spaces',
      async (route) => {
        await readGate;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await act(student, 'refresh');
      await act(student, 'nav', 'reviews');
    } finally {
      releaseRead();
    }
    await expect(student.locator('#main')).toHaveAttribute('data-page', 'reviews');
    await expect(student.locator('#nav [aria-current=page]')).toHaveText(copy.workspace.gallery);
    await expect(student.locator('#main h1')).toHaveText(c.reviews);
    await expect(student.locator('#toast')).toBeEmpty();
    await student
      .locator('.review-card')
      .filter({ hasText: assignment })
      .locator('[data-a=work]')
      .click();
    await expect(student.locator('dialog')).toContainText('Light and shadow');
    await act(student, 'close');
    const reopen = async () => {
      await act(student, 'nav', 'spaces');
      await act(student, 'space', space);
      await expect(student.locator('#main')).toHaveAttribute('data-page', 'detail');
      await expect(student.locator('#main h1')).toHaveText(title);
      await student
        .locator('.asgn-card')
        .filter({ hasText: anotherAssignment })
        .locator('[data-a=launch]')
        .click();
      await expect(student.locator('#prompt')).toBeVisible();
    };
    const runSingle = async (points: number, balance: number, referenceAssetId?: string) => {
      const request = student.waitForResponse(
        (r) => r.url().endsWith('/workflows/runs') && r.request().method() === 'POST',
      );
      await expect(student.locator('.billing-space')).toHaveText(title);
      await expect(student.locator('.quote-line strong')).toContainText(String(points));
      await act(student, 'generate');
      const response = await request;
      if (response.status() !== 202)
        throw Error('Run failed ' + response.status() + ' ' + (await response.json()).code);
      expect(response.status()).toBe(202);
      const body = response.request().postDataJSON();
      expect(body.spaceId).toBe(space);
      expect(body.steps).toEqual([
        {
          modelId: referenceAssetId ? 'seedance-2.0-mini' : 'seedream-5.5',
          quantity: 1,
          ...(referenceAssetId ? { referenceAssetId } : {}),
        },
      ]);
      expect(await response.json()).toMatchObject({
        frozenPoints: points,
        availablePoints: String(balance),
      });
      await expect(student.locator('#main')).toHaveAttribute('data-page', 'task');
      await expect(student.locator('[data-order-status]')).toHaveAttribute(
        'data-order-status',
        'SUCCEEDED',
        { timeout: 30000 },
      );
      await expect(student.locator('#main')).toContainText(c.runStatus.SUCCEEDED, {
        timeout: 30000,
      });
    };
    await reopen();
    await student.locator('#outputMode').selectOption('img');
    await student.locator('#prompt').fill('Courtyard at dusk');
    await runSingle(13, 300);
    await reopen();
    await student.locator('#outputMode').selectOption('vid');
    const refs = student.locator('#referenceAsset');
    await expect(refs.locator('option')).toHaveCount(2);
    await refs.selectOption({ index: 1 });
    const refId = await refs.inputValue();
    expect(refId).toBeTruthy();
    await act(student, 'savePrivate');
    await expect(student.locator('#toast')).toContainText(c.boards.saved);
    await student.reload();
    await expect(student.locator('#main')).toHaveAttribute('data-page', 'studio');
    await reopen();
    await expect(student.locator('#outputMode')).toHaveValue('vid');
    await expect(refs).toHaveValue(refId);
    await student.screenshot({ path: info.outputPath('reference-to-video-390.png') });
    await runSingle(248, 52, refId);
    await act(student, 'asset');
    await expect(student.locator('dialog video')).toHaveAttribute('src', /preview=1/);
    await act(admin, 'nav', 'ledger');
    for (const code of ['FROZEN', 'SETTLED', 'REGULAR_ALLOCATION'] as const) {
      await expect(admin.locator('#filterEvent option[value="' + code + '"]')).toHaveText(
        c.ledgerEvents[code],
      );
      await admin.locator('#filterEvent').selectOption(code);
      await expect(admin.locator('#ledgerResults')).toContainText(c.ledgerEvents[code]);
      await expect(admin.locator('#ledgerResults')).not.toContainText(code);
    }
    await admin.locator('#filterEvent').selectOption('REGULAR_ALLOCATION');
    const dl = admin.waitForEvent('download');
    await act(admin, 'export', 'filtered');
    const csv = (await (await dl).createReadStream())!;
    const chunks = [];
    for await (const chunk of csv) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString('utf8')).toContain("'=BUDGET-73");
    await act(admin, 'nav', 'wallet');
    await admin.screenshot({ path: info.outputPath('semester-budget.png') });
    await act(admin, 'archive');
    await admin.locator('#why').fill('Complete');
    await confirm(admin);
    await expect(admin.locator('[data-a=archive]')).toBeDisabled();
    await act(student, 'close');
    await act(student, 'logout');
    await signIn(student, 'STUDENT');
    await act(student, 'nav', 'reviews');
    const archived = student.locator('.review-card').filter({ hasText: assignment });
    await expect(archived).toContainText('93');
    await expect(archived).toContainText(c.recommend);
    await archived.locator('[data-a=work]').click();
    await expect(student.locator('dialog')).toContainText('Light and shadow');
    await student.screenshot({ path: info.outputPath('archived-feedback-390.png') });
    await student.locator('dialog [data-a=asset]').first().click();
    const previewImage = student.locator('dialog img');
    await expect(previewImage).toHaveAttribute('src', url + '?preview=1');
    expect(
      await previewImage.evaluate((el: HTMLImageElement) =>
        el.decode().then(() => el.naturalWidth),
      ),
    ).toBeGreaterThan(0);
    const preview = await student.request.get(url + '?preview=1');
    expect(preview.status()).toBe(200);
    expect(preview.headers()['content-disposition']).toBe('inline');
    expect(await preview.body()).toEqual(bytes);
    const originalLink = student.locator('dialog a[download]');
    await expect(originalLink).toHaveAttribute('href', url!);
    const download = student.waitForEvent('download');
    await originalLink.click();
    const stream = (await (await download).createReadStream())!;
    const parts = [];
    for await (const part of stream) parts.push(Buffer.from(part));
    expect(Buffer.concat(parts)).toEqual(bytes);
    const archivedFile = await student.request.get(url!);
    expect(archivedFile.status()).toBe(200);
    expect(archivedFile.headers()['content-disposition']).toBe('attachment');
    await expect(student.locator('dialog [data-a=useAgain]')).toHaveCount(0);
    await act(student, 'close');
    await act(student, 'nav', 'spaces');
    await act(student, 'space', space);
    await expect(student.locator('[data-a=launch]:enabled')).toHaveCount(0);
    await act(student, 'nav', 'tasks');
    await act(student, 'task', receipt.runId);
    await expect(student.locator('#main')).toContainText(c.runStatus.SUCCEEDED);
    await expect(student.locator('[data-a=useAgain],[data-a=retryRun]')).toHaveCount(0);
    await act(student, 'nav', 'ledger');
    const appealReason = 'Review ' + title;
    const resolution = 'Verified ' + title;
    await student.locator('#billing-appeals summary').click();
    const form = student.locator('.appeals-panel form');
    await form.locator('select').nth(0).selectOption(space);
    await form.locator('select').nth(1).selectOption(receipt.runId);
    await form.locator('textarea').fill(appealReason);
    await form.locator('button[type=submit]').click();
    await expect(student.locator('.appeals-item').filter({ hasText: appealReason })).toHaveCount(1);
    const notice = student.locator('.appeals-panel > .appeals-banner.ok');
    await expect(notice).toHaveText(c.appeals.submittedNotice);
    await act(admin, 'nav', 'ledger');
    await admin.locator('#billing-appeals summary').click();
    const appeal = admin.locator('.appeals-item').filter({ hasText: appealReason });
    await appeal.getByRole('button', { name: c.appeals.acceptBtn }).click();
    const refreshAppeals = student
      .locator('.appeals-panel')
      .getByRole('button', { name: c.refresh, exact: true });
    await expect(appeal.locator('.appeals-pill.live')).toHaveText(c.appeals.statuses.ACCEPTED);
    await refreshAppeals.click();
    const studentAppeal = student.locator('.appeals-item').filter({ hasText: appealReason });
    await expect(studentAppeal.locator('.appeals-pill.live')).toHaveText(
      c.appeals.statuses.ACCEPTED,
    );
    await expect(notice).toHaveText(c.appeals.statuses.ACCEPTED);
    await appeal.locator('textarea').fill(resolution);
    const confirmed = admin.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/api\/v1\/appeals\/[^/]+\/resolve$/.test(r.url()),
    );
    await appeal.getByRole('button', { name: c.appeals.resolveBtn }).click();
    const completed = await confirmed;
    expect(completed.status()).toBe(200);
    expect(await completed.json()).toMatchObject({ status: 'RESOLVED', result: resolution });
    await expect(appeal.locator('.appeals-pill.good')).toHaveText(c.appeals.statuses.RESOLVED);
    await expect(appeal.locator('textarea')).toHaveCount(0);
    await expect(
      appeal.locator('.appeals-body-block').filter({ hasText: c.appeals.resultDisplayLabel }),
    ).toContainText(resolution);
    await expect(appeal).toContainText(resolution);
    await student
      .locator('.appeals-panel')
      .getByRole('button', { name: c.refresh, exact: true })
      .click();
    await expect(student.locator('.appeals-item').filter({ hasText: appealReason })).toContainText(
      resolution,
    );
    await expect(
      student
        .locator('.appeals-item')
        .filter({ hasText: appealReason })
        .locator('.appeals-pill.good'),
    ).toHaveText(c.appeals.statuses.RESOLVED);
    await expect(notice).toHaveText(c.appeals.resolvedNotice);
    await expect(student.locator('.appeals-panel')).not.toContainText(c.appeals.submittedNotice);
    await expect(form.locator('option[value="' + receipt.runId + '"]')).toBeDisabled();
    await student.screenshot({ path: info.outputPath('student-appeal.png') });
    await studentAppeal.screenshot({ path: info.outputPath('student-appeal-result.png') });
    await student.locator('#billing-appeals summary').click();
    await student.locator('#filterSpace').selectOption(space);
    await student.locator('#filterEvent').selectOption('SETTLED');
    await expect(student.locator('#filterEvent option:checked')).toHaveText(c.ledgerEvents.SETTLED);
    await expect(student.locator('#ledgerResults')).toContainText(c.ledgerEvents.SETTLED);
    await expect(student.locator('#ledgerResults')).not.toContainText(/SETTLED|FROZEN/);
    for (const [path, body] of [
      ['/api/v1/workflows/runs', admission.request().postDataJSON()],
      ['/api/v1/workflows/runs/' + receipt.runId + '/rerun', { spaceId: space }],
    ] as const) {
      const response = await student.request.post(path, {
        data: body,
        headers: { 'Idempotency-Key': randomUUID() },
      });
      expect([403, 409]).toContain(response.status());
    }
    expect(exceptions).toEqual([]);
  } finally {
    await Promise.all([teacher.close(), admin.close(), studentContext.close()]);
  }
});
test('semester budget displays distinct watermarks from the school ledger', async ({
  page,
}, info) => {
  test.skip(
    !!process.env.PLAYWRIGHT_BASE_URL && !process.env.CAIS_E2E_PROJECT,
    'Requires the isolated semester fixtures',
  );
  await signIn(page, 'SCHOOL_ADMIN');
  await act(page, 'nav', 'wallet');
  const colors = new Set<string>();
  const meter = page.locator('.meter-panel');
  await expect(meter).toHaveClass(/\bok\b/);
  await expect(meter).toContainText(c.waterStatus.ok);
  colors.add(
    await meter.locator('.waterline i').evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  for (const [percent, level] of [
    [70, 'yellow'],
    [90, 'orange'],
    [98, 'hard'],
  ] as const) {
    await page.locator('#termPick').selectOption({ label: '0-PQA-' + percent });
    await expect(meter).toHaveClass(new RegExp('\\b' + level + '\\b'));
    await expect(meter).toContainText(percent + '.00%');
    await expect(meter).toContainText(c.waterStatus[level]);
    colors.add(
      await meter.locator('.waterline i').evaluate((el) => getComputedStyle(el).backgroundColor),
    );
    await meter.screenshot({ path: info.outputPath('water-' + percent + '.png') });
  }
  expect(colors.size).toBe(4);
});
test('TA registers a reserve request and the funded project exposes its shared balance and personal cap', async ({
  page,
}) => {
  test.setTimeout(60000);
  const project = process.env.CAIS_E2E_PROJECT;
  test.skip(!project, 'Requires the isolated project fixture');
  const evidence = 'Project reserve ' + randomUUID().slice(0, 8);
  const leave = async () => {
    await act(page, 'logout');
    await expect(page.getByRole('button', { name: copy.login.submit, exact: true })).toBeVisible();
  };
  await signIn(page, 'TA');
  await act(page, 'space', project!);
  await page.locator('.ia-tabs [data-v^="members|"]').click();
  await expect(page.locator('#spacePick')).toHaveValue(project!);
  await expect(page.locator('[data-a=editCap],[data-a=import],[data-a=approve]')).toHaveCount(0);
  await page.locator('.ia-tabs [data-v^="resources|"]').click();
  await page.locator('.resource-tabs [data-v^="supplements|"]').click();
  const other = 'Other request ' + randomUUID().slice(0, 8);
  for (const reason of [other, evidence]) {
    await act(page, 'memo');
    await page.locator('#points').fill('300');
    await page.locator('#why').fill(reason);
    await confirm(page);
    await expect(page.locator('#main')).toContainText(reason);
  }
  await leave();
  await signIn(page, 'SCHOOL_ADMIN');
  await page.locator('.row').filter({ hasText: evidence }).locator('[data-a=detailFunds]').click();
  await expect(page.locator('#spacePick')).toHaveValue(project!);
  const target = page.locator('.request-target');
  await expect(target).toContainText(evidence);
  await expect(target).toBeInViewport();
  await target.locator('[data-a=approve]').click();
  await expect(page.locator('dialog')).toContainText(evidence);
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).not.toBeVisible();
  const request = (reason: string) => page.locator('#main .row').filter({ hasText: reason });
  await expect(request(other)).toContainText(c.pendingStatus.PENDING);
  await request(evidence).locator('[data-a=approve]').click();
  await page.locator('dialog').getByRole('button', { name: c.approve, exact: true }).click();
  await expect(request(evidence)).toContainText(c.pendingStatus.APPROVED);
  await expect(request(other)).toContainText(c.pendingStatus.PENDING);
  await act(page, 'nav', 'home');
  await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
  await expect(request(other).locator('[data-a=detailFunds]')).toBeVisible();
  await expect(request(evidence)).toHaveCount(0);
  await page.reload();
  await expect(request(other).locator('[data-a=detailFunds]')).toBeVisible();
  await expect(request(evidence)).toHaveCount(0);
  await leave();
  await signIn(page, 'TEACHER');
  await act(page, 'space', project!);
  await page.locator('.ia-tabs [data-v^="members|"]').click();
  await expect(page.locator('#spacePick')).toHaveValue(project!);
  await act(page, 'editCap');
  await page.locator('#action').selectOption('SET_LIMIT');
  await page.locator('#points').fill('150');
  await page.locator('#why').fill('First project session');
  await confirm(page);
  await expect(page.locator('dialog:visible')).toHaveCount(0);
  await expect(page.locator('.member-avail')).toContainText('150');
  await leave();
  await signIn(page, 'STUDENT');
  await act(page, 'space', project!);
  await expect(page.locator('#main')).toContainText(c.projectBalance);
  await expect(page.locator('.row').filter({ hasText: c.projectBalance })).toContainText('300');
  await expect(page.locator('.row').filter({ hasText: c.cap })).toContainText('150');
});

test('unsupported account security hides all binding forms and can retry', async ({ page }) => {
  await signIn(page, 'STUDENT');
  await page.route('**/api/v1/auth/security', (route) => route.fulfill({ status: 403, json: {} }), {
    times: 1,
  });
  await act(page, 'nav', 'account');
  const panel = page.locator('.security-panel');
  await expect(panel).toContainText(c.securityUnavailable);
  await expect(panel.locator('form')).toHaveCount(0);
  await page.route('**/api/v1/auth/security', (route) =>
    route.fulfill({
      json: { contacts: [], simulated: false, channels: { sms: false, email: false } },
    }),
  );
  await panel.getByRole('button', { name: copy.login.session.retry }).click();
  await expect(panel).toContainText(c.security.contactsTitle);
  await expect(panel.locator('form')).toHaveCount(0);
});

test('independent ops route, school guard and leased manual patrol through the worker', async ({
  page,
}, info) => {
  await signIn(page, 'STUDENT');
  await page.goto('/ops');
  await expect(page).toHaveURL(/\/ops\/login$/);
  await expect(page.locator('#nav,.role-picker')).toHaveCount(0);
  await page.getByLabel(copy.ops.account, { exact: true }).fill('OPS01');
  const password = page.getByLabel(copy.ops.password, { exact: true });
  await expect(password).toHaveAttribute('placeholder', copy.login.fields.password.placeholder);
  await page.getByRole('button', { name: copy.login.passwordVisibility.show.ariaLabel }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: copy.login.passwordVisibility.hide.ariaLabel }).click();
  await expect(password).toHaveAttribute('type', 'password');
  await password.fill('CampusDemo2026');
  await page.getByRole('button', { name: copy.login.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/ops$/);
  await expect(page.getByRole('heading', { name: copy.ops.alerts })).toBeVisible();
  await page.goto('/');
  await expect(page).toHaveURL(/\/ops$/);
  await page.getByRole('button', { name: copy.ops.trigger }).click();
  await expect(
    page.getByRole('status').filter({ hasText: copy.ops.patrolState.COMPLETED }),
  ).toBeVisible({ timeout: 20000 });
  const incident = process.env.CAIS_E2E_INCIDENT;
  if (incident) {
    const form = page.locator('form').filter({ hasText: incident });
    await form.getByLabel(copy.ops.reason).fill('Verify the upstream receipt');
    await form.getByRole('button', { name: copy.ops.open }).click();
    const ticket = page.locator('.ops-ticket');
    const activeTicket = page
      .locator('.ops-row')
      .filter({ hasText: incident })
      .getByRole('button', { name: copy.ops.detail, exact: true });
    await expect(ticket).toContainText(incident);
    await expect(ticket).toContainText(c.runStatus.UNKNOWN_TIMEOUT);
    await expect(ticket).toContainText(copy.ops.settlementStatus.FEE_RECONCILIATION_REQUIRED);
    await expect(page.locator('main')).toContainText(copy.ops.deliveryEvents.WORKFLOW_QUEUED);
    await expect(page.locator('main')).not.toContainText(
      /UNKNOWN_TIMEOUT|FEE_RECONCILIATION_REQUIRED|WORKFLOW_QUEUED/,
    );
    await expect(activeTicket).toBeVisible();
    await expect(page.locator('body')).not.toContainText('PRIVATE_VISUAL_TEST');
    await page.screenshot({ path: info.outputPath('ops-ticket.png') });
    await ticket.getByRole('button', { name: copy.ops.close }).click();
    await expect(ticket).toHaveCount(0);
    await expect(activeTicket).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: copy.ops.closed })).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath('ops-console.png') });
});
