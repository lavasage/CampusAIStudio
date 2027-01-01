import {MODEL_CATALOG} from '@campus-ai/shared';
import {c,escapeHtml as esc,type CampusData} from './campus-data.js';
import type {presentation} from './prototype-views.js';
import {segment} from './http.js';
import {nextVersion,buildNextSemesterPolicy,formatPolicyStagesText,type PolicyModelFormRow} from './policy.js';
  export function openPolicyEditor({data,view,modal,dialog,input,val,numberValue,message,saved}:{
data:CampusData;view:ReturnType<typeof presentation>;modal:(title:string,html:string,save?:()=>Promise<void>)=>void;dialog:HTMLDialogElement;
input:(id:string,label:string,type?:string,initial?:string,extra?:string)=>string;val:(id:string)=>string;numberValue:(id:string)=>number;
message:(text:string,err?:boolean)=>void;saved:(path:string,body?:unknown,successText?:string)=>Promise<void>
}) {
    const current = data.semesterPolicy;
    if (!current || !data.semesterId) return;
    const { v } = view;
    const modelMap = new Map(current.models.map((m) => [m.modelId, m]));
    const modelRowsHtml = MODEL_CATALOG.map((spec) => {
      const entry = modelMap.get(spec.id);
      const enabled = entry ? entry.enabled : true;
      const pts = entry?.unitPoints != null ? String(entry.unitPoints) : '';
      const res = entry?.resolutions?.join(', ') ?? '';
      const sec = entry?.maxSeconds != null ? String(entry.maxSeconds) : '';
      return (
        '<div class="policy-model-row" data-pol-model="' +
        esc(spec.id) +
        '"><label class="check-option"><input type="checkbox" data-pol-enabled ' +
        (enabled ? 'checked' : '') +
        '><strong>' +
        esc(spec.name) +
        '</strong></label><div class="policy-model-fields">' +
        v.field(
          c.policyModelPoints,
          '<input type="number" min="0" step="1" data-pol-points value="' +
            esc(pts) +
            '" placeholder="' +
            esc(String(spec.points)) +
            '">',
        ) +
        v.field(
          c.policyModelResolutions,
          '<input type="text" maxlength="160" data-pol-res value="' +
            esc(res) +
            '" placeholder="720p, 1080p">',
        ) +
        v.field(
          c.policyModelMaxSec,
          '<input type="number" min="1" max="600" step="1" data-pol-sec value="' +
            esc(sec) +
            '" placeholder="5">',
        ) +
        '</div></div>'
      );
    }).join('');
    modal(
      c.editSemesterPolicy,
      v.row(c.policyVersionFlow, 'v' + current.version + ' -> v' + nextVersion(current.version)) +
        '<div class="form3">' +
        input(
          'polWarn',
          c.policyWarningPct,
          'number',
          String(current.warningPercent),
          'min="1" max="98" step="1"',
        ) +
        input(
          'polCrit',
          c.policyCriticalPct,
          'number',
          String(current.criticalPercent),
          'min="2" max="99" step="1"',
        ) +
        input(
          'polStop',
          c.policyStopPct,
          'number',
          String(current.stopPercent),
          'min="3" max="100" step="1"',
        ) +
        '</div>' +
        '<details class="limit-fieldset" open><summary>' +
        esc(c.policyModelsSection) +
        '</summary><div class="policy-models-list">' +
        modelRowsHtml +
        '</div></details>' +
        '<details class="limit-fieldset"' +
        (current.stages.length ? ' open' : '') +
        '><summary>' +
        esc(c.policyStagesSection) +
        '</summary>' +
        v.field(
          c.policyStagesLabel,
          '<textarea id="polStages" rows="4" maxlength="4000" placeholder="' +
            esc(c.policyStagesPlaceholder) +
            '">' +
            esc(formatPolicyStagesText(current.stages)) +
            '</textarea>',
        ) +
        '</details>',
      async () => {
        const warningPercent = numberValue('polWarn');
        const criticalPercent = numberValue('polCrit');
        const stopPercent = numberValue('polStop');
        if (
          !Number.isInteger(warningPercent) ||
          !Number.isInteger(criticalPercent) ||
          !Number.isInteger(stopPercent) ||
          warningPercent < 1 ||
          stopPercent > 100 ||
          !(warningPercent < criticalPercent && criticalPercent < stopPercent)
        ) {
          message(c.policyThresholdOrder, true);
          return;
        }
        const rows: PolicyModelFormRow[] = Array.from(
          dialog.querySelectorAll<HTMLElement>('[data-pol-model]'),
        ).map((rowEl) => ({
          modelId: rowEl.dataset.polModel!,
          enabled: rowEl.querySelector<HTMLInputElement>('[data-pol-enabled]')?.checked ?? true,
          unitPoints: rowEl.querySelector<HTMLInputElement>('[data-pol-points]')?.value ?? '',
          resolutions: rowEl.querySelector<HTMLInputElement>('[data-pol-res]')?.value ?? '',
          maxSeconds: rowEl.querySelector<HTMLInputElement>('[data-pol-sec]')?.value ?? '',
        }));
        const nextPolicy = buildNextSemesterPolicy(current, {
          warningPercent,
          criticalPercent,
          stopPercent,
          models: rows,
          stagesText: val('polStages'),
        });
        await saved(
          '/semesters/' + segment(data.semesterId) + '/policy',
          {
            previousVersion: String(current.version),
            policy: { ...nextPolicy, version: String(nextPolicy.version) },
          },
          c.policySaved,
        );
      },
    );
  }
