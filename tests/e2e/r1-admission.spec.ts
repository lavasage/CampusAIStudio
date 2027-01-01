import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import copy from '../../packages/shared/src/copy/zh-CN.json';
const c = copy.campus;
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
function receive(contact: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(process.env.CAS_E2E_INBOX!);
    let result = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('Test inbox timeout')));
    socket
      .on('error', reject)
      .on('connect', () => socket.write(contact))
      .on('data', (d) => {
        result += d.toString();
      })
      .on('end', () => {
        if (/^\d{6}$/.test(result)) resolve(result);
        else reject(Error('Mock delivery missing'));
      });
  });
}
import { act } from './actions.js';
const save = (p: Page) =>
  p.locator('dialog').getByRole('button', { name: c.save, exact: true }).click();
test('single-school registration and pending invitation survive a roster check and group assignment (mock delivery)', async ({
  browser,
  page,
  baseURL,
}, info) => {
  test.setTimeout(100000);
  if (!process.env.CAS_E2E_INBOX) throw Error('Only local isolated fixtures may run this test');
  const mobile = info.project.name.includes('mobile'),
    suffix = randomUUID().slice(0, 8);
  const contact = mobile
    ? '1390000' + String(parseInt(suffix, 16) % 10000).padStart(4, '0')
    : 'r1-' + suffix + '@campus.test';
  const teacher = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } }),
    student = page;
  teacher.setDefaultTimeout(15000);
  student.setDefaultTimeout(15000);
  const errors: string[] = [];
  for (const p of [teacher, student]) p.on('pageerror', (e) => errors.push(e.name));
  const course = 'Intro ' + suffix,
    num = 'U' + suffix,
    name = 'Rin';
  try {
    await teacher.goto('/');
    await teacher.getByRole('button', { name: copy.roles.TEACHER, exact: true }).click();
    await teacher
      .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles.TEACHER) })
      .click();
    await teacher.getByRole('button', { name: copy.login.submit, exact: true }).click();
    await act(teacher, 'create');
    await teacher.locator('#spaceName').fill(course);
    const created = teacher.waitForResponse(
      (r) => r.url().endsWith('/spaces') && r.request().method() === 'POST',
    );
    await save(teacher);
    const { id } = await (await created).json();
    await expect(teacher.locator('#main')).toHaveAttribute('data-page', 'detail');
    await teacher.locator('.ia-tabs [data-v^="members|"]').click({ timeout: 8000 });
    await teacher.locator('#invite-open').click({ timeout: 8000 });
    await expect(teacher.locator('dialog.invite-drawer')).toBeVisible();
    const panel = teacher.locator('#space-admission-host');
    await panel.locator('form select').first().selectOption('ROSTER');
    const issued = teacher.waitForResponse(
      (r) => r.url().endsWith('/invitations') && r.request().method() === 'POST',
    );
    await panel.locator('button[type=submit]').first().click();
    const { code } = await (await issued).json();
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    await expect(panel.locator('.invite-code-box').first()).toHaveText(code);
    await expect(panel.locator('.invite-qr-box svg').first()).toBeVisible();
    await panel.getByRole('button', { name: '放大投影展示' }).click();
    await expect(panel.locator('.qr-projection svg')).toBeVisible();
    await teacher.keyboard.press('Escape');
    await expect(panel.locator('.qr-projection[open]')).toHaveCount(0);
    await expect(panel.locator('.invite-drawer')).toBeVisible();
    await panel.getByRole('button', { name: '关闭邀请' }).click();
    await expect(teacher.locator('#spacePick')).toHaveValue(id);
    await act(teacher, 'import');
    await teacher.locator('#csv').fill('studentNumber,name\n' + num + ',' + name);
    await save(teacher);
    const row = teacher.locator('.member-row').filter({ hasText: num });
    await expect(row).toBeVisible();
    await student.goto('/#invite=' + code);
    await student.getByRole('button', { name: copy.login.registerLink }).click();
    await expect(student.locator('[name=tenantCode], [name=tenantId]')).toHaveCount(0);
    await student.locator('[name=contact]').fill(contact);
    const sent = student.waitForResponse((r) => r.url().endsWith('/auth/challenges'));
    await student.locator('.otp-button').click();
    expect((await sent).ok()).toBeTruthy();
    await student.locator('[name=code]').fill(await receive(contact));
    const password = randomUUID();
    for (const key of ['password', 'confirmPassword'])
      await student.locator('[name="' + key + '"]').fill(password);
    await student.getByRole('button', { name: copy.login.registerSubmit, exact: true }).click();
    await student.locator('#studentNumber').fill(num);
    await student.locator('#studentName').fill(name);
    await student.locator('.gate-form button[type=submit]').click();
    await expect(student.locator('.gate-summary')).toContainText(num);
    await expect(student.locator('body')).not.toContainText('~pending:');
    await student.reload();
    await expect(student.locator('.gate-summary')).toContainText(num);
    await act(teacher, 'nav', 'claims');
    const claim = teacher.locator('.panel-item').filter({ hasText: num });
    await claim.locator('input').fill('Classroom checked');
    await claim.getByRole('button', { name: c.claims.approve, exact: true }).click();
    await expect(claim).toHaveCount(0);
    await student.getByRole('button', { name: c.studentGate.refreshStatus }).click();
    const preview = student.locator('.invite-preview-box');
    await expect(preview).toContainText(course, { timeout: 12000 });
    const joined = student.waitForResponse((r) => r.url().endsWith('/invitations/respond'));
    await preview.getByRole('button', { name: c.invites.accept }).click();
    expect(await (await joined).json()).toEqual({ status: 'ACCEPTED' });
    await expect
      .poll(async () =>
        (await (await student.request.get('/api/v1/spaces')).json()).map(
          (x: { id: string }) => x.id,
        ),
      )
      .toContain(id);
    await act(teacher, 'nav', 'members');
    await teacher.locator('#spacePick').selectOption(id);
    await row.locator('[data-a=assignGroup]').click();
    await teacher.locator('#groupName').fill('Orbit');
    await save(teacher);
    await expect(row).toContainText('Orbit');
    await student.reload();
    await expect(student.locator('#main')).toHaveAttribute('data-page', 'invites');
    await act(student, 'nav', 'home');
    await expect(student.locator('#main')).toHaveAttribute('data-page', 'home');
    await expect(student.locator('#main')).toContainText(course);
    const focusCard = student.locator('.workspace-projects .card');
    await expect(focusCard).toContainText(course);
    await expect(focusCard.locator('[data-a=space][data-v="' + id + '"]')).toBeVisible();
    await expect(focusCard).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.76)');
    await student.screenshot({ path: info.outputPath('focus-course.png') });
    await act(student, 'space', id);
    await expect(student.locator('#space-teams-host')).toContainText('Orbit');
    await expect(student.locator('body')).not.toContainText('~pending:');
    if (mobile)
      expect(await student.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await student.screenshot({ path: info.outputPath('verified-course.png') });
    await student.goto('/#invite=' + code);
    await expect(student.locator('.invite-preview-box')).toContainText(course);
    await expect(student.locator('.invite-preview-box')).toContainText(
      c.admission.statuses.ACCEPTED,
    );
    expect(new URL(student.url()).hash).toBe('');
    await row.locator('[data-a=removeMember]').click();
    await teacher.locator('#removeReason').fill('Roster update');
    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    await teacher.route(
      '**/api/v1/spaces',
      async (r) => {
        reading.resolve();
        await gate.promise;
        await r.continue();
      },
      { times: 1 },
    );
    await save(teacher);
    await reading.promise;
    try {
      await expect(teacher.locator('#toast')).not.toHaveText(c.memberRemoved);
      await expect(teacher.locator('dialog[open]')).toBeVisible();
    } finally {
      gate.resolve();
    }
    await expect(teacher.locator('#toast')).toHaveText(c.memberRemoved);
    await expect(row).toContainText(c.exited);
    await act(teacher, 'import');
    await expect(teacher.locator('#csv')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await teacher.close();
  }
});
