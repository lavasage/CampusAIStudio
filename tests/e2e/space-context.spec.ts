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
    await expect(buttons).toHaveCount(role === 'SCHOOL_ADMIN' ? 8 : 3);
    if (role !== 'SCHOOL_ADMIN')
      await expect(buttons).toHaveText([
        copy.campus.home,
        copy.campus.spaces,
        role === 'STUDENT' ? copy.campus.gallery : copy.campus.reviews,
      ]);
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
        .toBe(3);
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
    await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
    await expect(page.locator('.ia-home aside [data-a=space]')).toHaveCount(0);
    const recent = page
      .locator('.recent-links [data-a=space]:visible, .ia-quick [data-a=space]:visible')
      .first();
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
