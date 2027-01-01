import { COPY } from '@campus-ai/shared';
import { el, button, fit, representative, type Publisher, type View } from './wall.js';
import { assetUrl } from '../../adapters/campus-data.js';
import { mediaKind } from '../../adapters/delivery-media.js';

function inspector(form: HTMLFormElement, params: string) {
  const pane = el('section', 'grade-pane'),
    tabs = el('div', 'ia-tabs');
  const fields = el('div', 'grade-fields'),
    info = el('pre', 'grade-info', params);
  const grade = button(COPY.screening.grade, () => show(false)),
    details = button(COPY.screening.parameters, () => show(true));
  function show(more: boolean) {
    fields.hidden = more;
    info.hidden = !more;
    grade.classList.toggle('selected', !more);
    details.classList.toggle('selected', more);
  }
  show(false);
  tabs.append(grade, details);
  fields.append(...form.children);
  const comment = fields.querySelector<HTMLTextAreaElement>('#comment')!;
  fields.append(
    button(COPY.screening.returned, () => {
      if (!comment.value.startsWith(COPY.screening.returnPrefix))
        comment.value = COPY.screening.returnPrefix + comment.value;
      comment.dispatchEvent(new Event('input', { bubbles: true }));
      comment.focus();
    }),
  );
  pane.append(tabs, fields, info);
  form.addEventListener('invalid', () => show(false), true);
  return pane;
}
function viewer(form: HTMLFormElement, view: View, id: string, toggle: () => void, pub: Publisher) {
  const screen = el('section', 'grading-screen'),
    bar = el('div', 'grade-bar');
  bar.append(button(COPY.screening.collapse, toggle, 'queue-toggle'), fit(screen));
  const asset = representative(view, id);
  if (asset) {
    const publish = pub.control(id, asset.id);
    bar.append(publish);
    form.addEventListener('click', (e) => {
      const target = (e.target as Element).closest<HTMLElement>('[data-a=asset]');
      const selected = assets.find((a) => a.id === target?.dataset.v);
      if (selected && ['image', 'video'].includes(mediaKind(selected) ?? '')) {
        bar.querySelector('[data-publish]')?.replaceWith(pub.control(id, selected.id));
      }
    });
  }
  const choices = form.querySelector<HTMLElement>('.review-choices');
  const preview = form.querySelector<HTMLElement>('#review-preview');
  const run = view.records.find((r) => r.id === view.works.find((w) => w.id === id)?.task);
  const assets = run?.nodes.flatMap((n) => n.assets) ?? [];
  choices?.querySelectorAll<HTMLElement>('[data-a=asset]').forEach((b) => {
    const item = assets.find((a) => a.id === b.dataset.v);
    if (item && mediaKind(item) === 'image')
      b.style.backgroundImage =
        'linear-gradient(#0004,#0009),url("' + assetUrl(item.id, true) + '")';
  });
  screen.append(bar, preview ?? el('div', '', COPY.screening.noFiles), choices ?? el('div'));
  return screen;
}
function buildQueue(root: HTMLElement, view: View, id: string, queue: HTMLElement) {
  const visible = [
    ...root.querySelectorAll<HTMLElement>('.review-card:not([hidden]) [data-a=work]'),
  ].map((b) => b.dataset.v);
  const list = view.works
    .filter((w) => w.id === id || (visible.includes(w.id) && w.statusCode === 'PENDING'))
    .sort((a, b) => visible.indexOf(a.id) - visible.indexOf(b.id));
  const index = list.findIndex((w) => w.id === id);
  function nav(label: string, key?: string) {
    const b = button(label, () => {});
    b.disabled = !key;
    b.dataset.a = 'work';
    b.dataset.v = key;
    return b;
  }
  queue.append(el('strong', '', COPY.screening.pending));
  for (const w of list) {
    const b = nav(
      w.title +
        ' · ' +
        (root
          .querySelector<HTMLElement>(
            '.review-card [data-a=work][data-v="' + CSS.escape(w.id) + '"]',
          )
          ?.closest('article')
          ?.querySelector('.review-body span')?.textContent ?? w.status),
      w.id,
    );
    if (w.id === id) b.setAttribute('aria-current', 'true');
    queue.append(b);
  }
  return { list, index, nav, previous: visible[visible.indexOf(id) - 1] };
}
export function grading(
  root: HTMLElement,
  view: View,
  id: string,
  pub: Publisher,
  openAsset: (id: string) => void,
) {
  const form = root.querySelector<HTMLFormElement>('#workspace-form')!;
  const queue = el('aside', 'grade-queue'),
    save = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const { list, index, nav, previous } = buildQueue(root, view, id, queue);
  const run = view.records.find((r) => r.id === list[index]?.task);
  const screen = viewer(
    form,
    view,
    id,
    () => {
      const collapsed = form.classList.toggle('collapsed');
      screen.querySelector('.queue-toggle')!.textContent = collapsed
        ? COPY.screening.expand
        : COPY.screening.collapse;
    },
    pub,
  );
  save.remove();
  const pane = inspector(
    form,
    [run?.prompt, ...(run?.nodes.map((n) => n.modelId) ?? [])].filter(Boolean).join('\n\n'),
  );
  const footer = el('footer', 'grade-actions');
  save.textContent = COPY.screening.saveNext;
  footer.append(nav(COPY.screening.previousWork, previous), save);
  pane.append(footer);
  form.classList.add('grading');
  form.append(queue, screen, pane);
  const first = representative(view, id)?.id ?? run?.nodes[0]?.assets[0]?.id;
  if (first) openAsset(first);
  form.onkeydown = (e) => {
    if (e.ctrlKey && e.key === 'Enter' && !save.disabled && !save.hidden) {
      e.preventDefault();
      form.requestSubmit(save);
    }
  };
  pub.refresh();
  return list[index + 1]?.id ?? list.slice(0, index).find((w) => w.statusCode === 'PENDING')?.id;
}
