import { expect, it } from 'vitest';
import { COPY } from '@campus-ai/shared';
import { activeMenu } from '../components/WorkspaceNavigation.js';
import { displayNote, initial, shortOrder, taskTone } from './display-format.js';

it('shortens technical identifiers without shortening public student numbers', () => {
  const cuid = 'cmyawc9s1000nv5i0s0jso888';
  const uuid = '2e2502fd-3279-4c81-a199-756e31af663d';
  expect(shortOrder(uuid)).toBe('#663d');
  expect(displayNote(`${cuid} · ${uuid} · S2401`)).toBe('#o888 · #663d · S2401');
});

it('uses the first character of the trimmed display name', () => {
  expect(initial('Student (S2401)')).toBe('S');
  expect(initial('  student')).toBe('S');
  expect(initial('\u674e\u660e')).toBe('\u674e');
  expect(initial(' ')).toBe(COPY.campus.absent);
});

it('keeps the review wall independent of the gallery in navigation', () => {
  expect(activeMenu('reviews')).toBe('reviews');
  expect(activeMenu('gallery')).toBe('gallery');
  expect(activeMenu('detail')).toBe('spaces');
  expect(activeMenu('task')).toBe('tasks');
});

it('distinguishes completed tasks from unsettled and failed tasks', () => {
  expect(taskTone('SUCCEEDED')).toBe('good');
  expect(taskTone('UNKNOWN_TIMEOUT')).toBe('warn');
  expect(taskTone('FAILED')).toBe('err');
});
