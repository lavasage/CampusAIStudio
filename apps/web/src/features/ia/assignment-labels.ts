import { COPY } from '@campus-ai/shared';

const course = COPY.campus;
const project = { ...course, ...course.projectStage, publish: course.ia.newStage };

export function assignmentLabels(type: 'PROJECT' | 'COURSE') {
  return type === 'PROJECT' ? project : course;
}
