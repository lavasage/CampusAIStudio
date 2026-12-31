import { expect, test, type Page } from '@playwright/test';
import copy from '../../packages/shared/src/copy/zh-CN.json';

const campusRoles = ['STUDENT', 'TEACHER', 'TA', 'SCHOOL_ADMIN'] as const;
const accounts = {
  STUDENT: 'S2401',
  TEACHER: 'T001',
  TA: 'TA01',
  SCHOOL_ADMIN: 'ADM01',
  PLATFORM_OPS: 'OPS01',
};
type Role = (typeof campusRoles)[number];

function roleButton(page: Page, role: Role) {
  const name = copy.roles[role];
  return page.getByRole('button', { name, exact: true });
}

function demoButton(page: Page, role: Role) {
  return page.getByRole('button', {
    name: copy.login.demo.fill.replace('{role}', copy.roles[role]),
    exact: true,
  });
}

async function expectLayout(page: Page, role: Role, size: { width: number; height: number }) {
  const frame = page.locator('.app-frame');
  await expect(frame).toHaveCSS('background-image', /bfa-campus-concept[^"]*\.jpg/);
  await expect(frame).toHaveCSS('background-position', /50% 50%$/);
  await expect(frame).toHaveCSS('background-size', /cover$/);
  expect(await frame.boundingBox()).toEqual({ x: 0, y: 0, ...size });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
  await expect(page.locator('figcaption')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(
    /校园概念建筑|光影工坊|北京电影学院怀柔校区|高校教务/,
  );
  const picker = page.getByRole('region', { name: copy.login.chooseRole });
  const panel = page.getByRole('region', {
    name: '登录',
    exact: true,
  });
  const tiles = picker.locator('.role-grid button');
  await expect(tiles).toHaveCount(4);
  const [student, teacher, ta, admin] = await tiles.evaluateAll((elements) =>
    elements.map((element) => element.getBoundingClientRect().toJSON()),
  );
  expect([teacher.y, ta.y, admin.y]).toEqual([student.y, student.y, student.y]);
  expect(teacher.x).toBeGreaterThanOrEqual(student.right);
  expect(ta.x).toBeGreaterThanOrEqual(teacher.right);
  expect(admin.x).toBeGreaterThanOrEqual(ta.right);
  await expect(picker.getByText(copy.roles.PLATFORM_OPS, { exact: false })).toHaveCount(0);
  await expect(page.locator('[href^="/ops"]')).toHaveCount(0);
  const left = (await picker.boundingBox())!;
  const right = (await panel.boundingBox())!;
  if (size.width === 390) {
    expect(left.y).toBeGreaterThan(right.y);
    const logo = page.getByRole('img', { name: copy.brand.logoAlt });
    const box = (await logo.boundingBox())!;
    const ratio = await logo.evaluate(
      (img: HTMLImageElement) => img.naturalWidth / img.naturalHeight,
    );
    expect(box.height).toBeGreaterThanOrEqual(28);
    expect(box.width / box.height).toBeCloseTo(ratio, 1);
    expect(box.width).toBeLessThanOrEqual(180);
    const product = (await page.locator('.brand strong').boundingBox())!;
    expect(product.x).toBeGreaterThanOrEqual(box.x + box.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
  } else expect(left.x + left.width).toBeLessThanOrEqual(right.x + right.width);

  await expect(page.getByLabel(copy.login.fields.tenantCode.label)).toHaveCount(0);
  for (const control of [
    ...campusRoles.map((option) => roleButton(page, option)),
    page.getByRole('banner'),
    panel,
    page.getByLabel(copy.login.identifiers[role === 'STUDENT' ? 'student' : 'staff'].label, {
      exact: true,
    }),
    page.getByLabel(copy.login.fields.password.label, { exact: true }),
    page.getByRole('button', { name: copy.login.submit, exact: true }),
    demoButton(page, role),
  ]) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
}

test('covers the viewport and arranges the role segments and form in both themes', async ({
  page,
  viewport,
}, testInfo) => {
  await page.goto('/');
  await expect(page.locator('.app-frame')).toHaveCSS('background-image', /radial-gradient/);
  await expect(page.locator('.brand strong')).toHaveText('工程中心项目制 AI 影像创作实践平台');
  await expect(page.getByRole('button', { name: copy.login.submit, exact: true })).toBeInViewport({
    ratio: 1,
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport!.width);
  await expect(page.getByRole('button', { name: copy.login.submit, exact: true })).toHaveCSS(
    'background-color',
    'rgb(197, 38, 32)',
  );
  await page.screenshot({ path: testInfo.outputPath('solid-login.png') });
  await page.evaluate(() =>
    localStorage.setItem(
      'campus_brand_config_v1',
      JSON.stringify({ backgroundUrl: 'campus', logoUrl: 'campus', accentPreset: 'crimson' }),
    ),
  );
  const [photo] = await Promise.all([
    page.waitForResponse((response) => /bfa-campus-concept[^/]*\.jpg/.test(response.url())),
    page.goto('/'),
  ]);
  expect(photo.ok()).toBe(true);
  const logo = page.getByRole('img', { name: copy.brand.logoAlt });
  await expect(logo).toBeVisible();
  await logo.evaluate((element: HTMLImageElement) => element.decode());
  await expect(page.getByRole('banner')).toContainText(copy.brand.product);
  const html = page.locator('html');
  const login = page.getByRole('button', { name: copy.login.submit, exact: true });
  const sizes = [viewport!];
  if (viewport?.width === 1440) sizes.push({ width: 1920, height: 1080 });
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect(html).toHaveAttribute('data-theme', 'light');
    await expect(login).toHaveCSS('background-color', 'rgb(214, 40, 40)');
    await expectLayout(page, 'STUDENT', size);
    await page.screenshot({
      path: testInfo.outputPath(`login-${size.width}x${size.height}-light.png`),
    });

    await roleButton(page, 'TEACHER').click();
    await page.getByRole('button', { name: copy.theme.dark.switchLabel }).click();
    await page.mouse.move(0, 0);
    await expect(html).toHaveCSS('color-scheme', 'dark');
    await expect(login).toHaveCSS('background-color', 'rgb(224, 46, 56)');
    await expectLayout(page, 'TEACHER', size);
    await page.screenshot({
      path: testInfo.outputPath(`login-${size.width}x${size.height}-dark.png`),
    });
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await page.getByRole('button', { name: copy.theme.light.switchLabel }).click();
    await page.mouse.move(0, 0);
  }
});

test('focuses invalid fields and clears stale credentials and errors on a role change', async ({
  page,
}) => {
  const attempts: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/v1/auth/login')) attempts.push(request.method());
  });
  await page.goto('/');
  const tenant = page.getByLabel(copy.login.fields.tenantCode.label);
  const password = page.getByLabel(copy.login.fields.password.label, { exact: true });
  const submit = page.getByRole('button', { name: copy.login.submit, exact: true });
  await expect(tenant).toHaveCount(0);
  const contact = page.getByLabel(copy.login.identifiers.student.label, { exact: true });
  await contact.fill('  ');
  await submit.click();
  await expect(contact).toBeFocused();
  await expect(contact).toHaveAttribute('aria-invalid', 'true');
  await expect(
    page.getByLabel(copy.login.identifiers.student.label, { exact: true }),
  ).toHaveAccessibleDescription(copy.login.identifiers.student.required);
  await expect(password).toHaveAccessibleDescription(copy.login.fields.password.required);
  await contact.fill('student@example.test');
  await expect(contact).toHaveAttribute('aria-invalid', 'false');
  await password.fill('previous-role-password');
  await page.getByRole('button', { name: copy.login.passwordVisibility.show.ariaLabel }).click();
  await roleButton(page, 'TA').click();
  const account = page.getByLabel(copy.login.identifiers.staff.label, { exact: true });
  await expect(tenant).toHaveCount(0);
  await expect(account).toHaveValue('');
  await expect(account).toHaveAttribute('aria-invalid', 'false');
  await expect(password).toHaveValue('');
  await expect(password).toHaveAttribute('type', 'password');
  await submit.click();
  await expect(account).toBeFocused();
  await expect(account).toHaveAccessibleDescription(copy.login.identifiers.staff.required);
  expect(attempts).toEqual([]);
});

test('four campus roles switch the form, demo only fills it, and the server determines the session', async ({
  page,
}) => {
  const requests: { method: string; data: unknown }[] = [];
  let release!: () => void;
  const holdFirst = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/v1/auth/login', async (route) => {
    const request = route.request();
    requests.push({ method: request.method(), data: request.postDataJSON() });
    if (requests.length === 1) {
      await holdFirst;
      await route.fulfill({ status: 401, json: {} });
    } else {
      await route.fulfill({
        json: {
          user: {
            userId: 'u2',
            tenantId: 't2',
            tenantName: 'Pilot Academy',
            displayName: 'Lin He',
            account: 'A1024',
            role: 'STUDENT',
          },
        },
      });
    }
  });
  await page.route('**/api/v1/student/identity', (r) =>
    r.fulfill({
      json: { status: 'VERIFIED', studentNumber: 'A1024', name: 'Lin He', reason: null },
    }),
  );
  for (const path of ['/spaces', '/ledger'])
    await page.route('**/api/v1' + path, (r) => r.fulfill({ json: [] }));
  await page.goto('/');
  const password = page.getByLabel(copy.login.fields.password.label, { exact: true });
  const activeBackground = await roleButton(page, 'STUDENT').evaluate(
    (button) => getComputedStyle(button).backgroundColor,
  );
  for (const role of campusRoles) {
    const button = roleButton(page, role);
    await expect(button).toBeInViewport({ ratio: 1 });
    await expect(button).toHaveAccessibleName(copy.roles[role]);
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(button).toHaveCSS('background-color', activeBackground);
    await expect(
      page
        .getByRole('region', { name: copy.login.chooseRole })
        .getByRole('button', { pressed: true }),
    ).toHaveCount(1);
    await expect(page.locator('.login-theme').getByRole('button', { pressed: true })).toHaveCount(
      1,
    );
    await expect(page.getByRole('button', { pressed: true })).toHaveCount(2);
    await expect(
      page.getByRole('heading', {
        name: '登录',
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText(copy.login.profiles[role].intro, { exact: true })).toHaveCount(0);
    const field = copy.login.identifiers[role === 'STUDENT' ? 'student' : 'staff'];
    const account = page.getByLabel(field.label, { exact: true });
    await expect(account).toHaveAttribute('placeholder', field.placeholder);
    await expect(account).toHaveValue('');
    await expect(password).toHaveValue('');
    await demoButton(page, role).click();
    await expect(account).toHaveValue(accounts[role]);
    await expect(password).toHaveValue('CampusDemo2026');
  }
  expect(requests).toEqual([]);
  await expect(password).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: copy.login.passwordVisibility.show.ariaLabel }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: copy.login.passwordVisibility.hide.ariaLabel }).click();
  await expect(password).toHaveAttribute('type', 'password');
  const account = page.getByLabel(copy.login.identifiers.staff.label, { exact: true });
  const login = page.getByRole('button', { name: copy.login.submit, exact: true });
  await login.click();
  try {
    await expect(page.getByRole('button', { name: copy.login.submitting })).toBeDisabled();
    await expect(account).toBeDisabled();
    await expect(roleButton(page, 'STUDENT')).toBeDisabled();
    await expect(demoButton(page, 'SCHOOL_ADMIN')).toBeDisabled();
    await page.locator('form').evaluate((form) => form.requestSubmit());
  } finally {
    release();
  }
  await expect(page.getByRole('alert')).toHaveText(copy.errors.login.invalidCredentials);
  await expect(login).toBeEnabled();
  await roleButton(page, 'TEACHER').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(account).toHaveValue('');
  await expect(page.getByLabel(copy.login.fields.tenantCode.label)).toHaveCount(0);
  await account.fill(' A1024 ');
  await password.fill(' another password ');
  await page.route('**/api/v1/auth/me', (route) =>
    route.fulfill({
      json: {
        user: {
          userId: 'u2',
          tenantId: 't2',
          tenantName: 'Pilot Academy',
          displayName: 'Lin He',
          account: 'A1024',
          role: 'STUDENT',
        },
      },
    }),
  );
  await login.click();
  await expect(page.locator('#main')).toHaveAttribute('data-page', 'home');
  await expect(page.locator('.brand-text strong')).toHaveText('Pilot Academy');
  for (const identity of ['Lin He', 'A1024', copy.roles.STUDENT])
    await expect(page.locator('#identity')).toContainText(identity);
  expect(requests).toEqual([
    {
      method: 'POST',
      data: { account: accounts.SCHOOL_ADMIN, password: 'CampusDemo2026' },
    },
    {
      method: 'POST',
      data: { account: 'A1024', password: ' another password ' },
    },
  ]);
});

