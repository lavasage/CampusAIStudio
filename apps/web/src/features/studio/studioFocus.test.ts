import { afterEach, expect, it, vi } from 'vitest';
import { restoreWorkspaceFocus } from './studioFocus.js';

afterEach(() => vi.unstubAllGlobals());

function reviewFixture() {
  const body = { isConnected: true };
  const doc = { body, activeElement: body, querySelector: vi.fn() };
  vi.stubGlobal('document', doc);
  const focus = vi.fn();
  const main = {
    dataset: { page: 'reviews' },
    isConnected: true,
    querySelector: vi.fn((selector: string) => (selector === '#reviewPick' ? { focus } : null)),
  };
  const restore = () =>
    restoreWorkspaceFocus(main as unknown as HTMLElement, { id: 'reviewPick' } as HTMLElement);
  return { doc, focus, restore };
}

it('returns focus to the replacement picker after consecutive review changes', () => {
  const { doc, focus, restore } = reviewFixture();
  restore();
  doc.activeElement = { isConnected: false };
  restore();
  expect(focus).toHaveBeenCalledTimes(2);
});

it('leaves an open dialog or another focused control alone', () => {
  const { doc, focus, restore } = reviewFixture();
  doc.querySelector.mockReturnValueOnce({});
  restore();
  expect(doc.querySelector).toHaveBeenCalledWith('dialog[open]');
  doc.activeElement = { isConnected: true };
  restore();
  expect(focus).not.toHaveBeenCalled();
});
