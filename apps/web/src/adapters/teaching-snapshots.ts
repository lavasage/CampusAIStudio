import { COPY, TeachingSnapshotsSchema } from '@campus-ai/shared';
import { api, segment } from './http.js';
import { escapeHtml as esc } from './campus-data.js';
const labels = COPY.campus.boards;
export async function teachingSnapshots(space: string, signal: AbortSignal) {
  const rows = await api(
    '/spaces/' + segment(space) + '/teaching-snapshots',
    TeachingSnapshotsSchema,
    { signal },
  );
  return (
    rows
      .map(({ author, at, assignment, source, content }) => {
        const title = source === 'SUBMISSION' ? labels.submitted : labels.shared;
        const fields = [
          content.styleRef,
          content.ratio,
          content.camera,
          content.narration,
          content.soundtrack,
          content.outputMode ? labels[content.outputMode] : '',
          content.outputMode === 'vid'
            ? ''
            : [content.imgModel, content.imgResolution].filter(Boolean).join(' '),
          content.outputMode === 'img'
            ? ''
            : [
                content.vidModel,
                content.vidResolution,
                content.vidDuration ? content.vidDuration + ' s' : '',
              ]
                .filter(Boolean)
                .join(' '),
          content.referenceAssetId ? labels.ref : '',
        ].filter(Boolean);
        return (
          '<details class="board-version"><summary>' +
          esc(
            title +
              ' · ' +
              author +
              ' · ' +
              assignment +
              ' · ' +
              new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
          ) +
          '</summary><p>' +
          esc(content.draft) +
          '</p><ol>' +
          content.shots
            .filter(Boolean)
            .map((s) => '<li>' + esc(s) + '</li>')
            .join('') +
          '</ol><small>' +
          esc(fields.join(' · ')) +
          '</small></details>'
        );
      })
      .join('') || '<p>' + esc(labels.empty) + '</p>'
  );
}
