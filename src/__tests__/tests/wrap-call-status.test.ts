import {
  Span,
  SpanContext,
  SpanStatus,
  SpanStatusCode,
  TimeInput,
  TracerProvider,
} from '@opentelemetry/api';
import * as sdkTraceBase from '@opentelemetry/sdk-trace-base';
import * as sdkTraceNode from '@opentelemetry/sdk-trace-node';

import { OtelSingleton } from '../../otel/singleton';
import { wrapOpenAI } from '../../wrappers/openai';
import { startWorkflow, wrap } from '../../wrappers/wrap-call';

// The OpenTelemetry spec makes OK a final span status, and OpenTelemetry JS
// enforces it from 2.12: once a span is OK, a later setStatus is ignored. So a
// wrapper that sets OK before its function has succeeded can't mark the span
// ERROR when the function throws (SSLABS-1163).

/**
 * Records the statuses set on each span, and when it ended, in call order.
 * That shows an early or late status with any OpenTelemetry SDK, including the
 * versions before 2.12 that let ERROR replace OK.
 */
class StatusCallRecorder {
  private readonly calls = new Map<string, string[]>();

  onStart(span: Span): void {
    const calls: string[] = [];
    this.calls.set(span.spanContext().spanId, calls);
    const setStatus = span.setStatus.bind(span);
    span.setStatus = (status: SpanStatus) => {
      calls.push(SpanStatusCode[status.code]);
      return setStatus(status);
    };
    const end = span.end.bind(span);
    span.end = (endTime?: TimeInput) => {
      calls.push('end');
      end(endTime);
    };
  }

  onEnd(): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  callsFor(spanId: string): string[] {
    return this.calls.get(spanId) ?? [];
  }
}

type FinishedSpan = { name: string; status: SpanStatus; spanId: string };

type Tracing = {
  provider: TracerProvider;
  finishedSpans: () => FinishedSpan[];
  shutdown: () => Promise<void>;
};

function tracing(
  provider: TracerProvider & { shutdown: () => Promise<void> },
  exporter: {
    getFinishedSpans: () => {
      name: string;
      status: SpanStatus;
      spanContext: () => SpanContext;
    }[];
  },
): Tracing {
  return {
    provider,
    finishedSpans: () =>
      exporter.getFinishedSpans().map((span) => ({
        name: span.name,
        status: span.status,
        spanId: span.spanContext().spanId,
      })),
    shutdown: () => provider.shutdown(),
  };
}

// Each package builds the provider from its own classes, so the two versions'
// types never meet.
const SDKS: {
  name: string;
  setUp: (recorder: StatusCallRecorder) => Tracing;
}[] = [
  {
    // The SDK's own dependency: initializeTracing builds its provider from it.
    name: "the SDK's @opentelemetry/sdk-trace-base",
    setUp: (recorder) => {
      const exporter = new sdkTraceBase.InMemorySpanExporter();
      const provider = new sdkTraceBase.BasicTracerProvider({
        spanProcessors: [
          recorder,
          new sdkTraceBase.SimpleSpanProcessor(exporter),
        ],
      });
      return tracing(provider, exporter);
    },
  },
  {
    // A customer's own provider on OpenTelemetry JS 2.12+, where OK is
    // final. package-lock.json resolves sdk-trace-node to 2.12.1.
    name: '@opentelemetry/sdk-trace-node (OK is final)',
    setUp: (recorder) => {
      const exporter = new sdkTraceNode.InMemorySpanExporter();
      const provider = new sdkTraceNode.BasicTracerProvider({
        spanProcessors: [
          recorder,
          new sdkTraceNode.SimpleSpanProcessor(exporter),
        ],
      });
      return tracing(provider, exporter);
    },
  },
];

it('tests a provider where OK is final, as in OpenTelemetry JS 2.12+', () => {
  // If this fails, @opentelemetry/sdk-trace-node resolves to a version before
  // 2.12 (run `npm ci`), and the tests below no longer cover OK being final.
  const provider = new sdkTraceNode.BasicTracerProvider();
  const span = provider.getTracer('status-test').startSpan('probe');
  span.setStatus({ code: SpanStatusCode.OK });
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
  expect((span as unknown as { status: SpanStatus }).status.code).toBe(
    SpanStatusCode.OK,
  );
});