test('public image reel scrolls and opens a navigable screening', async ({ page }) => {
  const works = ['A', 'B', 'C', 'D'].map((id) => ({
    id,
    title: id,
    authorName: 'Lin',
    year: 2026,
    mediaType: 'image',
    mediaUrl: '/api/v1/public/showcase/' + id + '/media',
  }));
  await page.route('**/public/showcase', (route) => route.fulfill({ json: works }));
  await page.route('**/public/showcase/*/media', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"/>',
    }),
  );
  await page.goto('/');
  const reel = page.locator('.reel');
  await reel.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => reel.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await reel.locator('button').first().click();
  const dialog = page.locator('dialog.screening');
  await expect(dialog.locator('img')).toHaveAttribute('alt', 'A');
  await dialog.getByRole('button', { name: copy.screening.next, exact: true }).click();
  await expect(dialog.locator('img')).toHaveAttribute('alt', 'B');
  await page.keyboard.press('ArrowLeft');
  await expect(dialog.locator('img')).toHaveAttribute('alt', 'A');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await reel.locator('button').first().click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    page.viewportSize()!.width,
  );
});

test('login reserves the reel slot and exposes both keyboard theme choices', async ({ page }) => {
  let works: object[] = [];
  await page.route('**/api/v1/public/showcase', (route) => route.fulfill({ json: works }));
  const panel = page.locator('#role-login');
  for (const width of [959, 960, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    works = [];
    await page.goto('/');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS('scrollbar-width', 'none');
    const before = (await panel.boundingBox())!;
    expect(before.x + before.width / 2).toBeCloseTo(width * (width < 960 ? 0.5 : 0.78), 0);
    if (width >= 960) expect(before.y + before.height / 2).toBeCloseTo(450, 0);
    works = [
      {
        id: 'test',
        title: 'Test',
        authorName: 'A',
        year: 2026,
        mediaType: 'image',
        mediaUrl: '/api/v1/public/showcase/test/media',
      },
    ];
    await page.reload();
    await expect(page.locator('.cinema')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (width >= 960) expect(await panel.boundingBox()).toEqual(before);
  }
  for (const mode of ['dark', 'light'] as const) {
    const choice = page.getByRole('button', { name: copy.theme[mode].switchLabel });
    await expect(choice).toHaveAttribute('aria-pressed', 'false');
    await choice.press('Enter');
    await expect(choice).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.login-theme [aria-pressed=true]')).toHaveCount(1);
  }
});
