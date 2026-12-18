import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

import { StatsigAI } from '../..';
import { startGenAISpan } from '../../wrappers/gen-ai-span';
import { GenAICaptureOptions } from '../../wrappers/openai-configs';
import { SpanTelemetry } from '../../wrappers/span-telemetry';
import {
  exceptionEvent,
  expectExceptionDetails,
  expectNowhere,
  expectOnlyTheExceptionType,
} from '../shared/exception-assertions';

describe('SpanTelemetry exceptions', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let logEvent: jest.Mock;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    logEvent = jest.fn();
    jest.spyOn(StatsigAI, 'hasShared').mockReturnValue(true);
    jest
      .spyOn(StatsigAI, 'shared')
      .mockReturnValue({ getStatsig: () => ({ logEvent }) } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function userError(): Error {
    return new Error('could not answer "my card is 4111 1111"');
  }

  function telemetry(captureExceptionDetails?: boolean): SpanTelemetry {
    const span = provider.getTracer('test').startSpan('chat gpt-test');
    return captureExceptionDetails === undefined
      ? new SpanTelemetry(span)
      : new SpanTelemetry(span, undefined, captureExceptionDetails);
  }

  // Ends the span and returns it. The span is the only record: nothing is
  // logged through the Statsig SDK.
  function finish(t: SpanTelemetry): { span: ReadableSpan } {
    t.end();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(logEvent).not.toHaveBeenCalled();
    exporter.reset();
    return { span: spans[0] };
  }

  it('records only the exception type by default', () => {
    const error = userError();
    const t = telemetry();

    t.fail(error);

    const { span } = finish(t);
    expectOnlyTheExceptionType(span, error);
  });

  it('records only the exception type when captureExceptionDetails is false', () => {
    const error = userError();
    const t = telemetry(false);

    t.fail(error);

    const { span } = finish(t);
    expectOnlyTheExceptionType(span, error);
  });

  it('records the message and stack trace with captureExceptionDetails', () => {
    const error = userError();
    const t = telemetry(true);

    t.fail(error);

    const { span } = finish(t);
    expectExceptionDetails(span, error);
  });

  it('records only the type from recordException without fail, by default', () => {
    const error = userError();
    const t = telemetry();

    t.recordException(error);

    const { span } = finish(t);
    expect(exceptionEvent(span)?.attributes).toEqual({
      'exception.type': 'Error',
    });
    expectNowhere(span, error.message);
  });

  it('names the type the way span.recordException does', () => {
    class QuotaError extends Error {
      name = 'QuotaError';
      code = 'insufficient_quota';
    }
    for (const error of [
      new TypeError('bad input'),
      new QuotaError('over quota'),
      Object.assign(new Error('closed'), { code: 'ECONNRESET' }),
    ]) {
      const withType = telemetry();
      withType.fail(error);
      const typeOnly = finish(withType);
      const withDetails = telemetry(true);
      withDetails.fail(error);
      const details = finish(withDetails);

      expect(
        exceptionEvent(typeOnly.span)?.attributes?.['exception.type'],
      ).toBe(exceptionEvent(details.span)?.attributes?.['exception.type']);
    }
  });

  it('records only the type of a thrown string by default', () => {
    const t = telemetry();

    t.fail('card 4111 declined');

    const { span } = finish(t);
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(exceptionEvent(span)?.attributes).toEqual({
      'exception.type': 'String',
    });
    expectNowhere(span, 'card 4111 declined');
  });

  it('records a thrown string with captureExceptionDetails', () => {
    const t = telemetry(true);

    t.fail('card 4111 declined');

    const { span } = finish(t);
    expect(span.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'card 4111 declined',
    });
    expect(exceptionEvent(span)?.attributes).toEqual({
      'exception.message': 'card 4111 declined',
    });
  });

  it('marks the span failed for fail(null) without an exception event, by default', () => {
    const t = telemetry();

    t.fail(null);

    const { span } = finish(t);
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(exceptionEvent(span)).toBeUndefined();
  });

  describe('model call spans', () => {
    it.each<[string, GenAICaptureOptions, boolean]>([
      ['no capture options', {}, false],
      [
        'the four message options',
        {
          capture_input_messages: true,
          capture_output_messages: true,
          capture_system_instructions: true,
          capture_tool_definitions: true,
        },
        false,
      ],
      [
        'capture_exception_details: false',
        { capture_exception_details: false },
        false,
      ],
      ['capture_exception_details', { capture_exception_details: true }, true],
      ['capture_all', { capture_all: true }, true],
    ])('with %s', (_name, captureOptions, recordsDetails) => {
      const error = userError();
      const t = startGenAISpan(
        provider.getTracer('test'),
        'chat gpt-test',
        { 'gen_ai.operation.name': 'chat' },
        undefined,
        40_000,
        captureOptions,
      );

      t.fail(error);

      const { span } = finish(t);
      if (recordsDetails) {
        expectExceptionDetails(span, error);
      } else {
        expectOnlyTheExceptionType(span, error);
      }
    });
  });
});
