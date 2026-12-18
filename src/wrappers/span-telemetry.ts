import {
  AttributeValue,
  context,
  Span,
  SpanStatusCode,
} from '@opentelemetry/api';
import { StatsigUser, type Statsig } from '@statsig/statsig-node-core';
import { STATSIG_ATTR_ACTIVITY_ID } from '../otel/conventions';
import {
  createResourceAttributes,
  StatsigResourceAttributes,
} from '../otel/resources';
import { getStatsigContextFromContext } from '../otel/statsig-context';

const GEN_AI_EVENT_NAME = 'statsig::gen_ai';
const PLACEHOLDER_STATSIG_USER = new StatsigUser({
  userID: 'statsig-ai-openai-wrapper',
});

export class SpanTelemetry {
  private readonly metadata: Record<string, string> = {};
  private readonly startTime: number;
  private ended = false;

  /**
   * @param captureExceptionDetails whether `recordException` and `fail` record
   * an exception's message and stack trace, as well as its type. Exception
   * text can hold user input, such as a provider error that quotes the
   * request, so leave it false unless the integrator opted in.
   */
  constructor(
    public readonly span: Span,
    private readonly spanName: string,
    private readonly maxJSONChars: number = 40_000,
    private readonly otelResourceAttributes: StatsigResourceAttributes = createResourceAttributes(),
    private readonly captureExceptionDetails: boolean = false,
  ) {
    this.metadata['span.name'] = spanName;
    const ctx = span.spanContext();
    this.metadata['span.trace_id'] = ctx.traceId;
    this.metadata['span.span_id'] = ctx.spanId;
    this.startTime = performance.now();
  }

  public setAttributes(kv: Record<string, AttributeValue | undefined>): void {
    for (const [key, value] of Object.entries(kv)) {
      if (value === undefined || value === null) {
        continue;
      }

      if (typeof value === 'object' && value !== null) {
        this.setJSON(key, value);
        continue;
      }
      this.setAttributeOnSpanAndMetadata(key, value);
    }
  }

  public setJSON(key: string, value: any): void {
    try {
      const json = JSON.stringify(value ?? null);
      const isTruncated = json.length > this.maxJSONChars;

      this.setAttributeOnSpanAndMetadata(
        key,
        isTruncated ? json.slice(0, this.maxJSONChars) + '…(truncated)' : json,
      );

      this.setAttributeOnSpanAndMetadata(`${key}_len`, json.length);
    } catch {
      this.setAttributeOnSpanAndMetadata(key, '[[unserializable]]');
    }
  }

  public setStatus(status: { code: SpanStatusCode; message?: string }): void {
    this.span.setStatus(status);
    const codeName = SpanStatusCode[status.code];
    this.metadata['span.status_code'] =
      typeof codeName === 'string' ? codeName : String(status.code);
    this.metadata['span.status_code_value'] = String(status.code);
    if (status.message) {
      this.metadata['span.status_message'] = String(status.message);
    }
  }

  /**
   * Adds an `exception` event to the span and `exception.type` to the
   * `statsig::gen_ai` event. By default the span event holds only
   * `exception.type`. With exception details captured, it's
   * `span.recordException`'s event, which also holds the message and stack
   * trace, and the `statsig::gen_ai` event gets `exception.message`.
   */
  public recordException(error: any): void {
    const type = error?.name ?? error?.constructor?.name ?? undefined;
    if (this.captureExceptionDetails) {
      this.span.recordException(error);
      const message =
        error?.message ?? (typeof error === 'string' ? error : undefined);
      if (message) {
        this.metadata['exception.message'] = String(message);
      }
    } else {
      // The type only, named the way span.recordException names it: the
      // error's code, then its name.
      const eventType =
        error !== null && typeof error === 'object' && error.code
          ? String(error.code)
          : type;
      if (eventType) {
        this.span.addEvent('exception', {
          'exception.type': String(eventType),
        });
      }
    }
    if (type) {
      this.metadata['exception.type'] = String(type);
    }
  }

