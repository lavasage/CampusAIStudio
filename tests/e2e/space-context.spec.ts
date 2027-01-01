import { expect, test } from '@playwright/test';
import copy from '../../packages/shared/src/copy/zh-CN.json';
import { act } from './actions.js';

for (const role of ['TEACHER', 'TA', 'STUDENT', 'SCHOOL_ADMIN'] as const) {
  test('global destinations and keyboard menu ' + role, async ({ page }) => {
    await page.goto('/');
    for (const name of [
      copy.roles[role],
      copy.login.demo.fill.replace('{role}', copy.roles[role]),
      copy.login.submit,
    ])
      await page.getByRole('button', { name, exact: true }).click();
    await expect(page.locator('#main')).toHaveCSS('scrollbar-width', 'none');
    const buttons = page.locator('#campus-pages [data-a=nav]');
    const w = copy.workspace;
    const destinations = {
      SCHOOL_ADMIN: [w.home, w.spaces, w.wallet, w.accounts],
      TA: [w.home, copy.campus.spaces, copy.campus.reviews],
      TEACHER: [w.home, w.studio, w.gallery],
      STUDENT: [w.home, w.studio, w.gallery],
    };
    await expect(buttons).toHaveText(destinations[role]);
    await expect(page.locator('.workspace-tab [data-v=home]')).toHaveCount(1);
    await expect(page.locator('.workspace-tab [data-a=closeTab]')).toHaveCount(0);
    const menu = page.locator('.toptools summary');
    await menu.press('Enter');
    await expect(page.locator('#themeBtn')).toBeVisible();
    await menu.press('Escape');
    await expect(menu).toBeFocused();
    await expect(page.locator('#themeBtn')).toBeHidden();
    if (role !== 'TEACHER') return;
    await act(page, 'nav', 'spaces');
    const cards = page.locator('.ia-space');
    await expect(cards.first()).toBeVisible();
    expect((await cards.first().boundingBox())!.width).toBeLessThanOrEqual(420);
    if (page.viewportSize()!.width >= 1200) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect
        .poll(() =>
          page
            .locator('.ia-cards')
            .first()
            .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length),
        )
        .toBe(4);
    }
    await act(page, 'layout', 'list');
    await expect(page.locator('.ia-list')).toBeVisible();
    await cards.first().click();
    const pick = page.locator('#spacePick');
    const id = await pick.inputValue();
    for (const key of ['members', 'resources', 'assignments', 'review', 'overview']) {
      await page.locator('.ia-tabs [data-v^="' + key + '|"]').click();
      await expect(pick).toHaveValue(id);
    }
    await page.reload();
    await expect(page.locator('#main')).toHaveAttribute('data-page', 'detail');
    await expect(pick).toHaveValue(id);
    await page.locator('#campus-pages [data-v=home]').click();
    await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
    const recent = page.locator('.workspace-projects [data-a=space]:visible').first();
    await expect(recent).toHaveAttribute('data-v', id);
    await recent.click();
    await expect(pick).toHaveValue(id);
  });
}

test('stale workspace restores the new account without changing the former recent list', async ({
  page,
  context,
}) => {
  await page.goto('/');
  for (const name of [
    copy.roles.TEACHER,
    copy.login.demo.fill.replace('{role}', copy.roles.TEACHER),
    copy.login.submit,
  ])
    await page.getByRole('button', { name, exact: true }).click();
  await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
  const { user } = await (await page.request.get('/api/v1/auth/me')).json();
  const key = 'cas:recent:' + user.tenantId + ':' + user.userId;
  await act(page, 'nav', 'spaces');
  await page.locator('.ia-space').first().click();
  await expect(page.locator('#main')).toHaveAttribute('data-page', 'detail');
  const prior = await page.evaluate((k) => localStorage.getItem(k), key);
  expect(prior).toBeTruthy();
  const tab = await context.newPage();
  const result = await tab.request.post('/api/v1/auth/login', {
    data: { account: 'S2401', password: 'CampusDemo2026' },
  });
  expect(result.ok()).toBeTruthy();
  await act(page, 'nav', 'spaces');
  await expect(page.locator('#identity')).toContainText(copy.roles.STUDENT);
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe(prior);
  await tab.close();
});

test('project stage dialogs and invitation-only membership', async ({ page }) => {
  const project = process.env.CAIS_E2E_PROJECT!;
  await page.goto('/');
  for (const name of [
    copy.roles.TEACHER,
    copy.login.demo.fill.replace('{role}', copy.roles.TEACHER),
    copy.login.submit,
  ])
    await page.getByRole('button', { name, exact: true }).click();
  await act(page, 'nav', 'spaces');
  await act(page, 'space', project);
  await page.locator('.ia-context [data-v^="assignments|"]').click();
  for (const [action, title] of [
    ['publish', '新建阶段'],
    ['editAssignment', '编辑阶段'],
  ] as const) {
    await act(page, action);
    await expect(page.locator('#dlgtitle')).toHaveText(title);
    const dialog = page.locator('#dlg');
    await expect(dialog).toContainText('阶段名称');
    await expect(dialog).toContainText('阶段要求与说明');
    if (action === 'publish') await expect(dialog).toContainText('标记为小组阶段');
    await expect(dialog).not.toContainText('作业');
    await page.keyboard.press('Escape');
  }
  await page.locator('.ia-context [data-v^="members|"]').click();
  const tabs = page.locator('button[data-member-tab]');
  await expect(tabs).toHaveText([copy.screening.members, copy.screening.assistants, /身份核验/]);
  await expect(page.locator('#request-pane,.member-requests')).toHaveCount(0);
  await tabs.last().click();
  await expect(page.locator('#identity-claims-host')).toBeVisible();
  await page.locator('#invite-open').click();
  const drawer = page.locator('dialog.invite-drawer');
  await drawer.getByRole('button', { name: copy.campus.admission.targetModePhone }).click();
  const grid = drawer.locator('.panel-form-grid').filter({ has: page.locator('input[type=tel]') });
  await expect(grid.locator('.sec-field')).toHaveCount(4);
  expect(
    await grid.evaluate((e) => getComputedStyle(e).gridTemplateColumns.split(' ').length),
  ).toBe(1);
  for (const type of ['tel', 'datetime-local']) {
    const field = grid.locator('input[type=' + type + ']');
    await expect(field).toBeVisible();
    expect((await field.boundingBox())!.width).toBeGreaterThan(230);
  }
});
