import { context as otelContext, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Eval, EvalResultRecord, EvalResult } from '../../evals/Eval';
import { statsigDataset } from '../../evals/StatsigDataset';
import {
  STATSIG_ATTR_ENVIRONMENT,
  STATSIG_ATTR_EVAL_NAME,
  STATSIG_ATTR_EVAL_RECORD_INDEX,
  STATSIG_ATTR_EVAL_RUN_NAME,
  STATSIG_ATTR_EVAL_SCORER_NAME,
  STATSIG_ATTR_GEN_AI_SPAN_TYPE,
  STATSIG_ATTR_SPAN_TYPE,
  StatsigGenAISpanType,
  StatsigSpanType,
} from '../../otel/conventions';
import { OtelSingleton } from '../../otel/singleton';
import { Prompt } from '../../prompts/Prompt';
import { PromptVersion } from '../../prompts/PromptVersion';
import { wrapOpenAI } from '../../wrappers/openai';
import { wrap } from '../../wrappers/wrap-call';
import { EvalHooks } from '../../evals/EvalHooks';
import { EvalParameters } from '../../evals/EvalParameters';
import { ScorerFunctionArgs, ScoreWithMetadata } from '../../evals/EvalScorer';
import { StatsigUser } from '@statsig/statsig-node-core';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { expectExceptionDetails } from '../shared/exception-assertions';

