import { COPY } from '@campus-ai/shared';
import { expect, it } from 'vitest';
import { assignmentLabels } from './assignment-labels.js';

it('keeps course dialogs and confirmations separate from project stages', () => {
  expect(assignmentLabels('COURSE')).toMatchObject({
    publish: COPY.campus.publish,
    editAssignment: COPY.campus.editAssignment,
    title: COPY.campus.title,
    requirements: COPY.campus.requirements,
    groupWorkToggle: COPY.campus.groupWorkToggle,
    saved: COPY.campus.saved,
    assignmentUpdated: COPY.campus.assignmentUpdated,
  });
  expect(assignmentLabels('PROJECT')).toMatchObject({
    ...COPY.campus.projectStage,
    publish: COPY.campus.ia.newStage,
  });
  expect(assignmentLabels('PROJECT').saved).not.toBe(assignmentLabels('COURSE').saved);
});
