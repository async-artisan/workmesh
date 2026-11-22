import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { ReviewRework } from './ReviewRework';
import { envelope, mockFetch } from '../test-utils';

it('shows only the bound previous-round request, current reply and changed acceptance', async () => {
  mockFetch(() => ({
    status: 200,
    body: envelope({
      reviewId: 'current',
      subjectDigest: 'current-digest',
      previousReviewId: 'previous',
      previousGeneration: 1,
      currentGeneration: 2,
      requests: [{ slotKey: 'qa', comment: '保留原订单' }],
      responses: [{ id: 'reply', title: '订单', excerpt: '已调整重试策略' }],
      moreResponses: false,
      unresolvedCount: 1,
      changedArtifactKinds: ['DESIGN'],
      acceptanceChanges: [
        {
          key: 'order-retry',
          before: { text: '订单可重试', verification: 'DEMO' },
          after: { text: '重试时不得创建新订单', verification: 'TEST' },
        },
      ],
    }),
  }));
  render(
    <MemoryRouter>
      <ReviewRework
        reviewId="current"
        projectId="project"
        subjectDigest="current-digest"
        refreshKey={0}
      />
    </MemoryRouter>,
  );
  const card = within(await screen.findByRole('region', { name: '本轮返修对照' }));
  expect(card.getByRole('link', { name: '打开上一轮评审' })).toHaveAttribute(
    'href',
    '/reviews/previous?projectId=project',
  );
  expect(card.getByText(/保留原订单/)).toBeInTheDocument();
  expect(card.getByText(/已调整重试策略/)).toBeInTheDocument();
  expect(card.getByText(/重试时不得创建新订单.*待复验/)).toBeInTheDocument();
  expect(card.getByText(/上一轮签字不适用于本轮/)).toBeInTheDocument();
});
