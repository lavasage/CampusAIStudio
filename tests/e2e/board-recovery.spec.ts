import { randomUUID } from 'node:crypto';
import { expect, test as base, type Page } from '@playwright/test';
import { persistedBoards } from '../../apps/api/tests/board-storage.js';
import copy from '../../packages/shared/src/copy/zh-CN.json';

const act = (p: Page, a: string, v?: string) =>
  p
    .locator('[data-a="' + a + '"]' + (v ? '[data-v="' + v + '"]' : ''))
    .first()
    .click({ timeout: 5000 });
const button = (p: Page, a: string) => p.locator('[data-a="' + a + '"]');
const prompt = (p: Page) => p.locator('#prompt');
const loginButton = (p: Page) => p.getByRole('button', { name: copy.login.submit, exact: true });
async function login(p: Page, role: 'TEACHER' | 'STUDENT', account?: string) {
  await p.goto('/');
  await p.getByRole('button', { name: copy.roles[role], exact: true }).click();
  await p
    .getByRole('button', { name: copy.login.demo.fill.replace('{role}', copy.roles[role]) })
    .click();
  if (account)
    await p.getByLabel(copy.login.identifiers.student.label, { exact: true }).fill(account);
  await loginButton(p).click();
  await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
}
const prefill = {
  draft: 'original',
  shots: ['original shot', '', ''],
  styleRef: '',
  lockStyle: false,
  camera: '',
  ratio: '16:9',
  narration: '',
  soundtrack: '',
};
type Fixture = {
  space: string;
  task: string;
  other: string;
  path: string;
  title: string;
  course: string;
};
async function course(teacher: Page) {
  const suffix = randomUUID().slice(0, 8);
  await act(teacher, 'create');
  const semesterId = await teacher.locator('#semester').inputValue();
  async function post(path: string, data: unknown) {
    const res = await teacher.request.post('/api/v1/spaces' + path, {
      data,
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(res.status(), await res.text()).toBe(200);
    return res.json();
  }
  const create = async (name: string) => {
    const { id } = await post('', { semesterId, type: 'COURSE', name });
    await post('/' + id + '/roster/import', {
      csv: 'studentNumber,name\nS2401,Student\nS2403,Peer',
    });
    return id;
  };
  const space = await create('Draft ' + suffix);
  const assignment = (title: string) =>
    post('/' + space + '/assignments', {
      title,
      allowedModelIds: ['seedream-5.5'],
      isClassroomMode: true,
      billingUnit: 'PER_STEP',
    });
  const { id: other } = await assignment('B ' + suffix);
  const course = await create('Second ' + suffix);
  return async () => {
    const title = 'A ' + randomUUID().slice(0, 8);
    const { id: task } = await assignment(title);
    return {
      space,
      title,
      task,
      other,
      course,
      path: '/api/v1/spaces/' + space + '/assignments/' + task + '/board',
    };
  };
}
async function enter(p: Page, f: Fixture) {
  await act(p, 'nav', 'spaces');
  await act(p, 'space', f.space);
  await p
    .locator('.asgn-card')
    .filter({ hasText: f.title })
    .locator('[data-a=launch]')
    .click({ timeout: 5000 });
  await expect(prompt(p)).toBeVisible();
}
async function open(p: Page, f: Fixture, expected = 'original') {
  await enter(p, f);
  await expect(prompt(p)).toHaveValue(expected);
}
async function read(p: Page, path: string) {
  const res = await p.request.get(path);
  expect(res.status()).toBe(200);
  return res.json();
}
async function verify(p: Page, f: Fixture, text: string, version: number) {
  const doc = await read(p, f.path);
  console.log('reopen', text, '=>', doc?.content?.draft, 'v', doc?.version);
  expect(doc).toMatchObject({ content: { draft: text }, version });
  expect(await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots')).toEqual([]);
  await p.reload();
  await open(p, f, text);
}
const test = base.extend<{ f: Fixture; ownCourse: boolean }, { nextTask: () => Promise<Fixture> }>({
  ownCourse: [false, { option: true }],
  nextTask: [
    async ({ browser }, use, info) => {
      if (!process.env.CAIS_E2E_PROJECT || process.env.PLAYWRIGHT_BASE_URL)
        throw Error('Isolated test environment required');
      const t = await browser.newPage({ baseURL: info.project.use.baseURL });
      try {
        await login(t, 'TEACHER');
        await use(await course(t));
      } finally {
        await t.close();
      }
    },
    { scope: 'worker' },
  ],
  f: async ({ nextTask, page, ownCourse, browser, baseURL }, use) => {
    let next = nextTask;
    const teacher = ownCourse ? await browser.newPage({ baseURL }) : null;
    if (teacher) {
      await login(teacher, 'TEACHER');
      next = await course(teacher);
    }
    const f = await next();
    await teacher?.close();
    await login(page, 'STUDENT');
    const res = await page.request.post(f.path, {
      data: { version: 0, content: prefill },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(res.status(), await res.text()).toBe(200);
    expect(await res.json()).toMatchObject({ version: 1, content: prefill });
    await use(f);
  },
});
test.setTimeout(90000);
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
function observe(p: Page, f: Fixture) {
  const a: string[] = [];
  p.on('response', (r) => {
    if (r.url().endsWith(f.path)) a.push(r.request().method() + ' ' + r.status());
  });
  return a;
}
async function idle(p: Page) {
  await expect(p.locator('.campus-workspace[aria-busy=true]')).toHaveCount(0);
}
async function draftError(p: Page, explanation: string, retry: string) {
  const alert = p.locator('#draft-notice');
  await expect(alert).toHaveAttribute('data-tone', 'error');
  await expect(alert).toHaveRole('alert');
  await expect(alert).toBeInViewport();
  await expect(alert).toContainText(explanation);
  await expect(alert.getByRole('button', { name: retry, exact: true })).toBeEnabled();
  await expect(p.locator('#toast')).toBeEmpty();
}
test('503 first read can retry and save twice without reloading', async ({ page: p, f }) => {
  const events = observe(p, f);
  await p.route('**' + f.path, (r) => r.fulfill({ status: 503 }), { times: 1 });
  await enter(p, f);
  await draftError(p, copy.campus.boards.readFailed, copy.campus.boards.retryRead);
  await act(p, 'refresh');
  await idle(p);
  await expect.soft(prompt(p)).toHaveValue('original', { timeout: 1600 });
  for (const text of ['one', 'two']) {
    await prompt(p).fill(text);
    await act(p, 'savePrivate');
    await idle(p);
    await expect.soft(p.locator('#toast')).toHaveText(copy.campus.boards.saved, { timeout: 1200 });
  }
  console.log('503 read', events);
  expect(events).toEqual(['GET 503', 'GET 200', 'POST 200', 'POST 200']);
  await verify(p, f, 'two', 3);
});
test('delayed first read preserves a shot and requires a local decision without a server rejection', async ({
  page: p,
  f,
}) => {
  const events = observe(p, f);
  const gate = Promise.withResolvers<void>();
  await p.route(
    '**' + f.path,
    async (r) => {
      const response = await r.fetch();
      await gate.promise;
      await r.fulfill({ response });
    },
    { times: 1 },
  );
  await enter(p, f);
  await act(p, 'studioMod', 'script');
  const shot = p.locator('[data-shot="0"]');
  await shot.fill('pending shot');
  gate.resolve();
  await p.waitForTimeout(800);
  console.log('delayed', events, await p.locator('#toast').textContent());
  await expect(shot).toHaveValue('pending shot');
  expect(events).toEqual(['GET 200']);
  await expect(button(p, 'keepLocal')).toBeVisible();
  await act(p, 'keepLocal');
  await expect.poll(async () => (await read(p, f.path)).version).toBe(2);
  expect((await read(p, f.path)).content.shots[0]).toBe('pending shot');
  await p.reload();
  await enter(p, f);
  await act(p, 'studioMod', 'script');
  await expect(shot).toHaveValue('pending shot');
  expect(await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots')).toEqual([]);
});
test('two tabs reject stale edits and offer the latest server copy', async ({ page: p, f }) => {
  await open(p, f);
  const tab = await p.context().newPage();
  await tab.goto('/');
  await open(tab, f);
  const events = observe(tab, f);
  await prompt(p).fill('winner');
  await act(p, 'savePrivate');
  await expect(p.locator('#toast')).toHaveText(copy.campus.boards.saved);
  await prompt(tab).fill('stale');
  await act(tab, 'savePrivate');
  await expect.poll(() => events).toContain('POST 409');
  await idle(tab);
  console.log('second tab', events);
  await expect(prompt(tab)).toHaveValue('stale');
  await expect(button(tab, 'keepRemote')).toBeVisible();
  await act(tab, 'keepRemote');
  await expect(prompt(tab)).toHaveValue('winner');
  await verify(tab, f, 'winner', 2);
});
test('first write failure allows single explicit retry', async ({ page: p, f }) => {
  await open(p, f);
  const events = observe(p, f);
  await p.route('**' + f.path, (r) => r.fulfill({ status: 503 }), { times: 1 });
  await prompt(p).fill('retry');
  await act(p, 'savePrivate');
  await draftError(p, copy.campus.boards.saveError, copy.campus.boards.retrySave);
  await expect(prompt(p)).toHaveValue('retry');
  await act(p, 'savePrivate');
  await expect(p.locator('#toast')).toHaveText(copy.campus.boards.saved);
  console.log('write retry', events);
  expect(events.filter((x) => x.startsWith('POST'))).toEqual(['POST 503', 'POST 200']);
  await verify(p, f, 'retry', 2);
});
test('older response cannot acknowledge a newer edit', async ({ page: p, f }) => {
  await open(p, f);
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let sent = 0;
  await p.route('**' + f.path, async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    const gate = gates[sent++];
    await gate?.promise;
    await r.continue();
  });
  await prompt(p).fill('slow');
  await act(p, 'savePrivate');
  await expect.poll(() => sent).toBe(1);
  await prompt(p).fill('latest');
  gates[0].resolve();
  await expect.poll(() => sent).toBe(2);
  console.log('newer edit, old receipt', await p.locator('#toast').textContent());
  expect.soft(await p.locator('#toast').textContent()).not.toContain(copy.campus.boards.saved);
  gates[1].resolve();
  await expect.poll(async () => (await read(p, f.path)).version).toBe(3);
  await verify(p, f, 'latest', 3);
});
for (const kind of ['assignment', 'course', 'logout', 'reload']) {
  test('preserve draft on ' + kind + ' at 0/300/700 ms', async ({ page: p, f }) => {
    await open(p, f);
    const events = observe(p, f);
    let version = 1;
    for (const delay of [0, 300, 700]) {
      const text = kind + '-' + delay;
      events.length = 0;
      await prompt(p).fill(text);
      const start = Date.now();
      if (delay) await p.waitForTimeout(delay);
      if (kind === 'assignment') {
        await p.locator('#assignPick').selectOption(f.other);
        await expect(prompt(p)).not.toHaveValue(text);
        await p.locator('#assignPick').selectOption(f.task);
      } else if (kind === 'course') {
        await act(p, 'nav', 'spaces');
        await act(p, 'space', f.course);
        await expect(p.locator('#main')).toHaveAttribute('data-page', 'detail');
        await enter(p, f);
      } else if (kind === 'logout') {
        await act(p, 'logout');
        await expect(loginButton(p)).toBeVisible();
        await login(p, 'STUDENT');
        await enter(p, f);
      } else {
        await p.reload();
        await enter(p, f);
      }
      const elapsed = Date.now() - start;
      await p.waitForTimeout(850);
      const doc = await read(p, f.path);
      console.log(
        'switch',
        text,
        'returned in',
        elapsed,
        'ms,',
        events,
        doc.version,
        doc.content.draft,
        await prompt(p).inputValue(),
      );
      expect.soft(doc).toMatchObject({ version: version + 1, content: { draft: text } });
      expect.soft(await prompt(p).inputValue()).toBe(text);
      version = doc.version;
      expect(await read(p, f.path.replace(f.task, f.other))).toBeNull();
      expect(await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots')).toEqual([]);
    }
    await verify(p, f, kind + '-700', 4);
  });
}
test('logout waits for in-flight autosave before ending the session', async ({ page: p, f }) => {
  await open(p, f);
  const gate = Promise.withResolvers<void>();
  const events = observe(p, f);
  let sent = false;
  await p.route(
    '**' + f.path,
    async (r) => {
      sent = true;
      await gate.promise;
      await r.continue();
    },
    { times: 1 },
  );
  await prompt(p).fill('in flight');
  await expect.poll(() => sent).toBe(true);
  await act(p, 'logout');
  await p.waitForTimeout(240);
  console.log('logout before receipt', await loginButton(p).isVisible(), events);
  expect.soft(await loginButton(p).isVisible()).toBe(false);
  gate.resolve();
  await expect(loginButton(p)).toBeVisible();
  await login(p, 'STUDENT');
  await verify(p, f, 'in flight', 2);
});
test('logout failure retains edits until explicit retry or discard', async ({
  page: p,
  f,
}, info) => {
  await open(p, f);
  for (const action of ['logout', 'discardExit']) {
    const text = 'unsaved ' + action;
    await p.route('**' + f.path, (r) => r.fulfill({ status: 503 }), { times: 1 });
    await prompt(p).fill(text);
    await act(p, 'logout');
    const dialog = p.locator('dialog');
    await expect(dialog).toContainText(copy.campus.boards.unsaved);
    await expect(prompt(p)).toHaveValue(text);
    expect((await read(p, f.path)).content.draft).not.toBe(text);
    await dialog.screenshot({ path: info.outputPath(action + '.png') });
    await dialog.locator('[data-a="' + action + '"]').click();
    await expect(loginButton(p)).toBeVisible();
    expect(
      await p.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith('studio:private:')),
      ),
    ).toEqual([]);
    await login(p, 'STUDENT');
    await verify(p, f, 'unsaved logout', 2);
  }
});
test('another student in the same course cannot read or receive an old tab draft', async ({
  page: p,
  f,
  browser,
  baseURL,
}) => {
  await open(p, f);
  const switched = await browser.newPage({ baseURL });
  await login(switched, 'STUDENT', 'S2403');
  // Swap the real authenticated cookie atomically. A temporary anonymous
  // session would instead force the stale tab out on any background GET.
  await p.context().addCookies(await switched.context().cookies());
  expect((await read(p, '/api/v1/auth/me')).user.account).toBe('S2403');
  const events = observe(p, f);
  await prompt(p).fill('private first owner');
  await act(p, 'savePrivate');
  await expect.poll(() => events).toContain('POST 403');
  await draftError(p, copy.errors.api.FORBIDDEN, copy.campus.boards.retrySave);
  expect(await read(switched, f.path)).toBeNull();
  await switched.close();
  await p.reload();
  await enter(p, f);
  await p.waitForTimeout(800);
  await expect(prompt(p)).toHaveValue('');
  await expect(p.locator('body')).not.toContainText('private first owner');
  expect(await read(p, f.path)).toBeNull();
  await prompt(p).fill('classmate');
  await act(p, 'savePrivate');
  await expect(p.locator('#toast')).toHaveText(copy.campus.boards.saved);
  await verify(p, f, 'classmate', 1);
  await act(p, 'logout');
  await expect(loginButton(p)).toBeVisible();
  await login(p, 'STUDENT');
  await open(p, f, 'private first owner');
  await expect.poll(async () => (await read(p, f.path)).version).toBe(2);
  await verify(p, f, 'private first owner', 2);
});
for (const status of [403, 503]) {
  test(
    'stale tab keeps the draft alert distinct from a later run poll ' + status,
    async ({ page: p, f, browser, baseURL }) => {
      const incident = process.env.CAIS_E2E_INCIDENT;
      expect(incident).toBeTruthy();
      const path = '/api/v1/workflows/runs/' + incident;
      const release = Promise.withResolvers<void>();
      // The isolated incident is still pending. Deliver its next poll after the
      // rejected draft, even if the test machine would normally reverse the order.
      await p.route('**' + path, async (route) => {
        await release.promise;
        if (status === 403) {
          const denied = await p.request.get(path);
          expect(denied.status()).toBe(403);
          await route.fulfill({ response: denied });
        } else {
          await route.fulfill({ status, json: { code: 'REQUEST_FAILED' } });
        }
      });
      const other = await browser.newPage({ baseURL });
      try {
        await login(other, 'STUDENT', 'S2403');
        await p.reload();
        await open(p, f);
        await p.context().addCookies(await other.context().cookies());
        const reject = p.waitForResponse((r) => r.url().endsWith(f.path) && r.status() === 403);
        await prompt(p).fill('old owner local only');
        await act(p, 'savePrivate');
        await reject;
        await draftError(p, copy.errors.api.FORBIDDEN, copy.campus.boards.retrySave);
        const polled = p.waitForResponse((r) => r.url().endsWith(path));
        release.resolve();
        const response = await polled;
        expect(response.status()).toBe(status);
        await response.finished();
        expect(await read(other, f.path)).toBeNull();
        await expect(prompt(p)).toHaveValue('old owner local only');
        await expect(p.locator('#draft-notice')).toContainText(copy.errors.api.FORBIDDEN);
        await expect(button(p, 'retryDraft')).toBeEnabled();
        if (status === 403) {
          await expect(p.locator('#toast')).toBeEmpty();
          await expect(
            p.getByRole('alert').filter({ hasText: copy.errors.api.FORBIDDEN }),
          ).toHaveCount(1);
        } else {
          await expect(p.locator('#toast')).toHaveText(copy.errors.api.REQUEST_FAILED);
        }
      } finally {
        release.resolve();
        await other.close();
      }
    },
  );
}
test('failed GET and new input recover via explicit retry without publishing', async ({
  page: p,
  f,
}, info) => {
  const events = observe(p, f);
  await p.route('**' + f.path, (r) => r.fulfill({ status: 503 }), { times: 1 });
  await enter(p, f);
  await expect(button(p, 'retryDraft')).toBeVisible();
  await prompt(p).fill('new local draft');
  await act(p, 'retryDraft');
  await expect(button(p, 'keepLocal')).toBeVisible();
  await p.locator('#draft-notice summary').click();
  await expect(p.locator('#draft-notice')).toContainText('original shot');
  await p.locator('#draft-notice').screenshot({ path: info.outputPath('choose.png') });
  expect(events).toEqual(['GET 503', 'GET 200']);
  await act(p, 'keepLocal');
  await expect(p.locator('#toast')).toHaveText(copy.campus.boards.saved);
  await verify(p, f, 'new local draft', 2);
});
test('private cache unavailable warns and still waits on logout', async ({ page: p, f }) => {
  await p.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('Disabled', 'SecurityError');
      },
    });
  });
  await p.reload();
  await open(p, f);
  await prompt(p).fill('without cache');
  await expect(p.locator('#draft-notice')).toContainText(copy.campus.boards.volatile);
  await act(p, 'logout');
  await expect(loginButton(p)).toBeVisible();
  await login(p, 'STUDENT');
  await verify(p, f, 'without cache', 2);
});
test.describe('published snapshots', () => {
  test.use({ ownCourse: true });
  test('restored drafts do not replace newer server edits or publish a teaching snapshot', async ({
    page: p,
    f,
  }) => {
    await open(p, f);
    const share = await p.request.post(f.path, {
      data: { version: 1, content: prefill, share: true },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(share.status()).toBe(200);
    const snapshots = '/api/v1/spaces/' + f.space + '/teaching-snapshots';
    const old = await read(p, snapshots);
    expect(old).toHaveLength(1);
    await prompt(p).fill('edited locally');
    await p.reload();
    const remote = await p.request.post(f.path, {
      data: { version: 1, content: { ...prefill, draft: 'changed remotely' } },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(remote.status()).toBe(200);
    await open(p, f, 'edited locally');
    await expect(button(p, 'keepLocal')).toBeVisible();
    await p.waitForTimeout(800);
    expect((await read(p, f.path)).content.draft).toBe('changed remotely');
    await act(p, 'keepLocal');
    await expect(p.locator('#toast')).toHaveText(copy.campus.boards.saved);
    expect(await read(p, f.path)).toMatchObject({
      version: 3,
      content: { draft: 'edited locally' },
    });
    expect(await read(p, snapshots)).toEqual(old);
    expect(await read(p, '/api/v1/spaces/' + f.space + '/submissions')).toEqual([]);
  });
});
test('manual save in flight queues logout and persists subsequent typing', async ({
  page: p,
  f,
}) => {
  await open(p, f);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await p.route(
    '**' + f.path,
    async (r) => {
      const response = await r.fetch();
      started.resolve();
      await gate.promise;
      await r.fulfill({ response });
    },
    { times: 1 },
  );
  await prompt(p).fill('in progress');
  await act(p, 'savePrivate');
  await started.promise;
  await prompt(p).fill('typed before exit');
  await act(p, 'logout');
  await expect(loginButton(p)).not.toBeVisible();
  gate.resolve();
  await expect(loginButton(p)).toBeVisible();
  await login(p, 'STUDENT');
  await verify(p, f, 'typed before exit', 3);
});

test('Chromium renderer crash recovers pending changes in the same tab', async ({ page: p, f }) => {
  await open(p, f);
  const session = await p.context().newCDPSession(p);
  // Keep the old renderer offline for this document, even if Windows
  // schedules the renderer crash after the debounce interval.
  await session.send('Network.enable');
  await session.send('Network.setBlockedURLs', { urls: ['*' + f.path] });
  await prompt(p).fill('renderer recovery');
  const started = Date.now();
  const crash = p.waitForEvent('crash', { timeout: 7500 });
  function trigger(attempt: number) {
    console.log('Page.crash sent', attempt, Date.now() - started, 'ms');
    void session.send('Page.crash').then(
      (response) => console.log('Page.crash response', attempt, response),
      (error) => console.log('Page.crash exception', attempt, error),
    );
  }
  trigger(1);
  const retries = [2, 3].map((n) => setTimeout(() => trigger(n), (n - 1) * 2500));
  try {
    await crash;
    console.log('Page.crash event', Date.now() - started, 'ms');
  } finally {
    retries.forEach(clearTimeout);
  }
  const prior = await read(p, f.path);
  expect(prior).toMatchObject({ version: 1, content: { draft: 'original' } });
  // Playwright permanently marks this Page as crashed. Re-enter through the
  // replacement renderer in the same Chromium tab, then verify from a fresh tab.
  await session.send('Page.reload');
  await session.send('Network.setBlockedURLs', { urls: [] });
  await session.send('Network.disable');
  async function clickInRestoredTab(selector: string) {
    await expect
      .poll(async () => {
        const { result } = await session.send('Runtime.evaluate', {
          expression:
            '(()=>{const el=document.querySelector(' +
            JSON.stringify(selector) +
            ');if(!el)return false;el.click();return true})()',
        });
        return result.value;
      })
      .toBe(true);
  }
  await clickInRestoredTab('[data-a=nav][data-v=spaces]');
  await clickInRestoredTab('[data-a=space][data-v="' + f.space + '"]');
  await clickInRestoredTab(
    '[data-a=launch][data-v="' +
      f.task +
      '"], [data-a=launch][data-v="' +
      f.space +
      '|' +
      f.task +
      '"]',
  );
  await expect
    .poll(
      async () =>
        (
          await session.send('Runtime.evaluate', {
            expression: "document.querySelector('#prompt')?.value",
          })
        ).result.value,
    )
    .toBe('renderer recovery');
  await expect.poll(async () => (await read(p, f.path)).version).toBe(2);
  const fresh = await p.context().newPage();
  await fresh.goto('/');
  await verify(fresh, f, 'renderer recovery', 2);
});

test.describe('R1 independent draft regressions', () => {
  test.use({ ownCourse: true });
  for (const condition of ['delayed', '503']) {
    test(
      'protects saved work when sharing during the first read: ' + condition,
      async ({ page: p, f }) => {
        const release = Promise.withResolvers<void>();
        const dialog = p.locator('dialog');
        const confirm = dialog.locator('#workspace-form button[type=submit]');
        await p.route(
          '**' + f.path,
          async (route) => {
            if (condition === '503') return route.fulfill({ status: 503 });
            const response = await route.fetch();
            await release.promise;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        try {
          await enter(p, f);
          if (condition === '503') await expect(button(p, 'retryDraft')).toBeVisible();
          const share = button(p, 'shareBoard');
          if ((await share.isVisible()) && (await share.isEnabled())) await act(p, 'shareBoard');
        } finally {
          release.resolve();
        }
        if (condition === '503') {
          if ((await confirm.isVisible()) && (await confirm.isEnabled())) await confirm.click();
          else if ((await button(p, 'retryDraft').isVisible()) && !(await dialog.isVisible()))
            await act(p, 'retryDraft');
          await idle(p);
        }
        await expect(prompt(p)).toHaveValue(prefill.draft);
        // A stale confirmation must be invalidated or bound to the recovered document.
        if ((await confirm.isVisible()) && (await confirm.isEnabled())) {
          await confirm.click();
          await idle(p);
        }
        const saved = await read(p, f.path);
        const snapshots = await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots');
        expect.soft(saved.content).toMatchObject(prefill);
        for (const snapshot of snapshots) expect.soft(snapshot.content).toMatchObject(prefill);
        if ((await p.locator('#toast').textContent()) === copy.campus.boards.sent)
          expect(snapshots).toHaveLength(1);
        await p.reload();
        await open(p, f);
      },
    );
  }
  test('saving A cannot silently route work for B to A', async ({ page: p, f }) => {
    await open(p, f);
    const release = Promise.withResolvers<void>(),
      sent = Promise.withResolvers<void>();
    await p.route(
      '**' + f.path,
      async (route) => {
        const response = await route.fetch();
        sent.resolve();
        await release.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const task = p.locator('#assignPick');
    try {
      await prompt(p).fill('finish A');
      await act(p, 'savePrivate');
      await sent.promise;
      if (await task.isEnabled()) await task.selectOption(f.other);
    } finally {
      release.resolve();
    }
    await idle(p);
    if ((await task.inputValue()) !== f.other) await task.selectOption(f.other);
    await expect(task).toHaveValue(f.other);
    await expect.soft(prompt(p)).toHaveValue('');
    await prompt(p).fill('B only');
    await act(p, 'savePrivate');
    await idle(p);
    expect.soft((await read(p, f.path)).content.draft).toBe('finish A');
    expect.soft((await read(p, f.path.replace(f.task, f.other)))?.content.draft).toBe('B only');
  });
  test('after reload and failed home logout, discard leaves the server revision unchanged', async ({
    page: p,
    f,
  }) => {
    await open(p, f);
    await p.route('**' + f.path, (r) => r.abort());
    await prompt(p).fill('unsaved pending');
    await p.reload();
    await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
    await p.unroute('**' + f.path);
    let attempts = 0;
    await p.route('**' + f.path, async (r) => {
      if (r.request().method() === 'POST' && ++attempts === 1) return r.fulfill({ status: 503 });
      return r.continue();
    });
    await act(p, 'logout');
    await expect(p.locator('dialog')).toContainText(copy.campus.boards.unsaved);
    // Let a stray write triggered by the editor render arrive before choosing discard.
    await p.waitForTimeout(1000);
    expect.soft(attempts).toBe(1);
    await act(p, 'discardExit');
    await expect(loginButton(p)).toBeVisible();
    await login(p, 'STUDENT');
    expect.soft(attempts).toBe(1);
    expect(await read(p, f.path)).toMatchObject({ version: 1, content: prefill });
  });
  test('choosing a remote document with no outputMode clears the abandoned mode', async ({
    page: p,
    f,
  }) => {
    const release = Promise.withResolvers<void>();
    await p.route(
      '**' + f.path,
      async (r) => {
        const response = await r.fetch();
        await release.promise;
        await r.fulfill({ response });
      },
      { times: 1 },
    );
    const mode = p.locator('#outputMode');
    let initial = '';
    let changed = '';
    try {
      await enter(p, f);
      initial = await mode.inputValue();
      changed = initial === 'vid' ? 'img' : 'vid';
      await mode.selectOption(changed);
    } finally {
      release.resolve();
    }
    await expect(button(p, 'keepRemote')).toBeVisible();
    await act(p, 'keepRemote');
    await expect(prompt(p)).toHaveValue(prefill.draft);
    expect.soft(await mode.inputValue()).toBe(initial);
    await prompt(p).fill('text only');
    await act(p, 'savePrivate');
    await idle(p);
    const doc = await read(p, f.path);
    expect(doc.content.outputMode ?? initial).toBe(initial);
  });
});

test.describe('R1 persistence invariants', () => {
  test.use({ ownCourse: true });
  const snapshots = (f: Fixture) => '/api/v1/spaces/' + f.space + '/teaching-snapshots';
  async function fromTeacher(p: Page, f: Fixture) {
    const teacher = await p
      .context()
      .browser()!
      .newPage({ baseURL: new URL(p.url()).origin });
    try {
      await login(teacher, 'TEACHER');
      return await read(teacher, snapshots(f));
    } finally {
      await teacher.close();
    }
  }
  async function anotherTab(p: Page, f: Fixture, version: number, content: object) {
    const r = await p.request.post(f.path, {
      data: { version, content },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(r.status()).toBe(200);
    expect((await r.json()).version).toBe(version + 1);
  }
  for (const first of ['late', 'unavailable']) {
    test(
      'no stale share, then one deliberate teacher snapshot: ' + first,
      async ({ page: p, f }) => {
        const release = Promise.withResolvers<void>();
        const waiting = Promise.withResolvers<void>();
        await p.route(
          '**' + f.path,
          async (r) => {
            waiting.resolve();
            if (first === 'unavailable') return r.fulfill({ status: 503 });
            const response = await r.fetch();
            await release.promise;
            await r.fulfill({ response });
          },
          { times: 1 },
        );
        const share = button(p, 'shareBoard'),
          confirm = p.locator('dialog #workspace-form button[type=submit]');
        try {
          await enter(p, f);
          await waiting.promise;
          if (first === 'unavailable') await expect(button(p, 'retryDraft')).toBeVisible();
          if (await share.isEnabled()) await act(p, 'shareBoard');
          expect.soft(await confirm.isVisible()).toBe(false);
        } finally {
          release.resolve();
        }
        if (first === 'unavailable') {
          if (await confirm.isVisible()) await confirm.click();
          else await act(p, 'retryDraft');
          await idle(p);
        }
        await expect(prompt(p)).toHaveValue(prefill.draft);
        if (await confirm.isVisible()) {
          await confirm.click();
          await idle(p);
        }
        const before = await persistedBoards(f.space);
        const visible = await fromTeacher(p, f);
        console.log('SHARE BEFORE CONSENT', first, JSON.stringify({ before, visible }));
        expect(before).toMatchObject([
          { assignmentId: f.task, slot: 'draft', version: 1, content: prefill },
        ]);
        expect(visible).toEqual([]);
        await act(p, 'shareBoard');
        await confirm.click();
        await idle(p);
        await expect(p.locator('#toast')).toContainText(copy.campus.boards.sent);
        const after = await persistedBoards(f.space);
        const teacher = await fromTeacher(p, f);
        const saved = await read(p, f.path);
        console.log('SHARE COMMITTED', first, JSON.stringify({ after, teacher, saved }));
        expect(after).toEqual([before[0], { ...before[0], slot: 'share-1' }]);
        expect(teacher).toMatchObject([
          { assignment: f.title, source: 'TEACHING', content: prefill },
        ]);
        expect(teacher[0].content).toEqual(saved.content);
        expect(saved.content).toEqual(prefill);
        await p.reload();
        await open(p, f);
        await act(p, 'studioMod', 'script');
        await expect(p.locator('[data-shot="0"]')).toHaveValue(prefill.shots[0]!);
      },
    );
  }
  test('server revision changed under an open share dialog needs a new decision', async ({
    page: p,
    f,
  }) => {
    await open(p, f);
    await act(p, 'shareBoard');
    const remote = { ...prefill, draft: 'from another editor' };
    await anotherTab(p, f, 1, remote);
    await p.locator('dialog #workspace-form button[type=submit]').click();
    await idle(p);
    const rows = await persistedBoards(f.space);
    console.log('STALE SHARE', JSON.stringify(rows));
    expect(rows).toMatchObject([{ slot: 'draft', version: 2, content: remote }]);
    expect(await fromTeacher(p, f)).toEqual([]);
    await expect(p.locator('dialog')).not.toBeVisible();
    await act(p, 'keepRemote');
    await expect(prompt(p)).toHaveValue(remote.draft);
    await act(p, 'shareBoard');
    await p.locator('dialog #workspace-form button[type=submit]').click();
    await idle(p);
    expect(await fromTeacher(p, f)).toMatchObject([{ source: 'TEACHING', content: remote }]);
  });
  for (const end of ['manual', 'auto', 'exit']) {
    test(
      'switch during the receipt for A then type immediately in B: ' + end,
      async ({ page: p, f }) => {
        await open(p, f);
        const release = Promise.withResolvers<void>(),
          written = Promise.withResolvers<void>();
        await p.route(
          '**' + f.path,
          async (r) => {
            const response = await r.fetch();
            written.resolve();
            await release.promise;
            await r.fulfill({ response });
          },
          { times: 1 },
        );
        const pick = p.locator('#assignPick');
        let busySwitch = false;
        try {
          await prompt(p).fill('A final');
          await act(p, 'savePrivate');
          await written.promise;
          busySwitch = await pick.isEnabled();
          if (busySwitch) await pick.selectOption(f.other);
        } finally {
          release.resolve();
        }
        await idle(p);
        if (!busySwitch) await pick.selectOption(f.other);
        await expect(pick).toHaveValue(f.other);
        expect.soft(await prompt(p).inputValue()).toBe('');
        const pathB = f.path.replace(f.task, f.other);
        const posted = p.waitForResponse(
          (r) =>
            r.request().method() === 'POST' &&
            (r.url().endsWith(f.path) || r.url().endsWith(pathB)),
        );
        await prompt(p).fill('B ' + end);
        if (end === 'manual') await act(p, 'savePrivate');
        if (end === 'exit') await act(p, 'logout');
        const answer = await posted;
        await idle(p);
        if (end === 'exit') {
          await expect(loginButton(p)).toBeVisible();
          await login(p, 'STUDENT');
        }
        const rows = await persistedBoards(f.space);
        const a = await read(p, f.path),
          b = await read(p, pathB);
        console.log(
          'TASK PAIR',
          end,
          JSON.stringify({
            busySwitch,
            posted: answer.url().endsWith(pathB) ? 'B' : 'A',
            rows,
            a,
            b,
          }),
        );
        expect(answer.url().endsWith(pathB)).toBe(true);
        expect(a).toMatchObject({ version: 2, content: { draft: 'A final' } });
        expect(b).toMatchObject({ version: 1, content: { draft: 'B ' + end } });
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((r) => r.studentId)).size).toBe(1);
        expect(rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              assignmentId: f.task,
              slot: 'draft',
              content: a.content,
              version: 2,
            }),
            expect.objectContaining({
              assignmentId: f.other,
              slot: 'draft',
              content: b.content,
              version: 1,
            }),
          ]),
        );
        expect(await read(p, snapshots(f))).toEqual([]);
        await p.reload();
        await open(p, f, 'A final');
        await pick.selectOption(f.other);
        await expect(prompt(p)).toHaveValue('B ' + end);
      },
    );
  }

  test('after a failed home flush only explicit retry can write', async ({ page: p, f }) => {
    await open(p, f);
    await p.route('**' + f.path, (r) => r.abort());
    await prompt(p).fill('retry after choice');
    await p.reload();
    await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
    await p.unroute('**' + f.path);
    let posts = 0;
    await p.route('**' + f.path, (r) =>
      r.request().method() === 'POST' && ++posts === 1 ? r.fulfill({ status: 503 }) : r.continue(),
    );
    await act(p, 'logout');
    const dialog = p.locator('dialog');
    await expect(dialog).toContainText(copy.campus.boards.unsaved);
    // Keep the choice open beyond the editor debounce. Nothing may post in this interval.
    await p.waitForTimeout(1100);
    const before = await persistedBoards(f.space);
    console.log('AWAITING CHOICE', JSON.stringify({ posts, before }));
    expect(posts).toBe(1);
    expect(before).toMatchObject([{ version: 1, slot: 'draft', content: prefill }]);
    await dialog.locator('[data-a="logout"]').click();
    await expect(loginButton(p)).toBeVisible();
    await login(p, 'STUDENT');
    expect(posts).toBe(2);
    const after = await persistedBoards(f.space);
    console.log('CHOSE RETRY', JSON.stringify({ posts, after }));
    expect(after).toMatchObject([
      { version: 2, slot: 'draft', content: { draft: 'retry after choice' } },
    ]);
    await verify(p, f, 'retry after choice', 2);
  });
  test('legacy conflict restores all optional fields exactly like a clean editor', async ({
    page: p,
    f,
  }) => {
    await open(p, f);
    await prompt(p).fill('control');
    await act(p, 'savePrivate');
    await idle(p);
    const clean = await read(p, f.path);
    expect(clean.version).toBe(2);
    const fields = [
      'outputMode',
      'referenceAssetId',
      'imgModel',
      'vidModel',
      'audModel',
      'imgResolution',
      'vidResolution',
      'vidDuration',
    ];
    for (const k of fields) expect(clean.content).toHaveProperty(k);
    const abandoned = {
      ...prefill,
      draft: 'local settings',
      outputMode: 'vid',
      referenceAssetId: 'old-ref',
      imgModel: 'old-img',
      vidModel: 'old-vid',
      audModel: 'old-aud',
      imgResolution: 'old-r1',
      vidResolution: 'old-r2',
      vidDuration: '15',
    };
    await anotherTab(p, f, 2, abandoned);
    await p.reload();
    await open(p, f, abandoned.draft);
    await anotherTab(p, f, 3, prefill);
    await prompt(p).fill('local edit');
    await act(p, 'savePrivate');
    await expect(button(p, 'keepRemote')).toBeVisible();
    await act(p, 'keepRemote');
    await expect(prompt(p)).toHaveValue(prefill.draft);
    await prompt(p).fill('control');
    await act(p, 'savePrivate');
    await idle(p);
    const restored = await read(p, f.path);
    const rows = await persistedBoards(f.space);
    console.log('REMOTE RESTORE', JSON.stringify({ clean, restored, rows }));
    expect(restored.content).toEqual(clean.content);
    expect(rows).toMatchObject([{ slot: 'draft', version: 5, content: clean.content }]);
  });
  test('share consent expires even when a second editor restores the same text', async ({
    page: p,
    f,
  }) => {
    await open(p, f);
    await prompt(p).fill('review this edit');
    await act(p, 'shareBoard');
    const confirm = p.locator('dialog #workspace-form button[type=submit]');
    await expect(confirm).toBeVisible();
    const bound = await read(p, f.path);
    expect(bound).toMatchObject({ version: 2, content: { draft: 'review this edit' } });
    await anotherTab(p, f, 2, { ...bound.content, draft: 'intermediate change' });
    await anotherTab(p, f, 3, bound.content);
    const pending = p.waitForResponse(
      (r) => r.url().endsWith(f.path) && r.request().method() === 'POST',
    );
    await confirm.click();
    const rejected = await pending;
    await idle(p);
    const before = await persistedBoards(f.space);
    const visible = await fromTeacher(p, f);
    console.log('CONSENT RECHECK', JSON.stringify({ status: rejected.status(), before, visible }));
    expect(rejected.status()).toBe(409);
    expect(before).toMatchObject([{ slot: 'draft', version: 4, content: bound.content }]);
    expect(visible).toEqual([]);
    await expect(p.locator('dialog')).not.toBeVisible();
    await act(p, 'shareBoard');
    await confirm.click();
    await idle(p);
    expect(await fromTeacher(p, f)).toMatchObject([{ source: 'TEACHING', content: bound.content }]);
    expect(await persistedBoards(f.space)).toMatchObject([
      { slot: 'draft', version: 4 },
      { slot: 'share-4', version: 4 },
    ]);
  });
});

test.describe('Overlapping requests', () => {
  test.describe.configure({ timeout: 150000 });
  test.beforeEach(() => {
    if (process.env.PLAYWRIGHT_BASE_URL || !process.env.CAIS_E2E_PROJECT)
      throw Error('Use the isolated browser fixture only');
  });

  test.describe('independent review of private board recovery', () => {
    test.use({ ownCourse: true });
    test('partial home flush followed by return to editor keeps the successful task intact', async ({
      page: p,
      f,
    }) => {
      await open(p, f);
      const pick = p.locator('#assignPick');
      const b = f.path.replace(f.task, f.other);
      await p.route('**' + f.path, (route) =>
        route.request().method() === 'POST' ? route.abort() : route.continue(),
      );
      await p.route('**' + b, (route) =>
        route.request().method() === 'POST' ? route.abort() : route.continue(),
      );
      await prompt(p).fill('A saved from cache');
      await pick.selectOption(f.other);
      await expect(button(p, 'shareBoard')).toBeEnabled();
      await prompt(p).fill('B pending in cache');
      await p.reload();
      await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
      await p.unroute('**' + f.path);
      await p.unroute('**' + b);
      await p.route('**' + b, (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 503 }) : route.continue(),
      );
      await act(p, 'logout');
      const dialog = p.locator('dialog');
      await expect(dialog).toContainText(copy.campus.boards.unsaved);
      await dialog.getByRole('button', { name: copy.campus.boards.stay, exact: true }).click();
      await idle(p);
      await expect(pick).toHaveValue(f.other);
      await expect(prompt(p)).toHaveValue('B pending in cache');
      const before = await read(p, f.path);
      expect(before).toMatchObject({ version: 2, content: { draft: 'A saved from cache' } });
      await pick.selectOption(f.task);
      await idle(p);
      await expect(button(p, 'shareBoard')).toBeEnabled();
      const shown = await prompt(p).inputValue();
      await act(p, 'shareBoard');
      await p.locator('dialog #workspace-form button[type=submit]').click();
      await idle(p);
      const teacherRows = await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots');
      await act(p, 'savePrivate');
      await idle(p);
      const actual = await read(p, f.path);
      console.log('PARTIAL FLUSH', JSON.stringify({ before, shown, teacherRows, actual }));
      expect.soft(shown).toBe(before.content.draft);
      expect.soft(teacherRows[0]?.content.draft).toBe(shown);
      expect.soft(actual.content.draft).toBe(before.content.draft);
      expect(teacherRows[0].content.shots).toEqual(before.content.shots);
      expect(actual.content.shots).toEqual(before.content.shots);
      await pick.selectOption(f.other);
      await expect(prompt(p)).toHaveValue('B pending in cache');
    });
  });
  test.describe('additional share and logout checks', () => {
    test.use({ ownCourse: true });
    test('discard followed by a failed sign-out restores the saved board before another save', async ({
      page: p,
      f,
    }) => {
      await open(p, f);
      await p.route('**' + f.path, (r) =>
        r.request().method() === 'POST' ? r.fulfill({ status: 503 }) : r.continue(),
      );
      await prompt(p).fill('explicitly discarded private text');
      await act(p, 'logout');
      await expect(p.locator('dialog')).toContainText(copy.campus.boards.unsaved);
      await p.unroute('**' + f.path);
      await p.route('**/api/v1/auth/logout', (r) => r.fulfill({ status: 503 }), { times: 1 });
      await act(p, 'discardExit');
      await expect(p.locator('.portal-error')).toContainText(copy.login.session.logoutFailed);
      await idle(p);
      const shown = await prompt(p).inputValue();
      const before = await read(p, f.path);
      await act(p, 'savePrivate');
      await idle(p);
      const after = await read(p, f.path);
      console.log('Failed sign-out after discard', {
        shown,
        before: before.content.draft,
        after: after.content.draft,
      });
      expect(before.content).toMatchObject(prefill);
      expect.soft(shown).toBe(prefill.draft);
      expect(after.content).toMatchObject(prefill);
    });
    test('return after unsuccessful logout still shows the already-saved cache', async ({
      page: p,
      f,
    }) => {
      await open(p, f);
      await p.route('**' + f.path, (route) => route.abort());
      await prompt(p).fill('single pending');
      await p.reload();
      await expect(p.locator('#main')).toHaveAttribute('data-page', 'home');
      await p.unroute('**' + f.path);
      await p.route('**/api/v1/auth/logout', (route) => route.fulfill({ status: 503 }), {
        times: 1,
      });
      await act(p, 'logout');
      await expect(p.locator('.portal-error')).toContainText(copy.login.session.logoutFailed);
      await idle(p);
      const before = await read(p, f.path);
      expect(before).toMatchObject({ version: 2, content: { draft: 'single pending' } });
      await enter(p, f);
      await expect(button(p, 'shareBoard')).toBeEnabled();
      const shown = await prompt(p).inputValue();
      await act(p, 'savePrivate');
      await idle(p);
      const after = await read(p, f.path);
      console.log('SINGLE RESTORE', JSON.stringify({ before, shown, after }));
      expect.soft(shown).toBe(before.content.draft);
      expect.soft(after.content.draft).toBe(before.content.draft);
      await prompt(p).fill('');
      await act(p, 'savePrivate');
      await idle(p);
      expect((await read(p, f.path)).content.draft).toBe('');
    });
    test('share status is visible after typing private edits while share receipt was pending', async ({
      page: p,
      f,
    }) => {
      await open(p, f);
      await act(p, 'shareBoard');
      const done = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      await p.route(
        '**' + f.path,
        async (r) => {
          const response = await r.fetch();
          done.resolve();
          await release.promise;
          await r.fulfill({ response });
        },
        { times: 1 },
      );
      try {
        await p.locator('dialog #workspace-form button[type=submit]').click();
        await done.promise;
        await prompt(p).fill('private after sharing');
      } finally {
        release.resolve();
      }
      await idle(p);
      await expect
        .poll(async () => (await read(p, f.path)).content.draft)
        .toBe('private after sharing');
      const rows = await read(p, '/api/v1/spaces/' + f.space + '/teaching-snapshots');
      expect(rows).toMatchObject([{ content: prefill }]);
      const toast = await p.locator('#toast').textContent();
      console.log('SHARED WHILE TYPING', JSON.stringify({ toast, rows }));
      expect(toast).toContain(copy.campus.boards.sent);
    });
  });
});
