import {
  AttributeValue,
  context,
  Span,
  SpanStatusCode,
} from '@opentelemetry/api';
import { StatsigUser } from '@statsig/statsig-node-core';
import { SpanTelemetry } from './span-telemetry';
import {
  STATSIG_ATTR_GEN_AI_SPAN_TYPE,
  STATSIG_ATTR_SPAN_LLM_ROOT,
  STATSIG_ATTR_SPAN_TYPE,
  STATSIG_CTX_KEY_LLM_ROOT,
  STATSIG_SPAN_LLM_ROOT_VALUE,
  StatsigGenAISpanType,
  StatsigSpanType,
} from '../otel/conventions';
import { getEnvironmentSpanAttrsFromContext } from '../otel/environment-context';
import {
  getPromptSpanAttrsFromContext,
  setWorkflowInputCaptureToContext,
  WorkflowInputCapture,
} from '../otel/prompt-context';
import { OtelSingleton } from '../otel/singleton';
import {
  getStatsigSpanAttrsFromContext,
  setStatsigContextToContext,
  setStatsigSpanAttrsFromContext,
} from '../otel/statsig-context';
import {
  getUserSpanAttrsFromContext,
  setUserSpanAttrsFromContext,
} from '../otel/user-context';

type ToolInput = {
  type: 'tool';
  name: string;
  toolType?: string;
};

type NamedInput = {
  type: 'workflow';
  name: string;
  /**
   * Whether the span records the template variables of a prompt rendered
   * inside it as `statsig.llm.prompt_template_variables`. The variables
   * usually hold end-user input, so when this is unset they follow input
   * capture: the span records them only if a wrapped model call inside it has
   * `capture_all` or `capture_input_messages` on. `true` or `false` overrides
   * that.
   */
  captureTemplateVariables?: boolean;
};

type WrapCallInput = (NamedInput | ToolInput) & {
  attributes?: Record<string, AttributeValue>;
  user?: StatsigUser;
  activityID?: string;
  /**
   * Whether the span records the message and stack trace of an exception the
   * wrapped function throws or rejects with: as the status message and in the
   * span's `exception` event. Exception messages can hold end-user input or
   * identifiers, so by default the span records only `exception.type`.
   */
  captureExceptionDetails?: boolean;
};

const NAME_PREFIX = 'gen_ai.';
const OpNameByType: Record<WrapCallInput['type'], string> = {
  workflow: 'invoke_workflow',
  tool: 'execute_tool',
} as const;

export function wrap<TFun extends (...args: any[]) => any>(
  input: WrapCallInput,
  fn: TFun,
): TFun {
  const tracer = OtelSingleton.getTracerProvider().getTracer('wrap-call');

  function wrappedFunction(...args: Parameters<TFun>): ReturnType<TFun> {
    const opName = OpNameByType[input.type];
    let ctx = context.active();

    if (input.user || input.activityID) {
      ctx = setStatsigContextToContext(ctx, {
        user: input.user,
        activityID: input.activityID,
      });
    }
    // The workflow span stands for the whole turn, so the LLM calls it makes
    // aren't marked `statsig.span.llm_root`.
    let inputCapture: WorkflowInputCapture | undefined;
    if (input.type === 'workflow') {
      ctx = ctx.setValue(STATSIG_CTX_KEY_LLM_ROOT, opName);
      [ctx, inputCapture] = setWorkflowInputCaptureToContext(ctx);
    }

    const result = tracer.startActiveSpan(opName, {}, ctx, (span) => {
      const telemetry = new SpanTelemetry(
        span,
        undefined,
        input.captureExceptionDetails === true,
      );
      // A workflow usually renders its prompt after the span starts, so the
      // template variables are read again just before the span ends. Unless
      // captureTemplateVariables is set, they're recorded only if a model call
      // inside the span captured its input. Tool spans never record them.
      const spanCtx = context.active();
      const getPromptAttrs = () =>
        getPromptSpanAttrsFromContext(spanCtx, {
          includeTemplateVariables:
            input.type === 'workflow' &&
            (input.captureTemplateVariables ?? inputCapture?.captured === true),
        });
      const end = () => {
        telemetry.setAttributes(getPromptAttrs());
        telemetry.end();
      };
      const fail = (e: unknown) => {
        telemetry.fail(e);
        end();
      };
      try {
        telemetry.setAttributes(input.attributes || {});
        telemetry.setAttributes({
          [STATSIG_ATTR_SPAN_TYPE]: StatsigSpanType.gen_ai,
        });

        const contextAttributes = {
          ...getUserSpanAttrsFromContext(context.active()),
          ...getStatsigSpanAttrsFromContext(context.active()),
          ...getEnvironmentSpanAttrsFromContext(context.active()),
          ...getPromptAttrs(),
        };
        telemetry.setAttributes(contextAttributes);
        telemetry.setAttributes(getAttributesForInputType(input));

        // OK is set only once `fn` has succeeded, and before the span ends.
        // OpenTelemetry treats OK as final (OpenTelemetry JS from 2.12), so an
        // earlier OK would hide the ERROR that `fail` sets.
        const result = fn(...args);
        if (isThenable(result)) {
          return result
            .then((res) => {
              telemetry.setStatus({ code: SpanStatusCode.OK });
              end();
              return res;
            })
            .catch((e: unknown) => {
              fail(e);
              throw e;
            }) as ReturnType<TFun>;
        }
        telemetry.setStatus({ code: SpanStatusCode.OK });
        end();
        return result;
      } catch (e) {
        fail(e);
        throw e;
      }
    });
    return result;
  }

  return wrappedFunction as TFun;
}

export function startWorkflow<R>(
  args: {
    name: string;
    user?: StatsigUser;
    attributes?: Record<string, unknown>;
    captureTemplateVariables?: boolean;
    captureExceptionDetails?: boolean;
  },
  fn: () => R,
): R {
  return wrap(
    {
      type: 'workflow',
      name: args.name,
      user: args.user,
      captureTemplateVariables: args.captureTemplateVariables,
      captureExceptionDetails: args.captureExceptionDetails,
      attributes: {
        ...args.attributes,
        [STATSIG_ATTR_SPAN_LLM_ROOT]: STATSIG_SPAN_LLM_ROOT_VALUE,
      },
    },
    fn,
  )();
}

function getAttributesForInputType(
  input: WrapCallInput,
): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {};

  if ('name' in input) {
    attributes['statsig.' + NAME_PREFIX + input.type + '.name'] = input.name;
    if (input.type === 'tool' && input.toolType) {
      attributes[NAME_PREFIX + 'tool.type'] = input.toolType;
    }
  }

  switch (input.type) {
    case 'tool':
      attributes[STATSIG_ATTR_GEN_AI_SPAN_TYPE] = StatsigGenAISpanType.tool;
      break;
    case 'workflow':
      attributes[STATSIG_ATTR_GEN_AI_SPAN_TYPE] = StatsigGenAISpanType.workflow;
      break;
  }

  return attributes;
}

export interface Thenable<T = any> {
  then: (
    onfulfilled?: (value: T) => any,
    onrejected?: (reason: any) => any,
  ) => any;
}

export function isThenable<T = any>(value: unknown): value is Thenable<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as any).then === 'function'
  );
}
