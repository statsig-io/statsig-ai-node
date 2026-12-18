import { context as otelContext, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { StatsigOptions, StatsigUser } from '@statsig/statsig-node-core';
import fs from 'fs';

import { StatsigAI } from '../..';
import {
  STATSIG_ATTR_ACTIVITY_ID,
  STATSIG_ATTR_CUSTOM_IDS,
  STATSIG_ATTR_GEN_AI_SPAN_TYPE,
  STATSIG_ATTR_SPAN_LLM_ROOT,
  STATSIG_ATTR_SPAN_TYPE,
  STATSIG_ATTR_USER_ID,
  STATSIG_SPAN_LLM_ROOT_VALUE,
  StatsigGenAISpanType,
  StatsigSpanType,
} from '../../otel/conventions';
import { OtelSingleton } from '../../otel/singleton';
import { Prompt } from '../../prompts/Prompt';
import { PromptVersion } from '../../prompts/PromptVersion';
import { wrapOpenAI } from '../../wrappers/openai';
import { GenAICaptureOptions } from '../../wrappers/openai-configs';
import { startWorkflow, wrap } from '../../wrappers/wrap-call';
import {
  expectExceptionDetails,
  expectOnlyTheExceptionType,
  Metadata,
} from '../shared/exception-assertions';
import { MockScrapi } from '../shared/MockScrapi';
import { getDCSFilePath } from '../shared/utils';

describe('wrap-call', () => {
  let contextManager: AsyncLocalStorageContextManager;
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let scrapi: MockScrapi;
  let options: StatsigOptions;
  const sdkKey = 'secret-test-key';

  beforeAll(async () => {
    contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    try {
      otelContext.setGlobalContextManager(contextManager);
    } catch (err) {
      // ignore if already set
    }

    scrapi = await MockScrapi.create();
    const dcs = fs.readFileSync(getDCSFilePath('eval_proj_dcs.json'), 'utf8');
    scrapi.mock('/v2/download_config_specs', dcs, {
      status: 200,
      method: 'GET',
    });
    scrapi.mock('/v1/log_event', '{"success": true}', {
      status: 202,
      method: 'POST',
    });
    options = {
      specsUrl: scrapi.getUrlForPath('/v2/download_config_specs'),
      logEventUrl: scrapi.getUrlForPath('/v1/log_event'),
    };
  });

  afterAll(() => {
    otelContext.disable();
    contextManager.disable();
    scrapi.close();
  });

  beforeEach(async () => {
    scrapi.clearRequests();
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    OtelSingleton.__reset();
    OtelSingleton.instantiate({ tracerProvider: provider });

    StatsigAI.newShared({
      sdkKey,
      statsigOptions: options,
    });
    await StatsigAI.shared().initialize();
  });

  afterEach(async () => {
    await provider.forceFlush();
    await provider.shutdown();
    exporter.reset();
    OtelSingleton.__reset();

    if (StatsigAI.hasShared()) {
      await StatsigAI.shared().shutdown();
      StatsigAI.removeSharedInstance();
    }
  });

  it('records tool metadata and user attributes for synchronous functions', async () => {
    const user = new StatsigUser({
      userID: 'user-123',
      customIDs: { team: 'infra' },
    });

    const wrapped = wrap(
      {
        type: 'tool',
        name: 'search',
        toolType: 'retrieval',
        user,
        attributes: { 'custom.attr': 'provided' },
      },
      () => 'ok',
    );

    expect(wrapped()).toBe('ok');

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);

    const span = spans[0];
    expect(span.name).toBe('execute_tool');
    expect(span.status.code).toBe(SpanStatusCode.OK);

    const attributes = span.attributes as Record<string, unknown>;
    expect(attributes[STATSIG_ATTR_SPAN_TYPE]).toBe(StatsigSpanType.gen_ai);
    expect(attributes[STATSIG_ATTR_GEN_AI_SPAN_TYPE]).toBe(
      StatsigGenAISpanType.tool,
    );
    expect(attributes['statsig.gen_ai.tool.name']).toBe('search');
    expect(attributes['gen_ai.tool.type']).toBe('retrieval');
    expect(attributes['custom.attr']).toBe('provided');
    expect(attributes[STATSIG_ATTR_USER_ID]).toBe('user-123');
    expect(attributes[STATSIG_ATTR_CUSTOM_IDS]).toBe(
      JSON.stringify({ team: 'infra' }),
    );

    await StatsigAI.shared().flushEvents();
    const genAIEvents = scrapi.getLoggedEvents('statsig::gen_ai');
    expect(genAIEvents.length).toBeGreaterThanOrEqual(1);

    const event = genAIEvents[0];
    expect(event.eventName).toBe('statsig::gen_ai');
    expect(event.value).toBe('execute_tool');
    expect(event.metadata['statsig.gen_ai.tool.name']).toBe('search');
    expect(event.metadata['gen_ai.tool.type']).toBe('retrieval');
    expect(event.metadata['custom.attr']).toBe('provided');
  });

  it('marks spans as errors when wrapped async functions reject', async () => {
    const error = new Error('bad news');
    const wrapped = wrap(
      {
        type: 'workflow',
        name: 'embedding',
      },
      async () => {
        throw error;
      },
    );

    await expect(wrapped()).rejects.toThrow('bad news');

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);

    const span = spans[0];
    expect(span.name).toBe('invoke_workflow');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);

    const attributes = span.attributes as Record<string, unknown>;
    expect(attributes['statsig.gen_ai.workflow.name']).toBe('embedding');
    expect(attributes[STATSIG_ATTR_GEN_AI_SPAN_TYPE]).toBe(
      StatsigGenAISpanType.workflow,
    );

    const exceptionEvent = span.events.find(
      (event) => event.name === 'exception',
    );
    expect(exceptionEvent).toBeDefined();

    await StatsigAI.shared().flushEvents();
    const genAIEvents = scrapi.getLoggedEvents('statsig::gen_ai');
    expect(genAIEvents.length).toBeGreaterThanOrEqual(1);

    const event = genAIEvents[0];
    expect(event.eventName).toBe('statsig::gen_ai');
    expect(event.value).toBe('invoke_workflow');
    expect(event.metadata['statsig.gen_ai.workflow.name']).toBe('embedding');
    expect(event.metadata['span.status_code']).toBe('ERROR');
    expectOnlyTheExceptionType(span, event.metadata, error);
  });

  describe('exception details', () => {
    function userError(): Error {
      return new Error('no account for jane@example.com');
    }

    // The one finished span and its statsig::gen_ai event metadata.
    async function finished(): Promise<{
      span: ReturnType<InMemorySpanExporter['getFinishedSpans']>[number];
      metadata: Metadata;
    }> {
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);
      await StatsigAI.shared().flushEvents();
      const events = scrapi.getLoggedEvents('statsig::gen_ai');
      expect(events).toHaveLength(1);
      expect(events[0].value).toBe(spans[0].name);
      return { span: spans[0], metadata: events[0].metadata };
    }

    it.each([undefined, false])(
      'records only the exception type when a workflow rejects, with captureExceptionDetails %s',
      async (captureExceptionDetails) => {
        const error = userError();
        const wrapped = wrap(
          { type: 'workflow', name: 'lookup', captureExceptionDetails },
          async () => {
            throw error;
          },
        );

        await expect(wrapped()).rejects.toBe(error);

        const { span, metadata } = await finished();
        expectOnlyTheExceptionType(span, metadata, error);
      },
    );

    it('records only the exception type when a tool throws, by default', async () => {
      const error = userError();
      const wrapped = wrap({ type: 'tool', name: 'find_account' }, () => {
        throw error;
      });

      expect(() => wrapped()).toThrow(error);

      const { span, metadata } = await finished();
      expect(span.name).toBe('execute_tool');
      expectOnlyTheExceptionType(span, metadata, error);
    });

    it('records only the exception type when a startWorkflow body throws, by default', async () => {
      const error = userError();

      expect(() =>
        startWorkflow({ name: 'support' }, () => {
          throw error;
        }),
      ).toThrow(error);

      const { span, metadata } = await finished();
      expectOnlyTheExceptionType(span, metadata, error);
    });

    it('records the message and stack trace when a workflow rejects, with captureExceptionDetails', async () => {
      const error = userError();
      const wrapped = wrap(
        { type: 'workflow', name: 'lookup', captureExceptionDetails: true },
        async () => {
          throw error;
        },
      );

      await expect(wrapped()).rejects.toBe(error);

      const { span, metadata } = await finished();
      expectExceptionDetails(span, metadata, error);
    });

    it('records the message and stack trace when a tool throws, with captureExceptionDetails', async () => {
      const error = userError();
      const wrapped = wrap(
        { type: 'tool', name: 'find_account', captureExceptionDetails: true },
        () => {
          throw error;
        },
      );

      expect(() => wrapped()).toThrow(error);

      const { span, metadata } = await finished();
      expectExceptionDetails(span, metadata, error);
    });

    it('records the message and stack trace when a startWorkflow body rejects, with captureExceptionDetails', async () => {
      const error = userError();

      await expect(
        startWorkflow(
          { name: 'support', captureExceptionDetails: true },
          async () => {
            throw error;
          },
        ),
      ).rejects.toBe(error);

      const { span, metadata } = await finished();
      expectExceptionDetails(span, metadata, error);
    });
  });

  it('startWorkflow adds llm root attribute and forwards custom attributes', async () => {
    const result = startWorkflow(
      {
        name: 'outer-workflow',
        attributes: { 'env.stage': 'staging' },
      },
      () => 'done',
    );

    expect(result).toBe('done');

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);

    const span = spans[0];
    expect(span.name).toBe('invoke_workflow');

    const attributes = span.attributes as Record<string, unknown>;
    expect(attributes['env.stage']).toBe('staging');
    expect(attributes[STATSIG_ATTR_SPAN_LLM_ROOT]).toBe(
      STATSIG_SPAN_LLM_ROOT_VALUE,
    );
    expect(attributes[STATSIG_ATTR_GEN_AI_SPAN_TYPE]).toBe(
      StatsigGenAISpanType.workflow,
    );

    await StatsigAI.shared().flushEvents();
    const genAIEvents = scrapi.getLoggedEvents('statsig::gen_ai');
    expect(genAIEvents.length).toBeGreaterThanOrEqual(1);

    const event = genAIEvents[0];
    expect(event.eventName).toBe('statsig::gen_ai');
    expect(event.value).toBe('invoke_workflow');
    expect(event.metadata['statsig.gen_ai.workflow.name']).toBe(
      'outer-workflow',
    );
    expect(event.metadata['env.stage']).toBe('staging');
  });

  it('marks only LLM calls made outside a workflow as the LLM root', async () => {
    const client = wrapOpenAI({
      chat: { completions: { create: jest.fn() } },
      completions: { create: jest.fn() },
      embeddings: { create: jest.fn() },
      images: { generate: jest.fn() },
      moderations: {},
      responses: {
        create: jest.fn(async (params: { model: string }) => ({
          id: 'resp_1',
          model: params.model,
          status: 'completed',
          output: [],
        })),
      },
    });
    const ask = (model: string) => client.responses.create({ model });

    await ask('standalone');
    await wrap({ type: 'workflow', name: 'agent-turn' }, async () => {
      await ask('first-round');
      await wrap({ type: 'tool', name: 'lookup' }, () => ask('in-tool'))();
      await ask('final-round');
    })();

    await provider.forceFlush();
    const llmRootBySpan = Object.fromEntries(
      exporter
        .getFinishedSpans()
        .map((span) => [
          span.name,
          span.attributes[STATSIG_ATTR_SPAN_LLM_ROOT],
        ]),
    );
    expect(llmRootBySpan).toStrictEqual({
      'generate_content standalone': STATSIG_SPAN_LLM_ROOT_VALUE,
      'generate_content first-round': undefined,
      'generate_content in-tool': undefined,
      'generate_content final-round': undefined,
      execute_tool: undefined,
      invoke_workflow: undefined,
    });
  });

  function makeSupportAgentPrompt(): {
    prompt: Prompt;
    version: PromptVersion;
  } {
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
    return { prompt, version };
  }

  it('tags workflow spans with the active version and the variables rendered inside them', async () => {
    const { prompt, version } = makeSupportAgentPrompt();

    await prompt.withLive(() =>
      startWorkflow(
        { name: 'agent-turn', captureTemplateVariables: true },
        async () => {
          version.getPromptMessages({ input: 'Hi' });
          wrap({ type: 'tool', name: 'lookup' }, () => 'ok')();
        },
      ),
    );

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    const workflow = spans.find((s) => s.name === 'invoke_workflow')!;
    const tool = spans.find((s) => s.name === 'execute_tool')!;

    expect(workflow.attributes).toMatchObject({
      'statsig.llm.prompt_name': 'support_agent',
      'statsig.llm.prompt_version_id': 'version-3',
      'statsig.llm.prompt_template_variables': JSON.stringify({ input: 'Hi' }),
    });
    expect(tool.attributes['statsig.llm.prompt_version_id']).toBe('version-3');
    expect(
      tool.attributes['statsig.llm.prompt_template_variables'],
    ).toBeUndefined();

    await StatsigAI.shared().flushEvents();
    const workflowEvent = scrapi
      .getLoggedEvents('statsig::gen_ai')
      .find((e) => e.value === 'invoke_workflow');
    expect(
      workflowEvent?.metadata['statsig.llm.prompt_template_variables'],
    ).toBe(JSON.stringify({ input: 'Hi' }));
  });

  it.each([
    ['not set', undefined],
    ['false', false],
  ])(
    'leaves template variables off workflow spans when captureTemplateVariables is %s and no model call captures input',
    async (_label, captureTemplateVariables) => {
      const { prompt, version } = makeSupportAgentPrompt();

      await prompt.withLive(() =>
        wrap(
          { type: 'workflow', name: 'agent-turn', captureTemplateVariables },
          () => {
            version.getPromptMessages({ input: 'Hi' });
          },
        )(),
      );

      await provider.forceFlush();
      const workflow = exporter
        .getFinishedSpans()
        .find((s) => s.name === 'invoke_workflow')!;
      expect(workflow.attributes).toMatchObject({
        'statsig.llm.prompt_name': 'support_agent',
        'statsig.llm.prompt_version_id': 'version-3',
      });
      expect(
        workflow.attributes['statsig.llm.prompt_template_variables'],
      ).toBeUndefined();

      await StatsigAI.shared().flushEvents();
      const workflowEvent = scrapi
        .getLoggedEvents('statsig::gen_ai')
        .find((e) => e.value === 'invoke_workflow');
      expect(workflowEvent?.metadata['statsig.llm.prompt_version_id']).toBe(
        'version-3',
      );
      expect(
        workflowEvent?.metadata['statsig.llm.prompt_template_variables'],
      ).toBeUndefined();
    },
  );

  it('records template variables on wrap workflow spans that opt in', async () => {
    const { prompt, version } = makeSupportAgentPrompt();

    await prompt.withLive(() =>
      wrap(
        {
          type: 'workflow',
          name: 'agent-turn',
          captureTemplateVariables: true,
        },
        () => {
          version.getPromptMessages({ input: 'Hi' });
        },
      )(),
    );

    await provider.forceFlush();
    const workflow = exporter
      .getFinishedSpans()
      .find((s) => s.name === 'invoke_workflow')!;
    expect(workflow.attributes['statsig.llm.prompt_template_variables']).toBe(
      JSON.stringify({ input: 'Hi' }),
    );
  });

  function makeOpenAIClient(captureOptions: GenAICaptureOptions) {
    return wrapOpenAI(
      {
        chat: { completions: { create: jest.fn() } },
        completions: { create: jest.fn() },
        embeddings: { create: jest.fn() },
        images: { generate: jest.fn() },
        moderations: {},
        responses: {
          create: jest.fn(async (params: { model: string }) => ({
            id: 'resp_1',
            model: params.model,
            status: 'completed',
            output: [],
          })),
        },
      },
      { captureOptions },
    );
  }

  async function getTemplateVariablesBySpan(): Promise<
    Record<string, unknown>
  > {
    await provider.forceFlush();
    return Object.fromEntries(
      exporter
        .getFinishedSpans()
        .map((span) => [
          span.name,
          span.attributes['statsig.llm.prompt_template_variables'],
        ]),
    );
  }

  it.each<[string, GenAICaptureOptions]>([
    ['capture_input_messages', { capture_input_messages: true }],
    ['capture_all', { capture_all: true }],
  ])(
    'records template variables on workflow spans when a model call inside has %s on',
    async (_label, captureOptions) => {
      const { prompt, version } = makeSupportAgentPrompt();
      const client = makeOpenAIClient(captureOptions);

      await prompt.withLive(() =>
        wrap({ type: 'workflow', name: 'agent-turn' }, async () => {
          version.getPromptMessages({ input: 'Hi' });
          await client.responses.create({ model: 'gpt-test' });
        })(),
      );

      expect(await getTemplateVariablesBySpan()).toStrictEqual({
        'generate_content gpt-test': JSON.stringify({ input: 'Hi' }),
        invoke_workflow: JSON.stringify({ input: 'Hi' }),
      });

      await StatsigAI.shared().flushEvents();
      const workflowEvent = scrapi
        .getLoggedEvents('statsig::gen_ai')
        .find((e) => e.value === 'invoke_workflow');
      expect(
        workflowEvent?.metadata['statsig.llm.prompt_template_variables'],
      ).toBe(JSON.stringify({ input: 'Hi' }));
    },
  );

  it('leaves template variables off workflow spans when the model calls inside capture no input', async () => {
    const { prompt, version } = makeSupportAgentPrompt();
    const client = makeOpenAIClient({ capture_output_messages: true });

    await prompt.withLive(() =>
      wrap({ type: 'workflow', name: 'agent-turn' }, async () => {
        version.getPromptMessages({ input: 'Hi' });
        await client.responses.create({ model: 'gpt-test' });
      })(),
    );

    expect(await getTemplateVariablesBySpan()).toStrictEqual({
      'generate_content gpt-test': undefined,
      invoke_workflow: undefined,
    });
  });

  it('leaves template variables off workflow spans with captureTemplateVariables false, even with input capture on', async () => {
    const { prompt, version } = makeSupportAgentPrompt();
    const client = makeOpenAIClient({ capture_all: true });

    await prompt.withLive(() =>
      wrap(
        {
          type: 'workflow',
          name: 'agent-turn',
          captureTemplateVariables: false,
        },
        async () => {
          version.getPromptMessages({ input: 'Hi' });
          await client.responses.create({ model: 'gpt-test' });
        },
      )(),
    );

    expect(await getTemplateVariablesBySpan()).toStrictEqual({
      'generate_content gpt-test': JSON.stringify({ input: 'Hi' }),
      invoke_workflow: undefined,
    });

    await StatsigAI.shared().flushEvents();
    const workflowEvent = scrapi
      .getLoggedEvents('statsig::gen_ai')
      .find((e) => e.value === 'invoke_workflow');
    expect(workflowEvent?.metadata['statsig.llm.prompt_version_id']).toBe(
      'version-3',
    );
    expect(
      workflowEvent?.metadata['statsig.llm.prompt_template_variables'],
    ).toBeUndefined();
  });

  it('follows input capture in the workflows around a model call, not beside it', async () => {
    const { prompt, version } = makeSupportAgentPrompt();
    const client = makeOpenAIClient({ capture_input_messages: true });

    await prompt.withLive(() =>
      wrap({ type: 'workflow', name: 'outer' }, async () => {
        version.getPromptMessages({ input: 'Hi' });
        await wrap({ type: 'workflow', name: 'no-calls' }, () => 'ok')();
        await wrap({ type: 'tool', name: 'lookup' }, () =>
          wrap({ type: 'workflow', name: 'inner' }, () =>
            client.responses.create({ model: 'gpt-test' }),
          )(),
        )();
      })(),
    );

    await provider.forceFlush();
    const variablesByWorkflow = Object.fromEntries(
      exporter
        .getFinishedSpans()
        .map((span) => [
          span.attributes['statsig.gen_ai.workflow.name'] ?? span.name,
          span.attributes['statsig.llm.prompt_template_variables'],
        ]),
    );
    expect(variablesByWorkflow).toStrictEqual({
      'generate_content gpt-test': JSON.stringify({ input: 'Hi' }),
      inner: JSON.stringify({ input: 'Hi' }),
      execute_tool: undefined,
      'no-calls': undefined,
      outer: JSON.stringify({ input: 'Hi' }),
    });
  });

  it('startWorkflow spans follow input capture when captureTemplateVariables is not set', async () => {
    const { prompt, version } = makeSupportAgentPrompt();
    const client = makeOpenAIClient({ capture_input_messages: true });

    await prompt.withLive(async () => {
      await startWorkflow({ name: 'without-calls' }, () => {
        version.getPromptMessages({ input: 'Hi' });
      });
      await startWorkflow({ name: 'with-capture' }, () =>
        client.responses.create({ model: 'gpt-test' }),
      );
    });

    await provider.forceFlush();
    const variablesByWorkflow = Object.fromEntries(
      exporter
        .getFinishedSpans()
        .filter((span) => span.name === 'invoke_workflow')
        .map((span) => [
          span.attributes['statsig.gen_ai.workflow.name'],
          span.attributes['statsig.llm.prompt_template_variables'],
        ]),
    );
    expect(variablesByWorkflow).toStrictEqual({
      'without-calls': undefined,
      'with-capture': JSON.stringify({ input: 'Hi' }),
    });
  });

  describe('Statsig context propagation', () => {
    it('sets statsig context with user and activityID', async () => {
      const user = new StatsigUser({
        userID: 'test-user-123',
        customIDs: { sessionID: 'session-456' },
      });
      const activityID = 'activity-789';

      const wrapped = wrap(
        {
          type: 'tool',
          name: 'test-tool',
          user,
          activityID,
        },
        () => 'success',
      );

      expect(wrapped()).toBe('success');

      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);

      const span = spans[0];
      expect(span.name).toBe('execute_tool');
      expect(span.status.code).toBe(SpanStatusCode.OK);

      const attributes = span.attributes as Record<string, unknown>;
      expect(attributes[STATSIG_ATTR_USER_ID]).toBe('test-user-123');
      expect(attributes[STATSIG_ATTR_CUSTOM_IDS]).toBe(
        JSON.stringify({
          sessionID: 'session-456',
          [STATSIG_ATTR_ACTIVITY_ID]: activityID,
        }),
      );
    });

    it('sets statsig context with only activityID when user is not provided', async () => {
      const activityID = 'activity-only-123';

      const wrapped = wrap(
        {
          type: 'workflow',
          name: 'test-workflow',
          activityID,
        },
        () => 'done',
      );

      expect(wrapped()).toBe('done');

      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);

      const span = spans[0];
      expect(span.name).toBe('invoke_workflow');
      expect(span.status.code).toBe(SpanStatusCode.OK);

      const attributes = span.attributes as Record<string, unknown>;

      expect(attributes[STATSIG_ATTR_USER_ID]).toBeUndefined();
      expect(attributes[STATSIG_ATTR_CUSTOM_IDS]).toBeDefined();

      expect(attributes[STATSIG_ATTR_CUSTOM_IDS]).toBe(
        JSON.stringify({ [STATSIG_ATTR_ACTIVITY_ID]: activityID }),
      );
    });

    it('sets statsig context with only user when activityID is not provided', async () => {
      const user = new StatsigUser({
        userID: 'user-only-456',
      });

      const wrapped = wrap(
        {
          type: 'tool',
          name: 'test-tool',
          user,
        },
        () => 'result',
      );

      expect(wrapped()).toBe('result');

      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);

      const span = spans[0];
      expect(span.name).toBe('execute_tool');
      expect(span.status.code).toBe(SpanStatusCode.OK);

      const attributes = span.attributes as Record<string, unknown>;
      expect(attributes[STATSIG_ATTR_USER_ID]).toBe('user-only-456');
      expect(attributes[STATSIG_ATTR_ACTIVITY_ID]).toBeUndefined();
    });

    it('propagates statsig context in async wrapped functions', async () => {
      const user = new StatsigUser({
        userID: 'async-user-789',
      });
      const activityID = 'async-activity-999';

      const wrapped = wrap(
        {
          type: 'workflow',
          name: 'async-workflow',
          user,
          activityID,
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return 'async-result';
        },
      );

      const result = await wrapped();
      expect(result).toBe('async-result');

      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(1);

      const span = spans[0];

      expect(span.name).toBe('invoke_workflow');
      expect(span.status.code).toBe(SpanStatusCode.OK);

      const attributes = span.attributes as Record<string, unknown>;
      expect(attributes[STATSIG_ATTR_USER_ID]).toBe('async-user-789');

      expect(attributes[STATSIG_ATTR_CUSTOM_IDS]).toBe(
        JSON.stringify({ [STATSIG_ATTR_ACTIVITY_ID]: 'async-activity-999' }),
      );
    });
  });
});
