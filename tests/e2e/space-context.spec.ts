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
    await expect(page.locator('.ia-home aside [data-a=space]').first()).toHaveAttribute(
      'data-v',
      id,
    );
    await page.locator('.ia-home aside [data-a=space]').first().click();
    await expect(pick).toHaveValue(id);
  });
}
