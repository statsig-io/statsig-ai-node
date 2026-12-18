import { SpanStatusCode } from '@opentelemetry/api';
import { ReadableSpan, TimedEvent } from '@opentelemetry/sdk-trace-base';

// Checks what a failed span and its `statsig::gen_ai` event record about the
// exception.

export type Metadata = Record<string, string>;

/** The span's `exception` event, or undefined when it has none. */
export function exceptionEvent(span: ReadableSpan): TimedEvent | undefined {
  return span.events.find((event) => event.name === 'exception');
}

/** `exception.type` as `span.recordException` names it: the code, then the name. */
export function otelExceptionType(error: Error): string {
  const code = (error as Error & { code?: unknown }).code;
  return code ? String(code) : error.name;
}

/**
 * Expects the span to be ERROR with no status message, its `exception` event
 * to hold only `exception.type`, the event metadata to have `exception.type`
 * but no message, and the error's message to appear nowhere in the span or the
 * metadata.
 *
 * @param metadata the span's `statsig::gen_ai` event metadata, or undefined to
 * skip it
 */
export function expectOnlyTheExceptionType(
  span: ReadableSpan,
  metadata: Metadata | undefined,
  error: Error,
): void {
  expect(span.status.code).toBe(SpanStatusCode.ERROR);
  expect(span.status.message).toBeUndefined();
  expect(exceptionEvent(span)?.attributes).toEqual({
    'exception.type': otelExceptionType(error),
  });
  if (metadata) {
    expect(metadata['span.status_code']).toBe('ERROR');
    expect(metadata['exception.type']).toBe(error.name);
    expect(metadata).not.toHaveProperty('exception.message');
    expect(metadata).not.toHaveProperty('span.status_message');
  }
  expectNowhere(span, metadata, error.message);
}

/**
 * Expects the span's status message, its `exception` event and the event
 * metadata to hold the error's message, and the `exception` event its stack
 * trace.
 *
 * @param metadata the span's `statsig::gen_ai` event metadata, or undefined to
 * skip it
 */
export function expectExceptionDetails(
  span: ReadableSpan,
  metadata: Metadata | undefined,
  error: Error,
): void {
  expect(span.status).toEqual({
    code: SpanStatusCode.ERROR,
    message: error.message,
  });
  const attributes = exceptionEvent(span)?.attributes ?? {};
  expect(attributes['exception.type']).toBe(otelExceptionType(error));
  expect(attributes['exception.message']).toBe(error.message);
  expect(String(attributes['exception.stacktrace'])).toContain(error.message);
  if (metadata) {
    expect(metadata['span.status_code']).toBe('ERROR');
    expect(metadata['exception.type']).toBe(error.name);
    expect(metadata['exception.message']).toBe(error.message);
    expect(metadata['span.status_message']).toBe(error.message);
  }
}

/**
 * Expects `text` in no attribute, event attribute or status of the span, and
 * in no value of the metadata.
 */
export function expectNowhere(
  span: ReadableSpan,
  metadata: Metadata | undefined,
  text: string,
): void {
  const places: [string, unknown][] = [
    ['status.message', span.status.message],
    ...Object.entries(span.attributes).map(
      ([key, value]): [string, unknown] => [`attribute ${key}`, value],
    ),
    ...span.events.flatMap((event) =>
      Object.entries(event.attributes ?? {}).map(
        ([key, value]): [string, unknown] => [
          `${event.name} event ${key}`,
          value,
        ],
      ),
    ),
    ...Object.entries(metadata ?? {}).map(([key, value]): [string, unknown] => [
      `metadata ${key}`,
      value,
    ]),
  ];
  const holding = places
    .filter(([, value]) => value != null && String(value).includes(text))
    .map(([place]) => place);
  expect(holding).toEqual([]);
}
