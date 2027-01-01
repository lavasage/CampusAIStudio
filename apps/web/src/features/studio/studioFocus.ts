// The workspace replaces the editor DOM on discrete changes. Never steal
// focus from draft recovery, a mode conflict, or an explicitly selected shot.
export function restoreWorkspaceFocus(main: HTMLElement, previous: HTMLElement) {
  if (main.dataset.page === 'reviews') {
    const active = document.activeElement;
    if (
      main.isConnected &&
      previous.id === 'reviewPick' &&
      (active === document.body || !active?.isConnected) &&
      !document.querySelector('dialog[open]')
    )
      main.querySelector<HTMLSelectElement>('#reviewPick')?.focus({ preventScroll: true });
    return;
  }
  restoreStudioFocus(main, previous);
}

function restoreStudioFocus(main: HTMLElement, previous: HTMLElement) {
  if (
    !main.isConnected ||
    main.dataset.page !== 'studio' ||
    document.activeElement !== document.body
  )
    return;
  const { a, v } = previous.dataset;
  if (previous instanceof HTMLSelectElement && previous.id) {
    main.querySelector<HTMLElement>('#' + CSS.escape(previous.id))?.focus();
    return;
  }
  if (!a || v === undefined) return;
  if (a === 'pickNode') {
    focusNode(main, v);
    return;
  }
  if (
    ![
      'studioMod',
      'setRatio',
      'previewStep',
      'setCamera',
      'modelGroup',
      'model',
      'toggleLock',
    ].includes(a)
  )
    return;
  const button = main.querySelector<HTMLElement>(
    '[data-a="' + a + '"][data-v="' + CSS.escape(v) + '"]',
  );
  button?.focus();
  if (a === 'studioMod') button?.closest('.studio-toolbar')?.scrollIntoView({ block: 'nearest' });
}

function focusNode(main: HTMLElement, kind: string) {
  const target =
    kind === 'img'
      ? (main.querySelector<HTMLElement>('.model-card.on:not(:disabled)') ??
        main.querySelector<HTMLElement>('#prompt'))
      : main.querySelector<HTMLElement>('.mode-tools :is(input,[data-a=setCamera])');
  target?.focus();
}