describe('Eval', () => {
  const ORIGINAL_API_KEY = process.env.STATSIG_API_KEY;
  const originalFetch = global.fetch as any;
  let fetchMock: jest.Mock;

  beforeAll(() => {
    fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ ok: true }),
    }));
    (global as any).fetch = fetchMock;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  beforeEach(() => {
    process.env.STATSIG_API_KEY = 'test-console-api-key';
    (global.fetch as jest.Mock).mockClear();
    jest.clearAllMocks();
  });

  afterAll(() => {
    process.env.STATSIG_API_KEY = ORIGINAL_API_KEY;
    (global as any).fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('tags spans from tasks and scorers with statsig.environment=eval', async () => {
    const contextManager = new AsyncLocalStorageContextManager().enable();
    otelContext.setGlobalContextManager(contextManager);
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    OtelSingleton.__reset();
    OtelSingleton.instantiate({ tracerProvider: provider });

    try {
      await Eval('environment task', {
        data: [{ input: 'Foo' }],
        task: wrap(
          { type: 'tool', name: 'task-tool' },
          async (input: string) => {
            await Promise.resolve();
            return input;
          },
        ),
        scorer: wrap({ type: 'tool', name: 'scorer-tool' }, () => 1),
      });
      wrap({ type: 'tool', name: 'outside-tool' }, () => 'done')();

      const environmentByTool = Object.fromEntries(
        exporter
          .getFinishedSpans()
          .filter((span) => span.attributes['statsig.gen_ai.tool.name'])
          .map((span) => [
            span.attributes['statsig.gen_ai.tool.name'],
            span.attributes[STATSIG_ATTR_ENVIRONMENT],
          ]),
      );
      expect(environmentByTool).toEqual({
        'task-tool': 'eval',
        'scorer-tool': 'eval',
        'outside-tool': undefined,
      });
    } finally {
      await provider.shutdown();
      OtelSingleton.__reset();
      otelContext.disable();
      contextManager.disable();
    }
  });

  describe('record traces', () => {
    let contextManager: AsyncLocalStorageContextManager;
    let exporter: InMemorySpanExporter;
    let provider: BasicTracerProvider;

    beforeEach(() => {
      contextManager = new AsyncLocalStorageContextManager().enable();
      otelContext.setGlobalContextManager(contextManager);
      exporter = new InMemorySpanExporter();
      // Exports only on flush, so finished spans show that Eval() flushed.
      provider = new BasicTracerProvider({
        spanProcessors: [
          new BatchSpanProcessor(exporter, { scheduledDelayMillis: 60_000 }),
        ],
      });
      OtelSingleton.__reset();
      OtelSingleton.instantiate({ tracerProvider: provider });
    });

    afterEach(async () => {
      await provider.shutdown();
      OtelSingleton.__reset();
      otelContext.disable();
      contextManager.disable();
    });

    test('gives each record its own trace with its LLM calls under the record span', async () => {
      const openai = wrapOpenAI({
        chat: {
          completions: {
            create: jest.fn(
              async (params: {
                model: string;
                messages: { role: string; content: string }[];
              }) => ({
                id: 'chatcmpl_1',
                model: params.model,
                choices: [
                  {
                    index: 0,
                    message: {
                      role: 'assistant',
                      content: 'Hello ' + params.messages[0].content,
                    },
                    finish_reason: 'stop',
                  },
                ],
              }),
            ),
          },
        },
        completions: { create: jest.fn() },
        embeddings: { create: jest.fn() },
        images: { generate: jest.fn() },
        moderations: {},
        responses: { create: jest.fn() },
      });

      let outerTraceID = '';
      const { results } = await provider
        .getTracer('test')
        .startActiveSpan('outer', async (outer) => {
          outerTraceID = outer.spanContext().traceId;
          try {
            return await Eval('greeting', {
              data: [{ input: 'Foo' }, { input: 'Bar' }, { input: 'Baz' }],
              task: async (input: string) => {
                const completion = await openai.chat.completions.create({
                  model: 'gpt-test',
                  messages: [{ role: 'user', content: input }],
                });
                return completion.choices[0].message.content;
              },
              scorer: ({ output }) => output === 'Hello Foo',
              evalRunName: 'run-traces',
            });
          } finally {
            outer.end();
          }
        });

      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(9);

      const traceIDs = new Set(results.map((result) => result.traceID));
      expect(traceIDs.size).toBe(3);
      expect(traceIDs.has(outerTraceID)).toBe(false);

      const [, req] = fetchMock.mock.calls[0];
      const body = JSON.parse(req?.body as string);

      results.forEach((result, index) => {
        expect(body.results[index]).toMatchObject({
          input: result.input,
          traceID: result.traceID,
          spanID: result.spanID,
        });

        const recordSpan = spans.find(
          (span) => span.spanContext().spanId === result.spanID,
        );
        expect(recordSpan?.spanContext().traceId).toBe(result.traceID);
        expect(recordSpan?.parentSpanContext).toBeUndefined();
        expect(recordSpan?.attributes).toMatchObject({
          [STATSIG_ATTR_SPAN_TYPE]: StatsigSpanType.gen_ai,
          [STATSIG_ATTR_GEN_AI_SPAN_TYPE]: StatsigGenAISpanType.workflow,
          [STATSIG_ATTR_ENVIRONMENT]: 'eval',
          [STATSIG_ATTR_EVAL_NAME]: 'greeting',
          [STATSIG_ATTR_EVAL_RUN_NAME]: 'run-traces',
          [STATSIG_ATTR_EVAL_RECORD_INDEX]: index,
        });

        const children = spans.filter(
          (span) => span.parentSpanContext?.spanId === result.spanID,
        );
        expect(
          children.map((span) => [
            span.name,
            span.attributes[STATSIG_ATTR_EVAL_SCORER_NAME],
          ]),
        ).toEqual(
          expect.arrayContaining([
            ['chat gpt-test', undefined],
            ['invoke_workflow', 'Grader'],
          ]),
        );
        expect(children).toHaveLength(2);
      });
    });

    test('marks the record span as failed when the task throws', async () => {
      const error = new Error('Task failed');
      const { results } = await Eval('failing', {
        data: [{ input: 'Boom' }],
        task: (): string => {
          throw error;
        },
        scorer: () => 1,
      });

      const [result] = results;
      expect(result).toMatchObject({
        error: true,
        traceID: expect.any(String),
        spanID: expect.any(String),
      });
      const recordSpan = exporter
        .getFinishedSpans()
        .find((span) => span.spanContext().spanId === result.spanID);
      expect(recordSpan?.status).toEqual({
        code: SpanStatusCode.ERROR,
        message: 'Task failed',
      });
      // Record spans keep the exception's message and stack trace.
      expectExceptionDetails(recordSpan!, error);
    });

    test('keeps the template variables on record and scorer spans', async () => {
      const values: Record<string, unknown> = {
        name: 'v3',
        prompts: [{ role: 'user', content: 'Answer: {{input}}' }],
      };
      const version = new PromptVersion(
        {
          name: 'prompt_config:version-3',
          getValue: (key: string, fallback: unknown) => values[key] ?? fallback,
        } as never,
        true,
      );
      const prompt = new Prompt(
        new StatsigUser({ userID: 'user-1' }),
        'support_agent',
        version,
        [],
      );

      const { results } = await prompt.withLive((live) =>
        Eval('template-variables', {
          data: [{ input: 'Hi' }],
          task: (input: string) => {
            live.getPromptMessages({ input });
            return input;
          },
          scorer: () => 1,
        }),
      );

      const [result] = results;
      const spans = exporter.getFinishedSpans();
      const recordSpan = spans.find(
        (span) => span.spanContext().spanId === result.spanID,
      );
      const scorerSpan = spans.find(
        (span) =>
          span.parentSpanContext?.spanId === result.spanID &&
          span.attributes[STATSIG_ATTR_EVAL_SCORER_NAME] === 'Grader',
      );
      const variables = JSON.stringify({ input: 'Hi' });
      expect(
        recordSpan?.attributes['statsig.llm.prompt_template_variables'],
      ).toBe(variables);
      expect(
        scorerSpan?.attributes['statsig.llm.prompt_template_variables'],
      ).toBe(variables);
    });
  });

  test('evaluates data and sends results to Statsig', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-123',
    });

    const { results, metadata } = evalResult;

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: { Grader: 1 },
    });

    expect(metadata.error).toBe(false);

    const fetchMock = global.fetch as jest.Mock;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    expect(req?.method).toBe('POST');
    expect(req?.headers).toMatchObject({
      'Content-Type': 'application/json',
      'STATSIG-API-KEY': 'test-console-api-key',
    });

    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-123');
    expect(body).not.toHaveProperty('dataset');
    expect(Array.isArray(body.results)).toBe(true);
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
    // Tracing isn't initialized, so records have no trace.
    expect(body.results[0]).not.toHaveProperty('traceID');
    expect(body.results[0]).not.toHaveProperty('spanID');
  });

  test('marks record as error when task throws and still sends', async () => {
    const dataset = [{ input: 'Boom', expected: 'Anything' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => {
        if (input === 'Boom') {
          throw new Error('Task failed');
        }
        return 'Hello ' + input;
      },
      scorer: { Grader: () => 0 },
      evalRunName: 'run-errors',
    });

    const { results, metadata } = evalResult;

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      input: 'Boom',
      expected: 'Anything',
      output: '[Error]',
      scores: {
        Grader: 0,
      },
      error: true,
    });
    expect(metadata.error).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-errors');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[0].error).toBe(true);
  });

  test('throws when STATSIG_API_KEY is missing', async () => {
    delete process.env.STATSIG_API_KEY;
    await expect(
      Eval('test task', {
        data: () => [{ input: 'x', expected: 'Hi x' }],
        task: (input: string) => 'Hello ' + input,
        scorer: {
          Grader: ({ output, expected }) => output === (expected as any),
        },
      }),
    ).rejects.toThrow(/Missing Statsig Console API key/);
  });

  test('throws when data is not a valid type', async () => {
    await expect(
      Eval('test task', {
        // @ts-expect-error - data is not a valid type
        data: 'not an array',
        task: (input: string) => 'Hello ' + input,
        scorer: {
          Grader: ({ output }) => output === 'Hello Foo',
        },
      }),
    ).rejects.toThrow(/Invalid type provided to data parameter/);
  });

  test('handles data provided as a Promise', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: Promise.resolve(dataset),
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-promise',
    });

    const { results, metadata } = evalResult;

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: { Grader: 1 },
    });

    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-promise');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
  });

  test('handles data provided as an async function', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: async () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-async-data',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: { Grader: 1 },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-async-data');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
  });

  test('handles async task function', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: async (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-async-task',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: { Grader: 1 },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-async-task');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
  });

  test('handles data without expected field', async () => {
    const dataset = [{ input: 'Foo' }, { input: 'Bar' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: async (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output }) => output === 'Hello Foo',
      },
      evalRunName: 'run-no-expected',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      output: 'Hello Foo',
      scores: { Grader: 1 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      output: 'Hello Bar',
      scores: { Grader: 0 },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-no-expected');
    expect(body.results[0].scores).toEqual({ Grader: { score: 1 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 0 } });
  });

  test('handles scorer that accesses missing expected field gracefully', async () => {
    const dataset = [{ input: 'Foo' }, { input: 'Bar' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: async (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }: any) => {
          return expected.toLowerCase() === output;
        },
      },
      evalRunName: 'run-missing-expected',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);

    expect(results[0]).toMatchObject({
      input: 'Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      output: 'Hello Bar',
      scores: { Grader: 0 },
    });

    expect(metadata.error).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(
      "[Statsig] Scorer 'Grader' failed:",
      'Foo',
      expect.any(TypeError),
    );
    expect(console.warn).toHaveBeenCalledWith(
      "[Statsig] Scorer 'Grader' failed:",
      'Bar',
      expect.any(TypeError),
    );
  });

  test('handles parameters in async task function', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar param' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: async (input: string, hooks: EvalHooks<EvalParameters>) =>
        'Hello ' + input + ' ' + hooks.parameters.name,
      scorer: {
        Grader: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-async-task',
      parameters: {
        name: z.string().default('param'),
      },
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo param',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar param',
      output: 'Hello Bar param',
      scores: { Grader: 1 },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-async-task');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
  });

  test('handles async scorer function', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hi Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: async ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-async-scorer',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hi Foo',
      output: 'Hello Foo',
      scores: { Grader: 0 },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: { Grader: 1 },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-async-scorer');
    expect(body.results[0].scores).toEqual({ Grader: { score: 0 } });
    expect(body.results[1].scores).toEqual({ Grader: { score: 1 } });
  });

  test('handles multiple named scorers', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hello Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
      { input: 'Baz', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        correctness: ({ output, expected }) => output === (expected as any),
        startsWithHello: ({ output }) => (output as string).startsWith('Hello'),
        lengthCheck: ({ output }) => (output as string).length > 5,
      },
      evalRunName: 'run-multiple-scorers',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(3);

    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hello Foo',
      output: 'Hello Foo',
      scores: {
        correctness: 1,
        startsWithHello: 1,
        lengthCheck: 1,
      },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: {
        correctness: 1,
        startsWithHello: 1,
        lengthCheck: 1,
      },
    });
    expect(results[2]).toMatchObject({
      input: 'Baz',
      expected: 'Hello Bar',
      output: 'Hello Baz',
      scores: {
        correctness: 0,
        startsWithHello: 1,
        lengthCheck: 1,
      },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-multiple-scorers');
    expect(body.results[0].scores).toEqual({
      correctness: { score: 1 },
      startsWithHello: { score: 1 },
      lengthCheck: { score: 1 },
    });
    expect(body.results[1].scores).toEqual({
      correctness: { score: 1 },
      startsWithHello: { score: 1 },
      lengthCheck: { score: 1 },
    });
    expect(body.results[2].scores).toEqual({
      correctness: { score: 0 },
      startsWithHello: { score: 1 },
      lengthCheck: { score: 1 },
    });
  });

  test('handle category support', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hello Foo', category: 'category1' },
      { input: 'Bar', expected: 'Hello Bar', category: 'category1' },
      { input: 'Baz', expected: 'Hello Bar', category: 'category2' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        correctness: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-category-support',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(3);

    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hello Foo',
      output: 'Hello Foo',
      scores: {
        correctness: 1,
      },
      category: 'category1',
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: {
        correctness: 1,
      },
      category: 'category1',
    });
    expect(results[2]).toMatchObject({
      input: 'Baz',
      expected: 'Hello Bar',
      output: 'Hello Baz',
      scores: {
        correctness: 0,
      },
      category: 'category2',
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-category-support');
    expect(body.results[0].scores).toEqual({ correctness: { score: 1 } });
    expect(body.results[1].scores).toEqual({ correctness: { score: 1 } });
    expect(body.results[2].scores).toEqual({ correctness: { score: 0 } });
  });

  test('handles scorer failure in multiple scorers gracefully', async () => {
    const dataset = [{ input: 'Test', expected: 'Hello Test' }];
    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        goodScorer: ({ output, expected }) => output === (expected as any),
        failingScorer: () => {
          throw new Error('Scorer failed');
        },
        anotherGoodScorer: () => true,
      },
      evalRunName: 'run-scorer-failure',
    });
    const { results, metadata } = evalResult;
    expect(results).toHaveLength(1);
    // The failing scorer should have score '0', but others should work
    expect(results[0]).toMatchObject({
      input: 'Test',
      expected: 'Hello Test',
      output: 'Hello Test',
      scores: {
        goodScorer: 1,
        failingScorer: 0,
        anotherGoodScorer: 1,
      },
    });
    expect(metadata.error).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(
      "[Statsig] Scorer 'failingScorer' failed:",
      'Test',
      expect.any(Error),
    );
  });
  test('handles boolean scores from multiple scorers', async () => {
    const dataset = [
      { input: 'Pass', expected: 'Hello Pass' },
      { input: 'Fail', expected: 'Hello Fail' },
    ];
    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        booleanScorer: ({ input }) => (input as string) === 'Pass',
        numericScorer: ({ input }) =>
          (input as string) === 'Pass' ? 0.8 : 0.2,
      },
      evalRunName: 'run-boolean-scores',
    });
    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0].scores).toEqual({
      booleanScorer: 1,
      numericScorer: 0.8,
    });
    expect(results[1].scores).toEqual({
      booleanScorer: 0,
      numericScorer: 0.2,
    });
    expect(metadata.error).toBe(false);
  });

  test('handles scorer returning ScoreWithMetadata object', async () => {
    const dataset = [
      { input: 'world', expected: 'Hello world' },
      { input: 'test', expected: 'Goodbye test' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }): ScoreWithMetadata => {
          if (output === expected) {
            return {
              score: 1.0,
              metadata: { justification: 'exact match', confidence: 'high' },
            };
          }
          return {
            score: 0.0,
            metadata: { justification: 'no match' },
          };
        },
      },
      evalRunName: 'run-score-with-metadata',
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0].scores.Grader).toBe(1.0);
    expect(results[1].scores.Grader).toBe(0.0);
    expect(metadata.error).toBe(false);

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0].scores.Grader).toEqual({
      score: 1.0,
      metadata: { justification: 'exact match', confidence: 'high' },
    });
    expect(body.results[1].scores.Grader).toEqual({
      score: 0.0,
      metadata: { justification: 'no match' },
    });
  });

  test('handles scorer returning dict with score and metadata', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => {
          return {
            score: output === expected ? 1.0 : 0.0,
            metadata: { reason: 'test metadata' },
          };
        },
      },
      evalRunName: 'run-dict-score',
    });

    const { results } = evalResult;
    expect(results[0].scores.Grader).toBe(1.0);

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0].scores.Grader.metadata).toEqual({
      reason: 'test metadata',
    });
  });

  test('sends non-string scorer metadata as strings', async () => {
    await Eval('test task', {
      data: [{ input: 'Foo' }],
      task: (input: string) => 'Hello ' + input,
      scorer: () => ({
        score: 1,
        metadata: {
          reasoning: 'Greets Foo by name',
          confidence: 0.9,
          tags: ['greeting'],
        },
      }),
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0].scores.Grader.metadata).toEqual({
      reasoning: 'Greets Foo by name',
      confidence: '0.9',
      tags: '["greeting"]',
    });
  });

  test('sends non-string input, output and expected values as JSON strings', async () => {
    const { results } = await Eval<
      { question: string },
      { answer: string },
      { answer: string }
    >('test task', {
      data: [{ input: { question: 'Hi?' }, expected: { answer: 'Hello' } }],
      task: () => ({ answer: 'Hello' }),
      scorer: ({ output, expected }) => output.answer === expected.answer,
    });

    expect(results[0]).toMatchObject({
      input: { question: 'Hi?' },
      expected: { answer: 'Hello' },
      output: { answer: 'Hello' },
      scores: { Grader: 1 },
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0]).toMatchObject({
      input: '{"question":"Hi?"}',
      expected: '{"answer":"Hello"}',
      output: '{"answer":"Hello"}',
    });
  });

  test('sends an empty output when the task returns nothing', async () => {
    await Eval('test task', {
      data: [{ input: 'Foo' }],
      task: () => undefined,
      scorer: () => 1,
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0]).toMatchObject({ input: 'Foo', output: '' });
    expect(body.results[0]).not.toHaveProperty('expected');
  });

  test('handles scorer returning dict without metadata key', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: ({ output, expected }) => ({ score: output === expected }),
      },
      evalRunName: 'run-dict-no-metadata',
    });

    const { results } = evalResult;
    expect(results[0].scores.Grader).toBe(1.0);
  });

  test('handles scorer returning dict without score key (should return 0)', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: () => ({ metadata: { reason: 'missing score key' } }) as any,
      },
      evalRunName: 'run-invalid-dict-no-score',
    });

    const { results } = evalResult;
    expect(results[0].scores.Grader).toBe(0);
    expect(console.warn).toHaveBeenCalled();
  });

  test('handles scorer returning dict with invalid keys (should return 0)', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: () => ({ score: 0.5, metadatwa: { reason: 'typo' } }) as any,
      },
      evalRunName: 'run-invalid-dict-typo',
    });

    const { results } = evalResult;
    expect(results[0].scores.Grader).toBe(0);
    expect(console.warn).toHaveBeenCalled();
  });

  test('handles scorer returning invalid type (string)', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        Grader: () => 'invalid' as any,
      },
      evalRunName: 'run-invalid-type',
    });

    const { results } = evalResult;
    expect(results[0].scores.Grader).toBe(0);
    expect(console.warn).toHaveBeenCalled();
  });

  test('sends parameters in API payload', async () => {
    const dataset = [{ input: 'world', expected: 'Hi world!' }];

    await Eval('test task', {
      data: () => dataset,
      task: (input: string, hooks: EvalHooks<any>) =>
        `${hooks.parameters.prefix} ${input}${hooks.parameters.suffix}`,
      scorer: ({ output, expected }) => output === expected,
      evalRunName: 'run-with-params',
      parameters: {
        prefix: z.string().default('Hi'),
        suffix: z.string().default('!'),
        count: z.number().default(123),
        config: z.object({ nested: z.string() }).default({ nested: 'value' }),
      },
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.parameters).toEqual({
      prefix: 'Hi',
      suffix: '!',
      count: '123',
      config: '{"nested":"value"}',
    });
  });

  test('sends Zod 3 parameter defaults in API payload', async () => {
    const dataset = [{ input: 'world', expected: 'Hi world!' }];

    await Eval('test task', {
      data: () => dataset,
      task: (input, hooks) =>
        `${hooks.parameters.prefix} ${input}${hooks.parameters.suffix}`,
      scorer: ({ output, expected }) => output === expected,
      evalRunName: 'run-with-zod3-params',
      parameters: {
        prefix: z3.string().default('Hi'),
        suffix: z3.string().default('!'),
        count: z3.number().default(123),
      },
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.parameters).toEqual({
      prefix: 'Hi',
      suffix: '!',
      count: '123',
    });
  });

  test('does not include parameters when not provided', async () => {
    const dataset = [{ input: 'world' }];

    await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: () => 1.0,
      evalRunName: 'run-no-params',
    });

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.parameters).toBeUndefined();
  });

  test('returns summaryScores in EvalResult', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hello Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: ({ output, expected }) => output === expected,
      summaryScoresFn: (results) => ({
        passCount: results.filter((r) => r.scores.Grader === 1).length,
        average:
          results.reduce((sum, r) => sum + r.scores.Grader, 0) / results.length,
      }),
    });

    expect(evalResult.summaryScores).toBeDefined();
    expect(evalResult.summaryScores?.passCount).toBe(2);
    expect(evalResult.summaryScores?.average).toBe(1.0);
  });

  test('returns undefined summaryScores when no summaryScoresFn provided', async () => {
    const dataset = [{ input: 'world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: () => 1.0,
    });

    expect(evalResult.summaryScores).toBeUndefined();
  });

  test('returns undefined summaryScores when summaryScoresFn throws', async () => {
    const dataset = [{ input: 'world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: () => 1.0,
      summaryScoresFn: () => {
        throw new Error('Summary scorer failed');
      },
    });

    expect(evalResult.summaryScores).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith(
      '[Statsig] Summary scorer failed:',
      expect.any(Error),
    );
  });

  test('handles task function with single input parameter', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: ({ output, expected }) => output === expected,
      evalRunName: 'run-single-param-task',
    });

    const { results } = evalResult;
    expect(results[0].output).toBe('Hello world');
    expect(results[0].scores.Grader).toBe(1);
  });

  test('passes category to task via hooks', async () => {
    const dataset = [
      {
        input: 'world',
        expected: 'greeting: Hello world',
        category: 'greeting',
      },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string, hooks: EvalHooks<any>) =>
        `${hooks.category}: Hello ${input}`,
      scorer: ({ output, expected }) => output === expected,
      evalRunName: 'run-category-hooks',
    });

    const { results } = evalResult;
    expect(results[0].output).toBe('greeting: Hello world');
    expect(results[0].scores.Grader).toBe(1);
  });

  test('handles multiple scorers with mixed return types', async () => {
    const dataset = [{ input: 'world', expected: 'Hello world' }];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        booleanScorer: ({ output, expected }) => output === expected,
        numericScorer: () => 0.75,
        metadataScorer: () => ({
          score: 0.9,
          metadata: { reason: 'high confidence' },
        }),
      },
      evalRunName: 'run-mixed-scorers',
    });

    const { results } = evalResult;
    expect(results[0].scores.booleanScorer).toBe(1);
    expect(results[0].scores.numericScorer).toBe(0.75);
    expect(results[0].scores.metadataScorer).toBe(0.9);

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0].scores.metadataScorer.metadata).toEqual({
      reason: 'high confidence',
    });
  });

  test('includes error field in results', async () => {
    const dataset = [
      { input: 'success', expected: 'Hello success' },
      { input: 'fail', expected: 'Hello fail' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => {
        if (input === 'fail') throw new Error('Task failed');
        return 'Hello ' + input;
      },
      scorer: () => 1.0,
      evalRunName: 'run-error-field',
    });

    const { results } = evalResult;
    expect(results[0].error).toBe(false);
    expect(results[1].error).toBe(true);

    const [, req] = fetchMock.mock.calls[0];
    const body = JSON.parse(req?.body as string);
    expect(body.results[0].error).toBe(false);
    expect(body.results[1].error).toBe(true);
  });

  describe('latency and tokens', () => {
    const getSentResults = () => {
      const [, req] = fetchMock.mock.calls[0];
      return JSON.parse(req?.body as string).results;
    };

    test('sends how long the task took to return its output as latencyMs', async () => {
      let now = 1000;
      const nowSpy = jest
        .spyOn(performance, 'now')
        .mockImplementation(() => now);
      try {
        const { results } = await Eval('test task', {
          data: [{ input: 'Foo' }],
          task: async (input: string) => {
            now += 250.4;
            return 'Hello ' + input;
          },
          scorer: () => {
            // Scoring isn't part of the task's latency.
            now += 1000;
            return 1;
          },
        });

        expect(results[0].latencyMs).toBe(250);
      } finally {
        nowSpy.mockRestore();
      }

      const [sent] = getSentResults();
      expect(sent.latencyMs).toBe(250);
    });

    test('sends the sum of the tokens a task reports', async () => {
      const { results } = await Eval('test task', {
        data: [{ input: 'Foo' }],
        task: async (input: string, { reportTokens }) => {
          reportTokens({ inputTokens: 120, outputTokens: 30 });
          reportTokens({ inputTokens: 80, outputTokens: 12 });
          return 'Hello ' + input;
        },
        scorer: () => 1,
      });

      expect(results[0]).toMatchObject({ inputTokens: 200, outputTokens: 42 });
      const [sent] = getSentResults();
      expect(sent).toMatchObject({
        latencyMs: expect.any(Number),
        inputTokens: 200,
        outputTokens: 42,
      });
    });

    test('sends no tokens for a record whose task never reports them', async () => {
      await Eval('test task', {
        data: [{ input: 'Foo' }, { input: 'Bar' }],
        task: (input: string, { reportTokens }) => {
          if (input === 'Foo') {
            reportTokens({ inputTokens: 10, outputTokens: 2 });
          }
          return 'Hello ' + input;
        },
        scorer: () => 1,
      });

      const [foo, bar] = getSentResults();
      expect(foo).toMatchObject({ inputTokens: 10, outputTokens: 2 });
      expect(bar.latencyMs).toEqual(expect.any(Number));
      expect(bar).not.toHaveProperty('inputTokens');
      expect(bar).not.toHaveProperty('outputTokens');
    });

    test('sends no latency or tokens for a record whose task throws', async () => {
      const { results } = await Eval('test task', {
        data: [{ input: 'Boom' }],
        task: (_input: string, { reportTokens }): string => {
          reportTokens({ inputTokens: 10, outputTokens: 2 });
          throw new Error('Task failed');
        },
        scorer: () => 1,
      });

      expect(results[0].error).toBe(true);
      const [sent] = getSentResults();
      expect(sent.error).toBe(true);
      for (const record of [results[0], sent]) {
        expect(record).not.toHaveProperty('latencyMs');
        expect(record).not.toHaveProperty('inputTokens');
        expect(record).not.toHaveProperty('outputTokens');
      }
    });

    test('ignores reported token counts the API would reject', async () => {
      const { results } = await Eval('test task', {
        data: [{ input: 'Foo' }],
        task: (input: string, { reportTokens }) => {
          reportTokens({ inputTokens: NaN, outputTokens: 5 });
          reportTokens({ inputTokens: 5, outputTokens: -1 });
          reportTokens({ inputTokens: 7, outputTokens: 3 });
          return 'Hello ' + input;
        },
        scorer: () => 1,
      });

      expect(results[0]).toMatchObject({
        error: false,
        inputTokens: 7,
        outputTokens: 3,
      });
      expect(console.warn).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('reportTokens()'),
        { inputTokens: 5, outputTokens: -1 },
      );
    });
  });

  test('handles async generator data', async () => {
    async function* dataGenerator() {
      yield { input: 'world', expected: 'Hello world' };
      yield { input: 'test', expected: 'Hello test' };
    }

    const evalResult = await Eval('test task', {
      data: dataGenerator(),
      task: (input: string) => 'Hello ' + input,
      scorer: ({ output, expected }) => output === expected,
      evalRunName: 'run-async-generator',
    });

    const { results } = evalResult;
    expect(results).toHaveLength(2);
    expect(results[0].output).toBe('Hello world');
    expect(results[1].output).toBe('Hello test');
  });

  test('handle summaryScores support with passing in results', async () => {
    const dataset = [
      { input: 'Foo', expected: 'Hello Foo' },
      { input: 'Bar', expected: 'Hello Bar' },
    ];

    const evalResult = await Eval('test task', {
      data: () => dataset,
      task: (input: string) => 'Hello ' + input,
      scorer: {
        correctness: ({ output, expected }) => output === (expected as any),
      },
      evalRunName: 'run-summary-scores-support-with-results',
      summaryScoresFn: (
        results: EvalResultRecord<string, string, string>[],
      ) => {
        return {
          correctness: results.filter((r) => r.scores.correctness === 1).length,
          length: results.reduce(
            (sum, r) => sum + (r.output as string).length,
            0,
          ),
        };
      },
    });

    const { results, metadata } = evalResult;
    expect(results).toHaveLength(2);

    expect(results[0]).toMatchObject({
      input: 'Foo',
      expected: 'Hello Foo',
      output: 'Hello Foo',
      scores: {
        correctness: 1,
      },
    });
    expect(results[1]).toMatchObject({
      input: 'Bar',
      expected: 'Hello Bar',
      output: 'Hello Bar',
      scores: {
        correctness: 1,
      },
    });
    expect(metadata.error).toBe(false);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, req] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.statsig.com/console/v1/evals/send_results/' +
        encodeURIComponent('test task'),
    );
    const body = JSON.parse(req?.body as string);
    expect(body.name).toBe('run-summary-scores-support-with-results');
    expect(body.summaryScores).toEqual({
      correctness: 2,
      length: 18,
    });
    expect(body.results[0].scores).toEqual({ correctness: { score: 1 } });
    expect(body.results[1].scores).toEqual({ correctness: { score: 1 } });
  });

  describe('sendContent', () => {
    const data = [
      {
        input: { question: 'What is my invoice total?' },
        expected: 'secret expected',
        category: ['billing'],
        rowID: 'row-0',
        notes: 'secret note',
      },
      {
        input: { question: 'Boom' },
        expected: 'secret expected 2',
        category: 'billing',
        rowID: 'row-1',
        notes: 'secret note',
      },
    ];
    const task = (
      input: { question: string },
      { reportTokens }: { reportTokens: (u: any) => void },
    ) => {
      if (input.question === 'Boom') {
        throw new Error('secret error');
      }
      reportTokens({ inputTokens: 12, outputTokens: 3 });
      return 'secret output';
    };
    const scorer = () => ({
      score: 1,
      metadata: { reasoning: 'secret reasoning' },
    });
    const getSentBody = () => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, req] = fetchMock.mock.calls[0];
      return req?.body as string;
    };

    test('sends only scores and IDs when sendContent is false', async () => {
      const { results } = await Eval('content eval', {
        data,
        dataset: 'golden',
        task,
        scorer,
        evalRunName: 'scores only',
        parameters: { model: z.string().default('gpt-test') },
        summaryScoresFn: () => ({ passRate: 0.5 }),
        sendContent: false,
      });

      const rawBody = getSentBody();
      expect(rawBody).not.toMatch(/secret|invoice/);
      expect(JSON.parse(rawBody)).toStrictEqual({
        name: 'scores only',
        dataset: 'golden',
        summaryScores: { passRate: 0.5 },
        parameters: { model: 'gpt-test' },
        results: [
          {
            input: '',
            output: '',
            category: ['billing'],
            rowID: 'row-0',
            latencyMs: expect.any(Number),
            inputTokens: 12,
            outputTokens: 3,
            error: false,
            scores: { Grader: { score: 1 } },
          },
          {
            input: '',
            output: '',
            category: 'billing',
            rowID: 'row-1',
            error: true,
            scores: { Grader: { score: 0 } },
          },
        ],
      });

      // The caller still gets everything back.
      expect(results[0]).toMatchObject({
        input: { question: 'What is my invoice total?' },
        expected: 'secret expected',
        output: 'secret output',
      });
    });

    test.each([
      ['not set', undefined],
      ['true', true],
    ])(
      'sends input, output, expected and scorer metadata when sendContent is %s',
      async (_label, sendContent) => {
        await Eval('content eval', {
          data: [data[0]],
          task,
          scorer,
          sendContent,
        });

        const [sent] = JSON.parse(getSentBody()).results;
        expect(sent).toMatchObject({
          input: JSON.stringify({ question: 'What is my invoice total?' }),
          expected: 'secret expected',
          output: 'secret output',
          scores: {
            Grader: { score: 1, metadata: { reasoning: 'secret reasoning' } },
          },
        });
      },
    );
  });

  describe('on a Statsig dataset', () => {
    const jsonResponse = (body: unknown, status = 200) => ({
      ok: status < 300,
      status,
      statusText: status < 300 ? 'OK' : 'Not Found',
      json: async () => body,
    });
    const datasetRow = (index: number) => ({
      rowID: `row-${index}`,
      columns: [
        { name: 'question', value: `q${index}` },
        { name: 'answer', value: `a${index}` },
      ],
      groups: ['math'],
    });

    test('loads every page of rows and posts the dataset with each row id', async () => {
      fetchMock
        .mockImplementationOnce(async () =>
          jsonResponse({
            data: Array.from({ length: 100 }, (_, i) => datasetRow(i)),
          }),
        )
        .mockImplementationOnce(async () =>
          jsonResponse({ data: [datasetRow(100)] }),
        );

      const { results } = await Eval('dataset eval', {
        data: statsigDataset('golden', (row) => ({
          input: row.columns.question,
          expected: row.columns.answer,
          category: row.groups,
        })),
        task: (input: string) => input.replace('q', 'a'),
        scorer: ({ output, expected }) => output === expected,
      });

      expect(results).toHaveLength(101);
      const [firstPage, secondPage, post] = fetchMock.mock.calls;
      expect(firstPage[0]).toBe(
        'https://api.statsig.com/console/v1/eval_datasets/golden/rows?page=1&limit=100',
      );
      expect(firstPage[1].headers).toEqual({
        'STATSIG-API-KEY': 'test-console-api-key',
      });
      expect(secondPage[0]).toContain('page=2&limit=100');
      const body = JSON.parse(post[1].body as string);
      expect(body.dataset).toBe('golden');
      expect(body.results[100]).toMatchObject({
        input: 'q100',
        expected: 'a100',
        category: ['math'],
        rowID: 'row-100',
        scores: { Grader: { score: 1 } },
      });
    });

    test('fails when the dataset cannot be loaded', async () => {
      fetchMock.mockImplementationOnce(async () => jsonResponse({}, 404));
      const task = jest.fn();

      await expect(
        Eval('dataset eval', {
          data: statsigDataset('missing', (row) => ({
            input: row.columns.question,
          })),
          task,
          scorer: () => 1,
        }),
      ).rejects.toThrow("Failed to load eval dataset 'missing': 404");
      expect(task).not.toHaveBeenCalled();
    });

    test.each([
      [
        [{ input: 'q0', rowID: 'row-0' }, { input: 'q1' }],
        'data[1] needs a rowID',
      ],
      [
        [
          { input: 'q0', rowID: 'row-0' },
          { input: 'q1', rowID: 'row-0' },
        ],
        'data[1] repeats rowID row-0',
      ],
    ])(
      'checks row ids before running any task when dataset is set',
      async (data, message) => {
        const task = jest.fn();

        await expect(
          Eval('dataset eval', {
            data,
            dataset: 'golden',
            task,
            scorer: () => 1,
          }),
        ).rejects.toThrow(message);
        expect(task).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });
});
