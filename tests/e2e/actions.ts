import type { Page } from '@playwright/test';
export async function act(page: Page, action: string, value?: string) {
  if (
    action === 'nav' &&
    value === 'members' &&
    !(await page.locator('[data-a=nav][data-v=members]').count())
  ) {
    await page
      .locator('#main [data-a=space]:visible, .recent-links [data-a=space]:visible')
      .first()
      .click();
    await page.locator('.ia-tabs [data-v^="members|"]').click();
    return;
  }
  if (action === 'space') {
    await page
      .locator(':is(#main,.recent-links) [data-a=space][data-v="' + value + '"]:visible')
      .first()
      .click({ timeout: 10000 });
    return;
  }
  const target = page
    .locator('[data-a="' + action + '"]' + (value ? '[data-v="' + value + '"]' : ''))
    .first();
  if (await target.locator('xpath=ancestor::details[not(@open)]').count()) {
    await target.locator('xpath=ancestor::details[1]/summary').click();
  }
  await target.click({ timeout: 10000 });
}