describe.each(SDKS)('span status with $name', ({ setUp }) => {
  let recorder: StatusCallRecorder;
  let otel: Tracing;

  beforeEach(() => {
    recorder = new StatusCallRecorder();
    otel = setUp(recorder);
    OtelSingleton.__reset();
    OtelSingleton.instantiate({ tracerProvider: otel.provider });
  });

  afterEach(async () => {
    await otel.shutdown();
    OtelSingleton.__reset();
  });

  /**
   * Expects one finished span, with status `code`, and that the wrapper set
   * that status once, before it ended the span.
   */
  function expectOneSpanWithStatus(code: SpanStatusCode): void {
    const spans = otel.finishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(code);
    expect(recorder.callsFor(spans[0].spanId)).toEqual([
      SpanStatusCode[code],
      'end',
    ]);
  }

  it('ends a sync tool that throws as ERROR', () => {
    const lookup = wrap({ type: 'tool', name: 'lookup' }, () => {
      throw new Error('tool failed');
    });

    expect(() => lookup()).toThrow('tool failed');
    expectOneSpanWithStatus(SpanStatusCode.ERROR);
  });

  it('ends an async workflow that rejects as ERROR', async () => {
    const plan = wrap({ type: 'workflow', name: 'plan' }, async () => {
      throw new Error('workflow failed');
    });

    await expect(plan()).rejects.toThrow('workflow failed');
    expectOneSpanWithStatus(SpanStatusCode.ERROR);
  });

  it('ends a startWorkflow body that throws as ERROR', () => {
    expect(() =>
      startWorkflow({ name: 'turn' }, () => {
        throw new Error('body failed');
      }),
    ).toThrow('body failed');
    expectOneSpanWithStatus(SpanStatusCode.ERROR);
  });

  it('ends a startWorkflow body that rejects as ERROR', async () => {
    // Eval runs each record's task like this.
    await expect(
      startWorkflow({ name: 'turn' }, async () => {
        throw new Error('body failed');
      }),
    ).rejects.toThrow('body failed');
    expectOneSpanWithStatus(SpanStatusCode.ERROR);
  });

  it('ends a sync tool that returns as OK', () => {
    const lookup = wrap({ type: 'tool', name: 'lookup' }, () => 'found');

    expect(lookup()).toBe('found');
    expectOneSpanWithStatus(SpanStatusCode.OK);
  });

  it('ends an async workflow that resolves as OK', async () => {
    const plan = wrap({ type: 'workflow', name: 'plan' }, async () => 'done');

    await expect(plan()).resolves.toBe('done');
    expectOneSpanWithStatus(SpanStatusCode.OK);
  });

  it('ends a startWorkflow body that returns as OK', async () => {
    await expect(
      startWorkflow({ name: 'turn' }, async () => 'done'),
    ).resolves.toBe('done');
    expectOneSpanWithStatus(SpanStatusCode.OK);
  });

  describe('wrapped OpenAI calls', () => {
    function makeClient(response: Record<string, unknown>) {
      return wrapOpenAI({
        chat: { completions: { create: jest.fn() } },
        completions: { create: jest.fn() },
        embeddings: { create: jest.fn() },
        images: { generate: jest.fn() },
        moderations: {},
        responses: { create: jest.fn(async (_params: unknown) => response) },
      });
    }

    it('ends a call whose response attributes cannot be recorded as ERROR', async () => {
      // `output` should be a list; reading its finish reasons throws.
      const client = makeClient({
        id: 'resp_1',
        model: 'gpt-test',
        output: 'not a list',
      });

      await expect(
        client.responses.create({ model: 'gpt-test', input: 'hi' }),
      ).rejects.toThrow(TypeError);
      expectOneSpanWithStatus(SpanStatusCode.ERROR);
    });

    it('ends a call that succeeds as OK', async () => {
      const client = makeClient({
        id: 'resp_1',
        model: 'gpt-test',
        output: [],
      });

      await expect(
        client.responses.create({ model: 'gpt-test', input: 'hi' }),
      ).resolves.toMatchObject({ id: 'resp_1' });
      expectOneSpanWithStatus(SpanStatusCode.OK);
    });
  });
});
