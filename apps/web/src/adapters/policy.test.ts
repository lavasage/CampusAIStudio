import { describe, expect, it } from 'vitest';
import { createDraft, generationIntent, quote, safeQuote } from './campus-data.js';
import { DEFAULT_SPACE_POLICY, type ExtendedAssignment, type SpacePolicy } from './contracts.js';
import {
  buildNextSemesterPolicy,
  canManuallySubmitRun,
  effectiveModelSpecs,
  effectiveModelUnitPoints,
  formatPolicyStagesText,
  isModelAllowedForAssignment,
  parsePolicyStagesText,
} from './policy.js';

const baseAssignment: ExtendedAssignment = {
  id: 'asgn-1',
  title: 'Lighting Study',
  isOpen: true,
  isClassroomMode: true,
  allowedModelIds: ['seedream-5.5', 'seedance-2.0-mini'],
  billingUnit: 'PER_STEP',
};

describe('space policy pricing, whitelist and spec matching', () => {
  it('defaults to existing catalog prices (287 pts) and emits no silent specs when policy lists are empty', () => {
    const draft = { ...createDraft(baseAssignment, DEFAULT_SPACE_POLICY), draft: 'Courtyard' };
    const result = quote(draft, baseAssignment, DEFAULT_SPACE_POLICY);
    expect(result.points).toBe(287);
    expect(result.steps).toEqual([
      { modelId: 'seedream-5.5', quantity: 1 },
      { modelId: 'seedream-5.5', quantity: 2 },
      { modelId: 'seedance-2.0-mini', quantity: 1 },
    ]);

    const intent = generationIntent('sp-1', baseAssignment, draft, DEFAULT_SPACE_POLICY);
    for (const step of intent.steps) {
      expect('resolution' in step).toBe(false);
      expect('durationSeconds' in step).toBe(false);
      expect('points' in step).toBe(false);
      expect('unitPoints' in step).toBe(false);
    }
  });

  it('limits single-image and video modes to configured reference bindings, supported specs and quoted prices', () => {
    const photo = 'seedream-5.5',
      clip = 'seedance-2.0-mini';
    const policy: SpacePolicy = {
      ...DEFAULT_SPACE_POLICY,
      models: [
        { modelId: photo, enabled: true, unitPoints: 12 },
        {
          modelId: clip,
          enabled: true,
          unitPoints: 98,
          maxSeconds: 10,
          resolutions: ['480p', '720p', '1080p'],
        },
      ],
      gatewayRoutes: [false, true].flatMap((reference) => [
        { modelId: photo, reference, maxQuantity: 1, durations: [], resolutions: [] },
        {
          modelId: clip,
          reference,
          maxQuantity: 1,
          durations: reference ? [5] : [5, 10],
          resolutions: ['720p'],
        },
      ]),
    };
    const draft = { ...createDraft(baseAssignment, policy), draft: 'Courtyard' };
    expect(draft.outputMode).toBe('img');
    expect(effectiveModelSpecs(clip, baseAssignment, policy, true).allowedResolutions).toEqual([
      '720p',
    ]);
    for (const mode of ['img', 'vid']) {
      for (const ref of ['', 'reference-id']) {
        const video = mode === 'vid',
          options = video ? { vidResolution: '720p', vidDuration: '5' } : {};
        const d = { ...draft, ...options, outputMode: mode, referenceAssetId: ref };
        const order = generationIntent('sp-1', baseAssignment, d, policy);
        expect(order.steps).toEqual([
          {
            modelId: video ? clip : photo,
            quantity: 1,
            ...(video ? { resolution: '720p', durationSeconds: 5 } : {}),
            ...(ref ? { referenceAssetId: ref } : {}),
          },
        ]);
        expect(order.board).toMatchObject({ outputMode: mode, referenceAssetId: ref });
        expect(quote(d, baseAssignment, policy).points).toBe(video ? 98 : 12);
        expect(
          safeQuote(d, baseAssignment, {
            ...policy,
            gatewayRoutes: policy.gatewayRoutes!.filter((route) => route.reference !== !!ref),
          }).error,
        ).toBe('GATEWAY_UNAVAILABLE');
      }
    }
    const video = { ...draft, outputMode: 'vid', referenceAssetId: 'reference-id' };
    expect(safeQuote({ ...video, vidDuration: '10' }, baseAssignment, policy).error).toBe(
      'SPEC_NOT_ALLOWED',
    );
    expect(safeQuote({ ...video, vidResolution: '1080p' }, baseAssignment, policy).error).toBe(
      'SPEC_NOT_ALLOWED',
    );
    expect(safeQuote(video, { ...baseAssignment, limits: { maxSeconds: 5 } }, policy).error).toBe(
      'SPEC_NOT_ALLOWED',
    );
    expect(safeQuote({ ...draft, outputMode: 'all' }, baseAssignment, policy).error).toBe(
      'GATEWAY_UNAVAILABLE',
    );
  });

  it('applies policy unitPoints for display quote without sending prices to backend', () => {
    const policy: SpacePolicy = {
      ...DEFAULT_SPACE_POLICY,
      version: 3,
      models: [
        { modelId: 'seedream-5.5', enabled: true, unitPoints: 20 },
        { modelId: 'seedance-2.0-mini', enabled: true, unitPoints: 300 },
      ],
    };
    expect(effectiveModelUnitPoints('seedream-5.5', policy)).toBe(20);
    const draft = { ...createDraft(baseAssignment, policy), draft: 'Courtyard' };
    expect(quote(draft, baseAssignment, policy).points).toBe(360);

    const intent = generationIntent('sp-1', baseAssignment, draft, policy);
    expect(JSON.stringify(intent)).not.toContain('unitPoints');
    expect(JSON.stringify(intent)).not.toContain('360');
  });

  it('blocks disabled models and stage-excluded models from draft selection and submission', () => {
    const disabledPolicy: SpacePolicy = {
      ...DEFAULT_SPACE_POLICY,
      version: 4,
      models: [{ modelId: 'seedance-2.0-mini', enabled: false }],
      stages: [{ name: 'Draft', allowedModelIds: ['seedream-5.5'] }],
    };
    const stagedAssignment: ExtendedAssignment = {
      ...baseAssignment,
      stage: 'Draft',
    };
    expect(isModelAllowedForAssignment('seedance-2.0-mini', stagedAssignment, disabledPolicy)).toBe(
      false,
    );
    expect(isModelAllowedForAssignment('seedream-5.5', stagedAssignment, disabledPolicy)).toBe(
      true,
    );

    const draft = createDraft(stagedAssignment, disabledPolicy);
    expect(draft.imgModel).toBe('seedream-5.5');
    expect(draft.vidModel).toBe('');

    const forced = { ...draft, vidModel: 'seedance-2.0-mini', draft: 'Courtyard' };
    expect(safeQuote(forced, stagedAssignment, disabledPolicy).error).toBe('MODEL_DISABLED');
    expect(() => generationIntent('sp-1', stagedAssignment, forced, disabledPolicy)).toThrow(
      'MODEL_DISABLED',
    );
  });

  it('intersects policy specs with tighter teacher limits and omits unspecified optional params', () => {
    const policy: SpacePolicy = {
      ...DEFAULT_SPACE_POLICY,
      version: 5,
      models: [
        {
          modelId: 'seedance-2.0-mini',
          enabled: true,
          resolutions: ['720p', '1080p'],
          maxSeconds: 10,
        },
      ],
    };
    const assignment: ExtendedAssignment = {
      ...baseAssignment,
      limits: {
        resolutions: ['720p'],
        maxSeconds: 6,
      },
    };

    const specs = effectiveModelSpecs('seedance-2.0-mini', assignment, policy);
    expect(specs).toEqual({
      policyConfiguredResolutions: true,
      allowedResolutions: ['720p'],
      resolutionConflict: false,
      policyConfiguredMaxSeconds: true,
      maxSeconds: 6,
    });

    // Unconfigured image model never gets silent specs even when assignment sets limits.
    const imgSpecs = effectiveModelSpecs('seedream-5.5', assignment, policy);
    expect(imgSpecs.policyConfiguredResolutions).toBe(false);
    expect(imgSpecs.allowedResolutions).toEqual([]);

    // Omitting optional spec inputs keeps step clean ("unspecified params are not forced").
    const baseDraft = { ...createDraft(assignment, policy), draft: 'Courtyard' };
    const noSpecIntent = generationIntent('sp-1', assignment, baseDraft, policy);
    const vidStepDefault = noSpecIntent.steps.find((s) => s.modelId === 'seedance-2.0-mini')!;
    expect(vidStepDefault).toEqual({ modelId: 'seedance-2.0-mini', quantity: 1 });

    // Valid explicit selection emits resolution & durationSeconds.
    const withSpecs = { ...baseDraft, vidResolution: '720p', vidDuration: '5' };
    const specIntent = generationIntent('sp-1', assignment, withSpecs, policy);
    expect(specIntent.steps.find((s) => s.modelId === 'seedance-2.0-mini')).toEqual({
      modelId: 'seedance-2.0-mini',
      quantity: 1,
      resolution: '720p',
      durationSeconds: 5,
    });

    // Exceeding tighter teacher limit (7 > 6) or disallowed resolution (1080p) is rejected.
    expect(safeQuote({ ...baseDraft, vidDuration: '7' }, assignment, policy).error).toBe(
      'SPEC_NOT_ALLOWED',
    );
    expect(safeQuote({ ...baseDraft, vidResolution: '1080p' }, assignment, policy).error).toBe(
      'SPEC_NOT_ALLOWED',
    );
  });

  it('respects teacher perRun limit cleanly when compacting or rejecting excess runs', () => {
    const tightAssignment: ExtendedAssignment = {
      ...baseAssignment,
      limits: { perRun: 1 },
    };
    const draft = { ...createDraft(tightAssignment, DEFAULT_SPACE_POLICY), draft: 'Courtyard' };
    // Both image (1) + video (1) = 2 > perRun (1) -> flagged as LIMIT_EXCEEDED
    expect(safeQuote(draft, tightAssignment, DEFAULT_SPACE_POLICY).error).toBe('LIMIT_EXCEEDED');
    // Turning off video leaves 1 image step -> allowed
    const imgOnly = { ...draft, vidModel: '' };
    expect(quote(imgOnly, tightAssignment, DEFAULT_SPACE_POLICY).steps).toEqual([
      { modelId: 'seedream-5.5', quantity: 1 },
    ]);
  });

  it('enforces manual submission eligibility strictly across status, openness, archive and existing submissions', () => {
    const manualAsgn: ExtendedAssignment = { ...baseAssignment, manualSubmission: true };
    const baseInput = {
      role: 'STUDENT',
      userId: 'stu-1',
      spaceStatus: 'ACTIVE' as const,
      assignment: manualAsgn,
      run: { id: 'run-1', assignmentId: manualAsgn.id, studentId: 'stu-1', status: 'SUCCEEDED' },
      submissions: [] as {
        assignmentId: string;
        studentId: string;
        workflowRunId: string | null;
      }[],
    };
    expect(canManuallySubmitRun(baseInput)).toBe(true);
    expect(
      canManuallySubmitRun({
        ...baseInput,
        run: { ...baseInput.run, status: 'PARTIAL_SUCCEEDED' },
      }),
    ).toBe(true);
    expect(
      canManuallySubmitRun({ ...baseInput, run: { ...baseInput.run, status: 'FAILED' } }),
    ).toBe(false);
    expect(canManuallySubmitRun({ ...baseInput, spaceStatus: 'ARCHIVED' })).toBe(false);
    expect(
      canManuallySubmitRun({ ...baseInput, assignment: { ...manualAsgn, isOpen: false } }),
    ).toBe(false);
    expect(
      canManuallySubmitRun({
        ...baseInput,
        assignment: { ...manualAsgn, manualSubmission: false },
      }),
    ).toBe(false);
    expect(canManuallySubmitRun({ ...baseInput, role: 'TEACHER' })).toBe(false);
    expect(
      canManuallySubmitRun({
        ...baseInput,
        submissions: [{ assignmentId: manualAsgn.id, studentId: 'stu-1', workflowRunId: 'run-0' }],
      }),
    ).toBe(false);
  });

  it('builds next semester policy version without dropping unknown server models or optional stage rules', () => {
    const current: SpacePolicy = {
      version: 3,
      warningPercent: 70,
      criticalPercent: 90,
      stopPercent: 98,
      models: [
        { modelId: 'seedream-5.5', enabled: true, unitPoints: 15, resolutions: ['720p'] },
        { modelId: 'future-server-model', enabled: false, unitPoints: 99, maxSeconds: 8 },
      ],
      stages: [{ name: 'Draft', allowedModelIds: ['seedream-5.5'] }],
    };

    const stagesText = formatPolicyStagesText(current.stages);
    expect(stagesText).toBe('Draft: seedream-5.5');
    expect(parsePolicyStagesText(stagesText + '\nFinal: seedream-5.5, seedance-2.0-mini')).toEqual([
      { name: 'Draft', allowedModelIds: ['seedream-5.5'] },
      { name: 'Final', allowedModelIds: ['seedream-5.5', 'seedance-2.0-mini'] },
    ]);
    expect(() => parsePolicyStagesText('invalid-line-without-colon')).toThrow(
      'INVALID_POLICY_STAGES',
    );

    const next = buildNextSemesterPolicy(current, {
      warningPercent: 65,
      criticalPercent: 85,
      stopPercent: 95,
      models: [
        {
          modelId: 'seedream-5.5',
          enabled: false,
          unitPoints: '18',
          resolutions: '720p, 1080p',
          maxSeconds: '',
        },
        {
          modelId: 'seedance-2.0-mini',
          enabled: true,
          unitPoints: '',
          resolutions: '',
          maxSeconds: '',
        },
      ],
      stagesText,
    });

    expect(next.version).toBe(4);
    expect(next.warningPercent).toBe(65);
    expect(next.criticalPercent).toBe(85);
    expect(next.stopPercent).toBe(95);
    expect(next.models).toEqual([
      {
        modelId: 'seedream-5.5',
        enabled: false,
        unitPoints: 18,
        resolutions: ['720p', '1080p'],
      },
      {
        modelId: 'future-server-model',
        enabled: false,
        unitPoints: 99,
        maxSeconds: 8,
      },
    ]);
    expect(next.stages).toEqual([{ name: 'Draft', allowedModelIds: ['seedream-5.5'] }]);
  });
});
