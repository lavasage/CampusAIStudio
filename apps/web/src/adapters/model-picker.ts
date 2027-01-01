import { MODEL_CATALOG } from '@campus-ai/shared';
import type { Views } from 'virtual:campus-prototype';
import type { UI } from './prototype-views.js';
import {
  c,
  categories,
  formatPoints,
  escapeHtml as esc,
  type Space,
  type Assignment,
} from './campus-data.js';
import {
  effectiveModelUnitPoints,
  gatewayRoute,
  isModelAllowedForAssignment,
  isModelEnabledByPolicy,
} from './policy.js';
export function modelPicker({ btn }: Views, ui: UI, policy: Space['policy'], a?: Assignment) {
  const d = ui;
  const group = d.outputMode === 'img' || d.outputMode === 'vid' ? d.outputMode : ui.modelGroup,
    buttons = MODEL_CATALOG.filter((m) => m.category === group)
      .map((m) => {
        const enabledByPolicy = isModelEnabledByPolicy(m.id, policy);
        const available =
          !policy.gatewayRoutes || !!gatewayRoute(policy, m.id, !!d.referenceAssetId);
        const allowed = available && isModelAllowedForAssignment(m, a, policy);
        const unitPoints = effectiveModelUnitPoints(m.id, policy);
        const suffix = !available
          ? ' · ' + c.boards.noGateway
          : enabledByPolicy
            ? ''
            : ' · ' + c.modelDisabledTag;
        return btn(
          m.name + ' · ' + formatPoints(unitPoints) + ' ' + c.pay + suffix,
          'model',
          m.id,
          'model-card ' + (ui[`${group}Model`] === m.id ? 'on' : ''),
          !allowed,
        );
      })
      .join('');
  const picker =
    '<section class="model-section"><div class="model-section-title"><strong>' +
    esc(c.models) +
    '</strong><div class="model-tabs">' +
    categories
      .map((cat, i) =>
        d.outputMode !== 'all'
          ? ''
          : btn([c.image, c.video, c.audio][i]!, 'modelGroup', cat, cat === group ? 'on' : ''),
      )
      .join('') +
    '</div></div><div class="model-grid">' +
    buttons +
    '</div></section>';
  return picker;
}
