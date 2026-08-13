export const SUBMISSION_FAILURE_STAGES = [
	"input_validation",
	"answer_validation",
	"citation_reference",
	"citation_quote_mismatch",
	"unexpected_internal",
] as const;

export type SubmissionFailureStage = typeof SUBMISSION_FAILURE_STAGES[number];
