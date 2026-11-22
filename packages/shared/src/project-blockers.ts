export type ProjectBlocker = {
  taskId: string;
  requirement: { code: string; title: string };
  step: string;
  responsibleUser: string;
  reason:
    | 'CLARIFICATION_PENDING'
    | 'CLARIFICATION_CONFIRMED'
    | 'REVIEW_PENDING'
    | 'REVIEW_UNAVAILABLE'
    | 'REJECTED'
    | 'BLOCKED'
    | 'PAUSED';
  targetId: string | null;
  since: string | null;
  waitingSlots: Array<{ key: string; assignee: string | null; role: string | null }>;
  downstream: { total: number; examples: Array<{ taskId: string; step: string }> } | null;
};

export type ProjectBlockerPage = {
  projectId: string;
  items: ProjectBlocker[];
  checkedAt: string;
  nextCursor: string | null;
};
