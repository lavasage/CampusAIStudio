import { COPY, MODEL_CATALOG, copyLabel, type CampusRun } from '@campus-ai/shared';
import { sanitizePublicIdentifier } from './auth-contracts.js';
import type { CampusData } from './campus-data.js';

const copy = COPY.campus;
const technicalId = /\b(?:c[a-z0-9]{24}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\b/gi;

export function shortOrder(id: string) {
  return '#' + id.slice(-4);
}

export function displayNote(text: string) {
  return text.replace(technicalId, shortOrder);
}

export function initial(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() || copy.absent;
}

export function taskTitle(run: CampusRun, title: string) {
  const model = MODEL_CATALOG.find((entry) => entry.id === run.nodes[0]?.modelId);
  return [title, model?.name].filter(Boolean).join(' · ');
}

export function taskTone(status: CampusRun['status']) {
  if (status === 'SUCCEEDED') return 'good';
  if (status === 'UNKNOWN_TIMEOUT' || status === 'PARTIAL_SUCCEEDED') return 'warn';
  return status === 'FAILED' ? 'err' : 'neutral';
}

function publicText(value: string) {
  return sanitizePublicIdentifier(
    value
      .replace(technicalId, '')
      .trim()
      .replace(/^·\s*|\s*·$/g, ''),
  );
}

export function actorDirectory(data: CampusData) {
  const labels = new Map<string, string>();
  function add(id: string, name: string, number: string) {
    const label = [...new Set([publicText(name), publicText(number)].filter(Boolean))].join(' · ');
    if (label) labels.set(id, label);
  }
  for (const space of data.items)
    for (const member of space.view.members ?? [])
      add(member.userId, member.displayName, member.studentNumber ?? '');
  for (const item of [...data.accounts, ...data.teachers])
    add(item.id, item.displayName, item.account);
  return (id: string, fallback: string) => {
    if (!id) return copy.hiddenActor;
    if (id === 'SYSTEM') return copy.systemActor;
    return labels.get(id) || publicText(fallback) || copy.systemActor;
  };
}

const ledgerReasons = new Map<string, Readonly<Record<string, string>>>(
  Object.entries(copy.ledgerReasons),
);
export function ledgerRows(
  data: CampusData,
  nameOf: (id: string, fallback: string) => string,
  eventLabel: (code: string) => string,
) {
  const resolveActor = actorDirectory(data);
  function ledgerActor(row: CampusData['ledger'][number]) {
    const account = row.actorId && publicText(row.actorAccount ?? '');
    const label = resolveActor(row.actorId, nameOf(row.actorId, account || copy.hiddenActor));
    return account && !label.split(' · ').includes(account) ? `${label} · ${account}` : label;
  }
  return data.ledger.map((l) => ({
    ...l,
    seq: displayNote(l.id).replace(/^#/, ''),
    orderLabel: l.taskId && shortOrder(l.taskId),
    time: l.createdAt,
    space: l.spaceId,
    task: l.taskId,
    actor: l.actorId,
    event: eventLabel(l.eventType),
    actorLabel: ledgerActor(l),
    note: displayNote(
      copyLabel(ledgerReasons.get(l.eventType) ?? {}, l.reason, l.reason) ||
        eventLabel(l.eventType),
    ),
  }));
}

export function successorOptions(
  data: CampusData,
  ownerUserId?: string | null,
): [string, string][] {
  return data.teachers
    .filter((item) => item.id !== ownerUserId)
    .map((item) => [
      item.id,
      [item.displayName, publicText(item.account)].filter(Boolean).join(' · '),
    ]);
}

export function filterThumbnail(event: Event) {
  const image = event.target;
  if (
    !(image instanceof HTMLImageElement) ||
    !image.closest('.work-media, .review-thumb, .space-media, .hero')
  )
    return;
  if (event.type === 'error') return image.remove();
  if (image.naturalWidth !== 16 || image.naturalHeight !== 16) return;
  const context = document.createElement('canvas').getContext('2d');
  if (!context || new URL(image.src).origin !== location.origin) return;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, 16, 16).data;
  const sample = [0, 0, 127, 255];
  if (pixels.every((value, index) => value === sample[index % 4]))
    image.classList.add('sample-thumbnail');
}