  public recordTimeToFirstToken(): void {
    const elapsed = Math.round(performance.now() - this.startTime);
    this.setAttributes({
      'statsig.gen_ai.server.time_to_first_token_ms': elapsed,
    });
  }

  /**
   * Records `error` with `recordException` and marks the span ERROR. By
   * default the status has no message. With exception details captured, its
   * message is the exception's, also recorded as `span.status_message` on the
   * `statsig::gen_ai` event.
   */
  public fail(error: any): void {
    this.recordException(error);
    this.setStatus(
      this.captureExceptionDetails
        ? {
            code: SpanStatusCode.ERROR,
            message: error?.message ?? String(error),
          }
        : { code: SpanStatusCode.ERROR },
    );
  }

  public end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.span.end();
    this.logSpanEvent(this.spanName, { ...this.metadata });
  }

  private setAttributeOnSpanAndMetadata(
    key: string,
    value: AttributeValue,
  ): void {
    this.span.setAttribute(key, value);
    this.metadata[key] = attributeValueToMetadata(value);
  }

  private logSpanEvent(
    spanName: string,
    metadata: Record<string, string>,
  ): void {
    const statsig = getStatsigInstanceForLogging();
    if (!statsig) {
      console.warn(
        '[Statsig] No shared global StatsigAI instance found. Call StatsigAI.newShared() before invoking OpenAI methods to capture Gen AI telemetry.',
      );
      return;
    }

    const duration = Math.round(performance.now() - this.startTime);
    const statsigEventMetadata: Record<string, string> = {
      ...metadata,
      duration: String(duration),
    };

    const ctx = context.active();
    const statsigContext = getStatsigContextFromContext(ctx);

    const user = new StatsigUser({
      ...PLACEHOLDER_STATSIG_USER,
      userID: PLACEHOLDER_STATSIG_USER.userID ?? undefined,
      customIDs: {
        ...PLACEHOLDER_STATSIG_USER.customIDs,
        ...(this.otelResourceAttributes.service != null
          ? { service: this.otelResourceAttributes.service }
          : {}),
        ...(this.otelResourceAttributes.version != null
          ? { version: this.otelResourceAttributes.version }
          : {}),
        ...(this.otelResourceAttributes.environment != null
          ? { environment: this.otelResourceAttributes.environment }
          : {}),
        ...(statsigContext?.activityID
          ? { [STATSIG_ATTR_ACTIVITY_ID]: statsigContext.activityID }
          : {}),
      },
    });

    statsig.logEvent(user, GEN_AI_EVENT_NAME, spanName, statsigEventMetadata);
  }
}

function attributeValueToMetadata(value: AttributeValue): string {
  if (value === null || value === undefined) {
    return 'null';
  }

  if (Array.isArray(value)) {
    return safeStringify(value);
  }

  if (typeof value === 'object') {
    return safeStringify(value);
  }

  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  return String(value);
}

function safeStringify(value: any): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// Internal: logs span event to Statsig if available
// Avoids static import to prevent circular deps with index.ts
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getStatsigInstanceForLogging(): Statsig | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const module = require('..');
    const StatsigAI = module?.StatsigAI;
    if (StatsigAI?.hasShared?.()) {
      const statsigInstance = StatsigAI.shared();
      return statsigInstance.getStatsig();
    }
  } catch (err) {
    console.warn(
      '[Statsig] Unable to retrieve Statsig instance for span logging.',
      err instanceof Error ? err.message : err,
    );
  }

  return null;
}

export class TelemetryStream<T> implements AsyncIterable<T> {
  constructor(
    private source: AsyncIterable<T>,
    private telemetry: SpanTelemetry,
    private onData: (telemetry: SpanTelemetry, items: T[]) => void,
  ) {}

  async *[Symbol.asyncIterator]() {
    let first = true;
    const all: T[] = [];
    try {
      for await (const item of this.source) {
        if (first) {
          this.telemetry.recordTimeToFirstToken();
          first = false;
        }
        all.push(item);
        yield item;
      }
      this.onData(this.telemetry, all);
      this.telemetry.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      this.telemetry.fail(e);
      throw e;
    } finally {
      this.telemetry.end();
    }
  }
}
