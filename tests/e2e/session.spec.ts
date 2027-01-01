import { expect, test } from '@playwright/test';
import copy from '../../packages/shared/src/copy/zh-CN.json';

const accounts = {
  SCHOOL_ADMIN: 'ADM01',
  TEACHER: 'T001',
  TA: 'TA01',
  STUDENT: 'S2401',
  PLATFORM_OPS: 'OPS01',
} as const;

for (const role of Object.keys(accounts) as (keyof typeof accounts)[]) {
  test(
    'restores and revokes the live ' + role + ' session through the same-origin proxy',
    async ({ page, context }) => {
      if (role === 'PLATFORM_OPS') {
        await page.goto('/ops');
        await expect(page).toHaveURL(/\/ops\/login$/);
        await page.getByLabel(copy.ops.account, { exact: true }).fill('OPS01');
        await page.getByLabel(copy.ops.password, { exact: true }).fill('CampusDemo2026');
      } else {
        await page.goto('/');
        await page.getByRole('button', { name: copy.roles[role], exact: true }).click();
        await page
          .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles[role]) })
          .click();
      }
      await page.getByRole('button', { name: copy.login.submit, exact: true }).click();
      if (role === 'PLATFORM_OPS') {
        await page.waitForURL(/\/ops$/, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('main.ops-console')).toBeVisible();
        await expect(
          page.getByRole('heading', { name: copy.ops.overview, exact: true }),
        ).toBeVisible();
      }
      const account = page.getByRole('status').filter({ hasText: accounts[role] });
      await expect(account).toBeVisible();
      const cookie = (await context.cookies()).find((value) => value.name === 'campus_session')!;
      expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
      expect(await page.evaluate(() => document.cookie)).not.toContain(cookie.name);
      const [restore] = await Promise.all([
        page.waitForResponse(
          (response) => response.url().endsWith('/api/v1/auth/me') && response.status() === 200,
        ),
        page.reload(),
      ]);
      expect((await restore.json()).user).toMatchObject({ role, account: accounts[role] });
      await expect(account).toBeVisible();
      if (role !== 'PLATFORM_OPS') await page.locator('.toptools summary').click();
      await page.getByRole('button', { name: copy.login.session.logout, exact: true }).click();
      if (role === 'PLATFORM_OPS') await page.waitForURL(/\/ops\/login$/);
      await expect(
        page.getByRole('button', { name: copy.login.submit, exact: true }),
      ).toBeVisible();
      expect((await context.cookies()).filter((value) => value.name === cookie.name)).toHaveLength(
        0,
      );
      const replay = await page.request.get('/api/v1/auth/me', {
        headers: { cookie: cookie.name + '=' + cookie.value },
      });
      expect(replay.status()).toBe(401);
      await page.reload();
      await expect(
        page.getByRole('button', { name: copy.login.submit, exact: true }),
      ).toBeVisible();
    },
  );
}

test('can retry a failed session lookup and a failed logout', async ({ page }) => {
  await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 503 }));
  await page.goto('/');
  await expect(page.getByRole('status')).toContainText(copy.login.session.unavailable);
  await page.unroute('**/api/v1/auth/me');
  await page.getByRole('button', { name: copy.login.session.retry }).click();
  await page
    .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles.STUDENT) })
    .click();
  await page.getByRole('button', { name: copy.login.submit, exact: true }).click();
  await page.route('**/api/v1/auth/logout', (route) => route.fulfill({ status: 503 }));
  const logout = page.getByRole('button', { name: copy.login.session.logout, exact: true });
  await page.locator('.toptools summary').click();
  await logout.click();
  await expect(page.getByRole('alert')).toHaveText(copy.login.session.logoutFailed);
  await expect(page.locator('#identity')).toContainText(accounts.STUDENT);
  await page.unroute('**/api/v1/auth/logout');
  await page.locator('.toptools summary').click();
  await logout.click();
  await expect(page.getByRole('button', { name: copy.login.submit, exact: true })).toBeVisible();
});
