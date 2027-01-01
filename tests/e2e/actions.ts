import type { Page } from '@playwright/test';
export async function act(page: Page, action: string, value?: string) {
  if (action === 'nav' && value) {
    // On reload the shell mounts before the workspace restores its active tab.
    await page.locator('#main[data-page]').waitFor({ state: 'visible', timeout: 10000 });
    const primary = page.locator('#campus-pages [data-v="' + value + '"]');
    if (await primary.count()) {
      await primary.click({ timeout: 10000 });
      return;
    }
    const admin = await page.locator('#campus-pages [data-v=accounts]').count();
    if (admin && ['members', 'claims', 'brand', 'handover', 'ledger'].includes(value)) {
      await act(page, 'nav', value === 'ledger' ? 'wallet' : 'accounts');
      await page.locator('.ia-tabs [data-v="' + value + '"]').click({ timeout: 10000 });
      return;
    }
    if (value === 'spaces') {
      await act(page, 'nav', 'home');
      await page.locator('.workspace-projects [data-v=spaces]').click({ timeout: 10000 });
      return;
    }
    if (value === 'members') {
      const tab = page.locator('.ia-tabs [data-v^="members|"]');
      if (!(await tab.count())) {
        await act(page, 'nav', 'home');
        await page.locator('.workspace-projects [data-a=space]').first().click({ timeout: 10000 });
      }
      await tab.click({ timeout: 10000 });
      return;
    }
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
