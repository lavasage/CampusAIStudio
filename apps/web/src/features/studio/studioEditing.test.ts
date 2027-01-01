import { COPY, type SessionUser } from '@campus-ai/shared';
import { expect, it, vi } from 'vitest';
import { createViews } from 'virtual:campus-prototype';
import { createDraft } from '../../adapters/campus-data.js';
import { studioDrafts, boardContent } from '../../adapters/studio-board.js';
import { renderDraftNotice } from '../../adapters/draft-notice.js';
import { restoreBoard } from '../../state/studioBoardMachine.js';
import * as React from 'react';
import { ModeConflict, openBranch } from './StudioBranches.js';
import { insertPrompt, nextShot } from './StudioNodeDock.js';

vi.mock('react', async (original) => ({ ...(await original<typeof React>()), useEffect: vi.fn() }));

function textarea(length: number, start: number, end: number) {
  return {
    value: 'x'.repeat(length),
    selectionStart: start,
    selectionEnd: end,
    maxLength: 8000,
    focus: vi.fn(),
    dispatchEvent: vi.fn(),
    setRangeText: vi.fn(),
  } as unknown as HTMLTextAreaElement;
}
it('rejects overflow without changing the prompt or selection', () => {
  const field = textarea(7999, 5, 7);
  expect(insertPrompt(field, 'long prompt')).toContain('8000');
  expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(['x'.repeat(7999), 5, 7]);
  expect(field.setRangeText).not.toHaveBeenCalled();
  expect(field.dispatchEvent).not.toHaveBeenCalled();
  expect(field.focus).not.toHaveBeenCalled();
});
it.each([
  [7999, 5, 5, 'a'],
  [8000, 2, 6, 'abc'],
] as const)(
  'allows insertion or replacement within the limit at %i',
  (length, start, end, text) => {
    const field = textarea(length, start, end);
    expect(insertPrompt(field, text)).toBe('');
    expect(field.setRangeText).toHaveBeenCalledWith(text, start, end, 'end');
    expect(field.dispatchEvent).toHaveBeenCalledOnce();
  },
);
it('keeps invalid edits visible and blocks logout and sharing until corrected', async () => {
  const controller = new AbortController();
  const user: SessionUser = {
    tenantId: 't',
    userId: 'u',
    tenantName: 'School',
    account: 'student',
    displayName: 'A',
    role: 'STUDENT',
  };
  const notify = vi.fn();
  const boards = studioDrafts(controller.signal, user, vi.fn(), notify);
  const draft = createDraft();
  try {
    boards.queue('s', 'a', { ...draft, draft: 'x'.repeat(8001) });
    const entry = boards.status('s', 'a');
    expect(notify).toHaveBeenCalled();
    const notice = {
      dataset: {},
      replaceChildren: vi.fn(),
      append: vi.fn(),
      hasChildNodes: () => true,
      setAttribute: vi.fn(),
    } as unknown as HTMLElement;
    renderDraftNotice(notice, entry);
    expect(notice.append).toHaveBeenCalledWith(COPY.studioGraph.invalidDraft);
    expect(notice.dataset.sync).toBe('attention');
    expect(await boards.flush()).toBe(entry);
    expect(boards.canShare('s', 'a')).toBe(false);
    expect(await boards.save('s', 'a', draft)).toBe(false);
    boards.queue('s', 'a', draft);
    expect(entry?.invalid).toBe(false);
    expect(entry?.pending?.content.draft).toBe('');
    boards.queue('s', 'a', { ...draft, camera: 'x'.repeat(161) });
    expect(entry?.invalid).toBe(true);
    expect(entry?.pending?.content.camera).toBe(draft.camera);
  } finally {
    controller.abort();
  }
});
it.each([5, 12])('renders and round-trips every restored shot at count %i', (count) => {
  const draft = createDraft();
  const shots = Array.from({ length: count }, (_, i) => 'scene-' + i);
  const ui = {
    ...draft,
    ...restoreBoard(draft, boardContent({ ...draft, shots }), false),
    studioMod: 'script',
  };
  const views = createViews({
    ui,
    esc: String,
    demoSpace: () => false,
    sampleShots: Array.from({ length: 4 }, () => ['', '', '']),
  });
  const html = views.workspaceTools('course', undefined);
  expect(html.match(/data-shot=/g)).toHaveLength(count);
  for (const [i, value] of shots.entries()) {
    expect(html).toContain('data-shot="' + i + '"');
    expect(html).toContain('value="' + value + '"');
  }
  expect(nextShot(shots)).toBe(count === 12 ? -1 : count);
  ui.shots[count - 1] = 'edited';
  expect(restoreBoard(draft, boardContent(ui), false).shots).toEqual([
    ...shots.slice(0, -1),
    'edited',
  ]);
});
it.each([
  ['vid', 'img'],
  ['img', 'vid'],
  ['img', 'aud'],
  ['vid', 'aud'],
] as const)('focuses output mode for a %s conflict with %s', (mode, kind) => {
  const focus = vi.fn();
  const querySelector = vi.fn(() => ({ focus }));
  const host = {
    closest: () => ({ querySelector }),
    querySelector: vi.fn(),
  } as unknown as HTMLElement;
  expect(openBranch(host, mode, kind)).toContain(COPY.campus.boards[mode]);
  expect(querySelector).toHaveBeenCalledExactlyOnceWith('#outputMode');
  expect(host.querySelector).not.toHaveBeenCalled();
  expect(focus).toHaveBeenCalledOnce();
});

it.each([null, 'hint cost'])(
  'links the conflict until mode change with prior description %s',
  (prior) => {
    const field = { nodeType: 1, scrollIntoView: vi.fn() };
    const attributes = new Map<string, string>();
    const name = 'aria-describedby';
    if (prior) attributes.set(name, prior);
    const output = {
      parentElement: field,
      focus: vi.fn(),
      getAttribute: (key: string) => attributes.get(key) ?? null,
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      removeAttribute: (key: string) => attributes.delete(key),
    };
    const host = { closest: () => ({ querySelector: () => output }) } as unknown as HTMLElement;
    const alert = openBranch(host, 'vid', 'img');
    const effect = vi.mocked(React.useEffect);
    try {
      const portal = ModeConflict({ host, alert });
      expect(portal).toMatchObject({
        containerInfo: field,
        children: {
          type: 'p',
          props: { id: 'studio-mode-conflict', role: 'alert', children: alert },
        },
      });
      const unmount = effect.mock.calls[0]![0]();
      expect(attributes.get(name)).toBe(
        prior ? prior + ' studio-mode-conflict' : 'studio-mode-conflict',
      );
      // StudioShell changes the branch key when the output mode changes.
      unmount?.();
      expect(output.getAttribute(name)).toBe(prior);
    } finally {
      effect.mockClear();
    }
  },
);
