import { expect, it } from 'vitest';
import { diffReviewAcceptance } from './review-rework';

it('diffs exact acceptance keys, text and verification without treating order as a change', () => {
  const stable = { key: 'stable', text: '不变', verification: 'TEST' } as const;
  const removed = { key: 'removed', text: '移除', verification: 'DEMO' } as const;
  const revised = { key: 'revised', text: '原文', verification: 'TEST' } as const;
  const updated = { ...revised, verification: 'INSPECTION' } as const;
  const added = { key: 'added', text: '新增', verification: 'TEST' } as const;
  expect(diffReviewAcceptance([stable, removed, revised], [updated, stable, added])).toEqual([
    { key: 'added', before: null, after: added },
    { key: 'removed', before: removed, after: null },
    { key: 'revised', before: revised, after: updated },
  ]);
});
