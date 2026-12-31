import { COPY } from '@campus-ai/shared';
import { useRef, useLayoutEffect, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { buildInviteLink } from '../../adapters/admission-contracts.js';
import './members.css';
export function Projection({ code }: { code: string }) {
  const modal = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button className="sec-ghost" type="button" onClick={() => modal.current?.showModal()}>
        {COPY.screening.projection}
      </button>
      <dialog
        ref={modal}
        className="qr-projection"
        aria-label={COPY.screening.classroom}
        onClick={() => modal.current?.close()}
      >
        <QRCodeSVG value={buildInviteLink(code)} size={720} marginSize={4} level="M" />
        <code>{code}</code>
        <button type="button">{COPY.screening.close}</button>
      </dialog>
    </>
  );
}

export function Drawer({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const button = ref.current?.closest('#main')?.querySelector<HTMLButtonElement>('#invite-open');
    if (!button) return;
    const show = () => ref.current?.showModal();
    button.disabled = false;
    button.addEventListener('click', show);
    return () => button.removeEventListener('click', show);
  }, []);
  return (
    <dialog ref={ref} className="invite-drawer" aria-label={COPY.screening.invite}>
      {children}
    </dialog>
  );
}
