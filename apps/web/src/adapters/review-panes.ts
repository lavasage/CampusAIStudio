import { MODEL_CATALOG, type CampusRun } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import { c, formatPoints } from './campus-data.js';
import { shortOrder } from './display-format.js';
import { media } from './delivery-media.js';

interface Submission {
  id: string;
  title: string;
  student: string;
  statusCode: string;
  task: string | null;
}

export function reviewPanes(
  v: Views,
  works: Submission[],
  records: CampusRun[],
  ui: { filter: string; reviewPick: string },
  nameOf: (id: string) => string,
) {
  const { heading, card, field, sel, btn, badge, row, empty } = v;
  const filters = (html: string) => '<div class="filters">' + html + '</div>';
  const list = works.filter((w) => ui.filter === 'all' || w.statusCode === ui.filter),
    w = list.find((item) => item.id === ui.reviewPick) ?? list[0],
    r = w && records.find((r) => r.id === w.task);
  const files =
    r?.nodes.flatMap((n) => n.assets.map((asset) => ({ asset, model: n.modelId }))) ?? [];
  // workTable reverses its input, so displayed cards follow the picker order.
  let index = 0;
  const wall = v
    .workTable(works.slice().reverse())
    .replace(/<article class="review-card">/g, (tag) =>
      works[index++] === w ? '<article class="review-card" aria-current="true">' : tag,
    );
  const preview = files.at(-1)?.asset;
  const details = w
    ? card(
        c.artifacts,
        field(
          c.assignment,
          sel(
            'reviewPick',
            list.map((item) => [
              item.id,
              [item.title, nameOf(item.student), shortOrder(item.task ?? item.id)].join(' · '),
            ]),
            w.id,
          ),
        ) +
          (preview ? media(preview, w.title) : '') +
          '<div class="review-files">' +
          files
            .map(({ asset, model }) =>
              row(
                MODEL_CATALOG.find((m) => m.id === model)?.name ?? model,
                formatPoints(asset.byteLength) + ' B',
                btn(c.preview, 'asset', asset.id, 'ghost small'),
              ),
            )
            .join('') +
          '</div>' +
          (r ? row(c.prompt, r.prompt) + row(c.task, shortOrder(r.id)) : empty(c.noRuns)),
        btn(c.reviewNote, 'work', w.id, 'ghost small'),
        'review-details',
      )
    : '';
  return (
    heading(c.reviews) +
    '<div class="review-focus"><div>' +
    filters(
      field(
        c.status,
        sel(
          'filter',
          [
            ['all', c.all],
            ['PENDING', c.pending],
            ['REVIEWED', c.reviewed],
          ],
          ui.filter,
        ),
      ) + badge(String(list.length), 'neutral'),
    ) +
    wall +
    '</div>' +
    details +
    '</div>'
  );
}
