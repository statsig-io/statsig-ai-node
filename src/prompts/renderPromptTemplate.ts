import Mustache from 'mustache';

const MISSING = Symbol('missing');

const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

// Objects whose prototype is Object.prototype (from any realm) or null.
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

// Reads one step of a variable path: an own property of a plain object, or an
// index or the length of an array or string. Anything else, including
// inherited members, is MISSING. Getters are not run: they read as undefined.
function readMember(container: unknown, key: string): unknown {
  if (typeof container === 'string') {
    if (key === 'length') {
      return container.length;
    }
    if (ARRAY_INDEX.test(key) && Number(key) < container.length) {
      return container[Number(key)];
    }
    return MISSING;
  }
  if (container === null || typeof container !== 'object') {
    return MISSING;
  }
  if (Array.isArray(container)) {
    if (key !== 'length' && !ARRAY_INDEX.test(key)) {
      return MISSING;
    }
  } else if (!isPlainObject(container)) {
    return MISSING;
  }
  const descriptor = Object.getOwnPropertyDescriptor(container, key);
  return descriptor === undefined ? MISSING : descriptor.value;
}

// Functions are found but never called: they render as empty. Arrays are
// copied index by index with readMember, nested arrays included: Mustache
// reads the indexes of the array it gets back (value[j] in a section loop,
// join when it prints one), and a plain read runs an index getter.
function asData(
  value: unknown,
  copies: Map<unknown[], unknown[]> = new Map(),
): unknown {
  if (typeof value === 'function') {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return value;
  }
  const existing = copies.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const copy: unknown[] = [];
  copies.set(value, copy);
  const length = readMember(value, 'length') as number;
  for (let index = 0; index < length; index++) {
    const item = readMember(value, String(index));
    copy.push(item === MISSING ? undefined : asData(item, copies));
  }
  return copy;
}

function lookupIn(view: unknown, name: string): unknown {
  // As in Mustache.Context: a dotted name walks a path, and a single name is
  // read only from an object, not from a string.
  if (name.indexOf('.') > 0) {
    let value = view;
    for (const key of name.split('.')) {
      value = readMember(value, key);
      if (value === MISSING) {
        return MISSING;
      }
    }
    return value;
  }
  return typeof view === 'object' ? readMember(view, name) : MISSING;
}

// A Mustache context that resolves variables from plain data only. It keeps
// Mustache's lookup order (innermost section first, then outer ones).
class PlainDataContext extends Mustache.Context {
  push(view: unknown): Mustache.Context {
    return new PlainDataContext(view, this);
  }

  lookup(name: string): unknown {
    if (name === '.') {
      return asData(this.view);
    }
    for (
      let context: Mustache.Context | undefined = this;
      context !== undefined;
      context = context.parent
    ) {
      const value = lookupIn(context.view, name);
      if (value !== MISSING) {
        return asData(value);
      }
    }
    return undefined;
  }
}

const writer = new Mustache.Writer();

// Values are not HTML-escaped: prompts are plain text.
const RENDER_OPTIONS: Mustache.RenderOptions = {
  escape: (value: string) => value,
};

export function renderPromptTemplate(
  template: string,
  params: Record<string, unknown>,
): string {
  return writer.render(
    template,
    new PlainDataContext(params),
    undefined,
    RENDER_OPTIONS,
  );
}
