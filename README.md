## Statsig Node AI SDK

Statsig is the on-stop data platform for product development. We help you move faster with feature gates (feature flags), experiments, and the world's most powerful stats engine. If you're new to Statsig, check out our product and create an account at [statsig.com](https://www.statsig.com/?ref=gh_ai).

The AI SDK provides convenient hooks for developers working with LLMs to iterate on their promps, run evals to test their efficacy, add observability to LLM usage.

<h1 align="center">
	<a href="https://statsig.com/?ref=gh_ai">
		<img src="https://github.com/statsig-io/js-client-monorepo/assets/95646168/ae5499ed-20ff-4584-bf21-8857f800d485" />
	</a>
    <div />
	<a href="https://statsig.com/?ref=gh_ai">Statsig</a>
</h1>

<p align="center">
	<a href="https://github.com/statsig-io/statsig-ai-node/blob/main/LICENSE">
        	<img src="https://img.shields.io/badge/license-ISC-blue.svg?colorA=1b2528&colorB=ccfbc7&style=for-the-badge">
    	</a>
	<a href="https://www.npmjs.com/package/@statsig/statsig-ai">
        	<img src="https://img.shields.io/npm/v/@statsig/statsig-ai.svg?colorA=1b2528&colorB=b2d3ff&style=for-the-badge">
    	</a>
	<a href="https://statsig.com/community?ref=gh_ai">
        	<img src="https://img.shields.io/badge/slack-statsig-brightgreen.svg?logo=slack&colorA=1b2528&colorB=FFF8BA&style=for-the-badge">
    	</a>
</p>

## Getting Started

Read through the [Documentation](https://docs.statsig.com/ai-evals/node?ref=gh_ai) to see code samples and how to get started.

## Tracing model calls

Wrap your provider client to record each model call as an OpenTelemetry span. Calls made inside `prompt.withLive(...)` are tagged with the prompt name, version name and version ID.

```ts
import { wrapAnthropic, wrapGemini, wrapOpenAI } from '@statsig/statsig-ai';

const openai = wrapOpenAI(new OpenAI());
const anthropic = wrapAnthropic(new Anthropic()); // messages.create (incl. stream: true) and messages.stream()
const gemini = wrapGemini(new GoogleGenAI({})); // models.generateContent / generateContentStream
```

Messages are only recorded when you opt in with `captureOptions` (for example `{ captureOptions: { capture_all: true } }`). All wrappers record `gen_ai.input.messages`, `gen_ai.output.messages` and `gen_ai.system_instructions` in the [OpenTelemetry GenAI message format](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/) (`role` + `parts` such as `text`, `tool_call` and `tool_call_response`).

Wrapped model calls and `wrap` spans reach Statsig only as OpenTelemetry spans, through the exporter `initializeTracing` sets up or the `globalTraceProvider` you pass it. If you send spans through your own OpenTelemetry collector (with `exporterOptions.dsn` or your own provider), the collector can remove or mask message content before Statsig receives it. Earlier versions also logged a `statsig::gen_ai` event through the Statsig SDK for every span, with the span's attributes. That event is no longer logged.

### Failed calls

When a wrapped model call fails, or a function wrapped with `wrap` or `startWorkflow` throws, its span is marked `ERROR` and gets an `exception` event. Exception messages can quote the request or hold what your users typed, so by default the span records only the exception's type (`exception.type`): no status message, `exception.message` or `exception.stacktrace`. To record the message and stack trace too, set `capture_exception_details: true` in `captureOptions` for model calls (`capture_all` includes it), and pass `captureExceptionDetails: true` to `wrap` or `startWorkflow` for workflow and tool spans. `Eval()` record and scorer spans always record them, since they run on dataset inputs.

```ts
const openai = wrapOpenAI(new OpenAI(), {
  captureOptions: { capture_exception_details: true },
});

const lookup = wrap(
  { type: 'tool', name: 'lookup_order', captureExceptionDetails: true },
  lookupOrder,
);
```

### Tagging calls with a prompt version

Run the code that renders and sends a prompt inside `prompt.withLive(...)`, or `prompt.withVersion(version, ...)` for a Candidate. Wrapped model calls and `wrap` spans inside it get `statsig.llm.prompt_name`, `statsig.llm.prompt_version` and `statsig.llm.prompt_version_id`, which Statsig uses to attribute online eval grades to a version.

The variables you pass to `getPromptMessages` can be recorded as `statsig.llm.prompt_template_variables` (JSON), so the request can be re-run on another version. They usually hold what your users typed, so they follow input capture. Model call spans record them only when input capture is on (`capture_all` or `capture_input_messages`). A workflow span records the variables rendered inside it when a wrapped model call inside it has input capture on; start the workflow inside the version scope. Pass `captureTemplateVariables: true` or `false` to `wrap` or `startWorkflow` to record them or leave them off whatever the capture options. Tool spans never record them. `Eval()` record and scorer spans always record them, since they hold dataset inputs.

```ts
const prompt = ai.getPrompt(user, 'support_bot');

const runTurn = wrap({ type: 'workflow', name: 'support_turn' }, (version) =>
  openai.chat.completions.create({
    model: version.getModel(),
    messages: version.getPromptMessages({ input }),
  }),
);

await prompt.withLive(runTurn);
```

`getPromptMessages` renders each message as a Mustache template. Pass strings, numbers, booleans, and plain objects and arrays of them. Templates read the keys of plain objects and the indexes and `length` of arrays and strings. They don't read inherited members such as `constructor` or the fields and methods of class instances, they don't run getters, and they don't call functions: those render as empty. A class instance on its own renders as its string form. To use its fields, copy the ones the prompt needs into a plain object, for example `{ user: { name: user.name } }`. Values are not HTML-escaped.

### Marking the environment

The `environment` option of `initializeTracing` (defaults to `NODE_ENV`) is recorded on the resource as `deployment.environment.name`. To tag only some spans, for example evals running in the same process as production code, run that code inside `withStatsigEnvironment`. Spans started inside it get a `statsig.environment` attribute, which overrides the resource value for those spans.

Use `production` for live traffic. `eval` and `online_eval_judge` are reserved for spans Statsig generates: `Eval()` runs its tasks and scorers with `statsig.environment=eval`.

```ts
initializeTracing({ environment: 'production' });

await withStatsigEnvironment('staging_canary', () => handleRequest(req));
```

### Tracing evals

When tracing is initialized, `Eval()` gives each record its own trace. The root span is a `workflow` span marked `statsig.environment=eval`, with `statsig.eval.name`, `statsig.eval.run_name` and `statsig.eval.record_index`. LLM calls the task makes through `wrapOpenAI`, `wrapAnthropic` or `wrapGemini` are its children, and each scorer runs in its own child span. A record span whose task throws keeps the exception's message and stack trace. Each result's `traceID` and `spanID` are sent to Statsig with the scores, and `Eval()` flushes the spans before it returns.

### Joining a Statsig eval trace

A workflow eval sends each dataset row to your endpoint as a POST request. To show your agent's tool and model calls under the eval row in the trace drawer, run the handler inside `withIncomingTraceContext`. It reads the W3C `traceparent` and `tracestate` request headers, so wrapped model calls and `wrap` spans become children of the eval row's span. It accepts Node request headers (`req.headers`) or a Fetch `Headers` object. If there's no valid `traceparent`, the handler runs as usual.

```ts
import { withIncomingTraceContext } from '@statsig/statsig-ai';

// Node / Express
app.post('/agent', (req, res) =>
  withIncomingTraceContext(req.headers, async () => {
    res.json({ output: await runAgent(req.body) });
  }),
);

// Fetch-style handlers (Next.js route handlers, Hono, ...)
export async function POST(request: Request) {
  return withIncomingTraceContext(request.headers, async () =>
    Response.json({ output: await runAgent(await request.json()) }),
  );
}
```

If your server already uses OpenTelemetry HTTP instrumentation, its spans join the trace on their own. The helper keeps the active span when it's already in the incoming trace, so using both is safe.

What Statsig sends: workflow eval requests carry `Content-Type: application/json`, the headers you configured for the workflow, and two headers of their own. `traceparent` names the eval row's root span, and `x-statsig-eval-run` holds the eval run ID. A header you configure with the same name wins, matched case-insensitively. Test Connection doesn't send either header.

Spans from your endpoint get your app's environment, so eval requests land with your production traces, where online evals can grade them. To keep them out, check for `x-statsig-eval-run` and run the handler inside `withStatsigEnvironment('eval', ...)`. You can use the same check to skip side effects.

```ts
import {
  withIncomingTraceContext,
  withStatsigEnvironment,
} from '@statsig/statsig-ai';

app.post('/agent', (req, res) =>
  withIncomingTraceContext(req.headers, () => {
    const handle = async () => {
      res.json({ output: await runAgent(req.body) });
    };
    return req.headers['x-statsig-eval-run']
      ? withStatsigEnvironment('eval', handle)
      : handle();
  }),
);
```

## Running evals on a Statsig dataset

Pass `statsigDataset(name, toRecord)` as `Eval()`'s `data` to run on an eval dataset from the console. `toRecord` says which columns hold the input and the expected value. The run names the dataset and each result keeps its dataset row id, so the Eval page compares runs on the dataset row by row.

```ts
import { Eval, statsigDataset } from '@statsig/statsig-ai';

await Eval('support_bot_quality', {
  data: statsigDataset('support_cases', (row) => ({
    input: row.columns.question,
    expected: row.columns.answer,
    category: row.groups,
  })),
  task: (input) => answer(input),
  scorer: ({ output, expected }) => output === expected,
});
```

To post your own records for a dataset instead, set `dataset` and give each record the `rowID` of its dataset row.

## Latency and tokens

`Eval()` times each record's `task`, from the call until its output is ready, and sends that with the result as `latencyMs`. Scorers aren't part of it.

The runner can't see your model calls, so the task reports its tokens with `reportTokens` from its second argument. Each call adds to the record's totals, so a task that makes several model calls can report each one, or its total once. The totals are sent as `inputTokens` and `outputTokens`.

```ts
await Eval('support_bot_quality', {
  data,
  task: async (input, { reportTokens }) => {
    const { choices, usage } = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: input }],
    });
    if (usage) {
      reportTokens({
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
      });
    }
    return choices[0].message.content ?? '';
  },
  scorer: ({ output, expected }) => output === expected,
});
```

The run page shows a Latency column, and a Tokens column when the task reported tokens. Neither is graded. `Eval()` also returns them on each result. A record whose task throws sends neither, and a record whose task never calls `reportTokens` sends no tokens. `reportTokens` ignores a call whose counts aren't finite numbers of at least 0, and logs a warning.

## Sending only scores

`Eval()` sends each record's input, output and expected value with its scores, plus the metadata your scorers return, so the run page can show them. Pass `sendContent: false` to send only scores and IDs. Input and output are then sent as empty strings, and expected values and scorer metadata are left out. `Eval()` still returns the full results.

```ts
await Eval('support_bot_quality', {
  data: statsigDataset('support_questions', (row) => ({
    input: row.columns.question,
    expected: row.columns.answer,
  })),
  task: (input) => answer(input),
  scorer: { Correct: ({ output, expected }) => output === expected },
  sendContent: false,
});
```

Scores, categories, row IDs, trace and span IDs, latency, token counts, the error flag, the run name, parameters and summary scores are still sent. The run page still shows scores, category groups and latency, and two runs sent this way on the same dataset still compare row by row. A run sent without content doesn't line up with one sent with content, because rows are matched on their input and expected value. With tracing initialized, record and scorer spans still go through your OpenTelemetry pipeline, where your collector can scrub them.

## Logging grades from your code

`logEvalGrade(user, promptVersion, score, graderName, data)` logs a grade as a `statsig::eval_result` event through the Statsig SDK, not as a span, so an OpenTelemetry collector doesn't see it. It sends `data.reasoning` and every `data.metadata` entry exactly as you pass them. Leave out text you don't want stored in Statsig, such as a judge's reasoning that quotes the user's message.

```ts
ai.logEvalGrade(user, version, 0.8, 'helpfulness', {
  sessionId,
  metadata: { judge_model: 'gpt-5-mini' },
});
```

## Community

If you need any assistance or just have a question, feel free to reach out to us on [Slack](https://statsig.com/community?ref=gh_jsm).
