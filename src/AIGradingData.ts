export type AIEvalGradeData = {
  sessionId?: string;
  activityId?: string;
  // Defaults to the active OTel span. Set these when grading after the call's span has ended.
  traceId?: string;
  spanId?: string;
  // Sent to Statsig exactly as given, as event metadata.
  reasoning?: string;
  metadata?: Record<string, string>;
};
