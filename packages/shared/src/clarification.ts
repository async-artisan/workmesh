export const CLARIFICATION_TEXT_MAX_LENGTH = 4000;
export const CLARIFICATION_DECISIONS = ['CONFIRM', 'DEFER'] as const;
export type ClarificationDecision = (typeof CLARIFICATION_DECISIONS)[number];

export type ClarificationProposal = {
  claimId: string;
  expectedTaskVersion: number;
  expectedTaskGeneration: number;
  question: string;
  blocksTask: boolean;
  snapshotId?: string | null;
  dependsOnTaskId?: string | null;
};

export type ClarificationAnswer = {
  expectedVersion: number;
  expectedTaskVersion: number;
  decision: ClarificationDecision;
  body: string;
};

type ClarificationActor = { kind: string; userId: string; label: string };

export type ClarificationResponseView = {
  id: string;
  version: number;
  decision: ClarificationDecision;
  body: string;
  author: ClarificationActor;
  createdAt: string;
};

export type ClarificationView = {
  id: string;
  version: number;
  taskGeneration: number;
  requirementGeneration: number;
  question: string;
  blocksTask: boolean;
  status: 'OPEN' | 'DEFERRED' | 'CONFIRMED';
  snapshotId: string | null;
  dependsOnTaskId: string | null;
  author: ClarificationActor;
  createdAt: string;
  latestResponse: ClarificationResponseView | null;
};

export type ClarificationPage = {
  task: { version: number; generation: number; workStatus: string };
  canRespond: boolean;
  items: ClarificationView[];
  nextCursor: string | null;
};

export type ClarificationResponsePage = {
  items: ClarificationResponseView[];
  nextBeforeVersion: number | null;
};

export type ClarificationMutationResult = {
  clarificationId: string;
  responseId: string | null;
  version: number;
  taskVersion: number;
  taskGeneration: number;
  taskWorkStatus: string;
  restoration:
    'UNCHANGED' | 'RESUMED' | 'PENDING' | 'OTHER_BLOCK' | 'BASELINE_STALE' | 'DEPENDENCIES';
  replayed: boolean;
};
