import Anthropic from '@anthropic-ai/sdk';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

import { OtelSingleton } from '../../otel/singleton';
import { wrapAnthropic } from '../../wrappers/anthropic';

describe('wrapAnthropic', () => {
  const params = {
    model: 'claude-test',
    max_tokens: 64,
    messages: [{ role: 'user' as const, content: 'hi' }],
  };
  let exporter: InMemorySpanExporter;
  let unhandled: unknown[];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeAll(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    OtelSingleton.__reset();
    OtelSingleton.instantiate({
      tracerProvider: new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      }),
    });
    unhandled = [];
    process.on('unhandledRejection', listener);
  });

  afterEach(() => {
    process.removeListener('unhandledRejection', listener);
    OtelSingleton.__reset();
  });

  function makeClient(response: () => Response): Anthropic {
    return wrapAnthropic(
      new Anthropic({
        apiKey: 'test',
        maxRetries: 0,
        fetch: async () => response(),
      }),
    );
  }

  function errorResponse(): Response {
    return new Response(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'bad model' },
      }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  }

  it.each([
    [
      'withResponse()',
      (client: Anthropic) => client.messages.create(params).withResponse(),
    ],
    [
      'asResponse()',
      (client: Anthropic) => client.messages.create(params).asResponse(),
    ],
    ['a direct await', (client: Anthropic) => client.messages.create(params)],
  ])(
    'gives a failed call to a caller using %s and leaves no unhandled rejection',
    async (_name, call) => {
      await expect(call(makeClient(errorResponse))).rejects.toBeInstanceOf(
        Anthropic.BadRequestError,
      );

      // Unhandled-rejection detection runs on a later macrotask turn.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      expect(spans[0].status.code).toBe(SpanStatusCode.ERROR);
      expect(spans[0].status.message).toContain('bad model');
    },
  );

  it('returns the message and the raw response from withResponse()', async () => {
    const message = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text: 'Hello.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 2 },
    };
    const client = makeClient(
      () =>
        new Response(JSON.stringify(message), {
          status: 200,
          headers: { 'content-type': 'application/json', 'request-id': 'r1' },
        }),
    );

    const { data, response, request_id } = await client.messages
      .create(params)
      .withResponse();

    expect(data).toMatchObject({ id: 'msg_1' });
    expect(response.status).toBe(200);
    expect(request_id).toBe('r1');
    const [span] = exporter.getFinishedSpans();
    expect(span.status.code).toBe(SpanStatusCode.OK);
    expect(span.attributes['gen_ai.response.id']).toBe('msg_1');
  });
});
