export type AnswerFeedback = {
  readonly correct: boolean;
  readonly lead: string;
  readonly explanation: string;
};

export function feedbackForAnswer(selected: string, correct: string, explanation: string): AnswerFeedback;
