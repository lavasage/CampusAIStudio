import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { COPY, type SessionUser } from '@campus-ai/shared';
import { WorkspaceTabs, clearWorkspace } from './workspaceTabs.js';
import { CanvasActivity } from './canvasActivity.js';
const user: SessionUser = {
  tenantId: 'a',
  userId: 'student1',
  role: 'STUDENT',
  account: 'st',
  displayName: 'Test',
  tenantName: 'Film',
};
let saved: string | null;
beforeEach(() => {
  saved = null;
  vi.stubGlobal('sessionStorage', {
    getItem: () => saved,
    setItem: (_: string, v: string) => {
      saved = v;
    },
    removeItem: () => {
      saved = null;
    },
  });
  vi.stubGlobal('history', { pushState: vi.fn(), replaceState: vi.fn() });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const open = () => {
  const tabs = new WorkspaceTabs(user);
  tabs.reconcile(() => true);
  tabs.activate('a');
  tabs.activate('b');
  return tabs;
};
it('keeps home pinned, de-duplicates objects and falls back to the most recent object', () => {
  const tabs = open();
  tabs.activate('a');
  tabs.close('home');
  expect(tabs.order).toEqual(['home', 'a', 'b']);
  tabs.close('a');
  expect(tabs.current).toBe('b');
});
it('ignores browser history for closed tabs and other sessions', () => {
  const tabs = open();
  const entry = vi.mocked(history.pushState).mock.calls.at(-1)![0];
  expect(tabs.historyTarget(entry)).toBe('b');
  tabs.close('b');
  expect(tabs.historyTarget(entry)).toBeUndefined();
  clearWorkspace();
  expect(open().historyTarget(entry)).toBeUndefined();
});
it('restores only accessible objects and isolates users, tenants and roles', () => {
  open();
  const next = new WorkspaceTabs(user);
  next.reconcile((id) => id !== 'b');
  expect(next.current).toBe('a');
  for (const diff of [{ userId: 'other' }, { tenantId: 'other' }, { role: 'TEACHER' as const }])
    expect(new WorkspaceTabs({ ...user, ...diff }).current).toBe('home');
});
it('survives malformed storage and blocked browser storage', () => {
  saved = '{';
  expect(new WorkspaceTabs(user).current).toBe('home');
  vi.stubGlobal('sessionStorage', undefined);
  expect(open().current).toBe('b');
  clearWorkspace();
});
it('does not flag historical results or repeat acknowledged results', () => {
  const state = new CanvasActivity();
  const done = { id: 'first', status: 'SUCCEEDED' } as const;
  state.update([done], false);
  expect(state.label).toBe('');
  state.update([{ id: 'second', status: 'RUNNING' }, done], false);
  expect(state.label).toBe(COPY.campus.runStatus.RUNNING);
  const results = [done, { ...done, id: 'second' }];
  state.update(results, false);
  expect(state.label).toBe(COPY.workspace.ready);
  state.update(results, true);
  state.update(results, false);
  expect(state.label).toBe('');
});
it('keeps a background failure visible alongside another active run', () => {
  const state = new CanvasActivity();
  state.update([{ id: 'a', status: 'QUEUED' }], true);
  state.update(
    [
      { id: 'a', status: 'FAILED' },
      { id: 'b', status: 'RUNNING' },
    ],
    false,
  );
  expect(state.label).toContain(COPY.workspace.runFailed);
  expect(state.label).toContain(COPY.campus.runStatus.RUNNING);
  state.update([], false);
  expect(state.label).toBe('');
});
it('does not resurrect a removed background canvas on reload when it becomes available again', () => {
  const tabs = open();
  tabs.reconcile((id) => id !== 'a');
  expect(tabs.current).toBe('b');
  const restored = new WorkspaceTabs(user);
  restored.reconcile(() => true);
  expect(restored.order).toEqual(['home', 'b']);
});
it('keeps selecting and closing tabs if browser history writes are throttled', () => {
  const blocked = () => {
    throw new Error('history unavailable');
  };
  vi.stubGlobal('history', { pushState: blocked, replaceState: blocked });
  const tabs = open();
  expect(new WorkspaceTabs(user).current).toBe('b');
  tabs.close('b');
  expect(new WorkspaceTabs(user).current).toBe('a');
});
it('skips redundant storage writes when polling unchanged objects', () => {
  const tabs = open();
  const write = vi.spyOn(sessionStorage, 'setItem');
  tabs.reconcile(() => true);
  expect(write).not.toHaveBeenCalled();
});
