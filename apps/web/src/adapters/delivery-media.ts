import type { Deliverable } from '@campus-ai/shared';
import { assetUrl, escapeHtml as esc, c } from './campus-data.js';
export const mediaKind = (asset: Deliverable) =>
  /^(image\/(png|jpeg|gif|avif|webp)|video\/(webm|mp4)|audio\/(mpeg|ogg|wav))$/.test(
    asset.contentType,
  )
    ? asset.contentType.split('/')[0]
    : '';
export function media(asset: Deliverable, label: string) {
  const kind = mediaKind(asset),
    url = esc(assetUrl(asset.id, true));
  if (kind === 'image')
    return '<img class="delivery-preview" alt="' + esc(label) + '" src="' + url + '">';
  if (kind === 'video' || kind === 'audio')
    return (
      '<' +
      kind +
      ' class="delivery-preview" controls preload="metadata" src="' +
      url +
      '"></' +
      kind +
      '>'
    );
  return '<p>' + esc(c.noPreview) + '</p>';
}
export function deliveryImages(tasks: { assets: Deliverable[] }[]) {
  return Object.fromEntries(
    tasks.flatMap((task) => {
      const cover = task.assets.find((asset) => mediaKind(asset) === 'image');
      return task.assets.flatMap((asset) => {
        const thumbnail = mediaKind(asset) === 'image' ? asset : cover;
        return thumbnail ? [[asset.id, assetUrl(thumbnail.id, true)]] : [];
      });
    }),
  );
}

export function gallerySlot(url: string | undefined, label: string, fallback: string) {
  const preview = url
    ? '<img loading="lazy" src="' + esc(url) + '" alt="' + esc(label) + '">'
    : esc(fallback);
  return '<div class="work-media">' + preview + '</div>';
}
