import { COPY } from '@campus-ai/shared';
import { el, button, fit, type Publisher } from './wall.js';
export type Candidate = {
  id: string;
  spaceId: string;
  assignmentId: string;
  assetId: string;
  status: 'PENDING' | 'REVIEWED' | 'RETURNED';
  displayName: string;
  contentType: string;
};
export function adminCard(row: Candidate, space: string, title: string, pub: Publisher) {
  const card = el('article', 'review-card'),
    thumb = el('div', 'review-thumb'),
    body = el('div', 'review-body');
  const media = row.contentType.startsWith('video') ? el('video') : el('img');
  media.src =
    '/api/v1/showcase/candidates/' +
    encodeURIComponent(row.id) +
    '/' +
    encodeURIComponent(row.assetId);
  if (media instanceof HTMLVideoElement) {
    media.controls = true;
    media.preload = 'metadata';
  } else {
    media.loading = 'lazy';
    media.alt = title;
  }
  const labels = {
    PENDING: COPY.screening.pending,
    REVIEWED: COPY.screening.reviewed,
    RETURNED: COPY.screening.returned,
  };
  const tags = el('div', 'media-tags');
  tags.append(el('span', '', labels[row.status]));
  thumb.append(media, tags);
  body.append(el('small', '', space), el('strong', '', title), el('span', '', row.displayName));
  const foot = el('div', 'review-foot');
  foot.append(
    button(COPY.campus.preview, () => previewAdmin(card, pub)),
    pub.control(row.id, row.assetId),
  );
  Object.assign(card.dataset, { submission: row.id, asset: row.assetId });
  card.append(thumb, body, foot);
  Object.assign(card.dataset, {
    space: row.spaceId,
    task: row.assignmentId,
    status: row.status,
    author: row.displayName,
  });
  return card;
}

function previewAdmin(card: HTMLElement, pub: Publisher) {
  const grid = card.parentElement!;
  const cards = [...grid.querySelectorAll<HTMLElement>('.review-card:not([hidden])')];
  const dialog = el('dialog', 'admin-viewer');
  grid.after(dialog);
  dialog.onclose = () => dialog.remove();
  function show(index: number) {
    const item = cards[index]!;
    const screen = el('section', 'grading-screen');
    const bar = el('div', 'grade-bar');
    const media = item.querySelector('video,img')!.cloneNode(true);
    const { submission, asset } = item.dataset;
    const prev = button(COPY.screening.previousWork, () => show(index - 1));
    const next = button(COPY.screening.nextWork, () => show(index + 1));
    prev.disabled = index === 0;
    next.disabled = index === cards.length - 1;
    bar.append(
      prev,
      next,
      fit(screen),
      pub.control(submission!, asset!),
      button(COPY.screening.close, () => dialog.close()),
    );
    screen.append(bar, media);
    dialog.replaceChildren(screen);
  }
  show(cards.indexOf(card));
  dialog.showModal();
  pub.refresh();
}
