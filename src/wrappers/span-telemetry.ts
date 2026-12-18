import { AttributeValue, Span, SpanStatusCode } from '@opentelemetry/api';

// Records a gen_ai span's attributes, status and errors on the span only, so
// they reach Statsig only through the OpenTelemetry exporter. A collector the
// customer runs can then scrub them first.
export class SpanTelemetry {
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
    private readonly maxJSONChars: number = 40_000,
    private readonly captureExceptionDetails: boolean = false,
  ) {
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
      this.span.setAttribute(key, value);
    }
  }

  public setJSON(key: string, value: any): void {
    try {
      const json = JSON.stringify(value ?? null);
      const isTruncated = json.length > this.maxJSONChars;

      this.span.setAttribute(
        key,
        isTruncated ? json.slice(0, this.maxJSONChars) + '…(truncated)' : json,
      );

      this.span.setAttribute(`${key}_len`, json.length);
    } catch {
      this.span.setAttribute(key, '[[unserializable]]');
    }
  }

  public setStatus(status: { code: SpanStatusCode; message?: string }): void {
    this.span.setStatus(status);
  }

  /**
   * Adds an `exception` event to the span. By default the event holds only
   * `exception.type`. With exception details captured, it's
   * `span.recordException`'s event, which also holds the message and stack
   * trace.
   */
  public recordException(error: any): void {
    if (this.captureExceptionDetails) {
      this.span.recordException(error);
      return;
    }
    // The type only, named the way span.recordException names it: the
    // error's code, then its name.
    const type = error?.name ?? error?.constructor?.name ?? undefined;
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

  public recordTimeToFirstToken(): void {
    const elapsed = Math.round(performance.now() - this.startTime);
    this.setAttributes({
      'statsig.gen_ai.server.time_to_first_token_ms': elapsed,
    });
  }

  /**
   * Records `error` with `recordException` and marks the span ERROR. By
   * default the status has no message. With exception details captured, its
   * message is the exception's.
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
  }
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
