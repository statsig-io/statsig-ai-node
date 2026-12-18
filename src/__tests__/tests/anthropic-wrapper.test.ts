import Anthropic from '@anthropic-ai/sdk';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

import { OtelSingleton } from '../../otel/singleton';
import { wrapAnthropic } from '../../wrappers/anthropic';
import { GenAICaptureOptions } from '../../wrappers/openai-configs';
import {
  expectExceptionDetails,
  expectNowhere,
  expectOnlyTheExceptionType,
} from '../shared/exception-assertions';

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

  function makeClient(
    response: () => Response,
    captureOptions?: GenAICaptureOptions,
  ): Anthropic {
    return wrapAnthropic(
      new Anthropic({
        apiKey: 'test',
        maxRetries: 0,
        fetch: async () => response(),
      }),
      { captureOptions },
    );
  }

  // The wrapper reads its own copy of the body, so with asResponse() the span
  // can end after the caller's promise resolves.
  async function waitForSpans(): Promise<ReadableSpan[]> {
    for (let i = 0; i < 50 && exporter.getFinishedSpans().length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return exporter.getFinishedSpans();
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

  function messageResponse(): Response {
    return new Response(JSON.stringify(message), {
      status: 200,
      headers: { 'content-type': 'application/json', 'request-id': 'r1' },
    });
  }

  function sseResponse(): Response {
    const events = [
      { type: 'message_start', message: { ...message, content: [] } },
      { type: 'message_stop' },
    ];
    return new Response(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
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
      const error = await call(makeClient(errorResponse)).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Anthropic.BadRequestError);

      // Unhandled-rejection detection runs on a later macrotask turn.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      expectOnlyTheExceptionType(spans[0], undefined, error as Error);
      expectNowhere(spans[0], undefined, 'bad model');
    },
  );

  it('records the error message of a failed call with capture_exception_details', async () => {
    const client = makeClient(errorResponse, {
      capture_exception_details: true,
    });

    const error = await client.messages.create(params).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Anthropic.BadRequestError);
    expect((error as Error).message).toContain('bad model');
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expectExceptionDetails(spans[0], undefined, error as Error);
  });

  it('returns the message and the raw response from withResponse()', async () => {
    const client = makeClient(messageResponse);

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

  it('gives an asResponse() caller an unread body and still records the message', async () => {
    const client = makeClient(messageResponse);

    const response = await client.messages.create(params).asResponse();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(message);
    const [span] = await waitForSpans();
    expect(span.status.code).toBe(SpanStatusCode.OK);
    expect(span.attributes['gen_ai.response.id']).toBe('msg_1');
  });

  it('gives an asResponse() caller the unread stream and ends the span', async () => {
    const client = makeClient(sseResponse);

    const response = await client.messages
      .create({ ...params, stream: true })
      .asResponse();

    expect(await response.text()).toContain('event: message_start');
    const spans = await waitForSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].status.code).toBe(SpanStatusCode.OK);
  });
});
