import { AttributeValue } from '@opentelemetry/api';

interface ChatLike {
  completions: any;
}

export interface OpenAILike {
  chat: ChatLike;
  embeddings: any;
  moderations: any;
  responses?: any;
  completions?: any;
  images?: any;
}

export interface GenAICaptureOptions {
  capture_all?: boolean;
  capture_input_messages?: boolean;
  capture_output_messages?: boolean;
  capture_system_instructions?: boolean;
  capture_tool_definitions?: boolean;
  /**
   * Whether a failed call's span records the exception's message and stack
   * trace: as the status message, in the span's `exception` event, and as
   * `exception.message` and `span.status_message` on its `statsig::gen_ai`
   * event. Otherwise it records only `exception.type`. A provider's error
   * message can quote the request, so this is off unless you set it or
   * `capture_all`.
   */
  capture_exception_details?: boolean;
}

export interface StatsigOpenAIProxyConfig {
  customAttributes?: Record<string, AttributeValue>;

  captureOptions?: GenAICaptureOptions;

  maxJSONChars?: number; // default to 40,000
}

export function isOpenAILike(obj: any): obj is OpenAILike {
  return !!(
    obj &&
    typeof obj === 'object' &&
    'chat' in obj &&
    typeof obj.chat === 'object' &&
    'completions' in obj.chat &&
    typeof obj.chat.completions === 'object' &&
    'create' in obj.chat.completions
  );
}
