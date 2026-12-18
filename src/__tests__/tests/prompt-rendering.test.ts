import Mustache from 'mustache';
import vm from 'vm';

import { PromptParams, PromptVersion } from '../../prompts/PromptVersion';

function render(template: string, params: PromptParams): string {
  const values: Record<string, unknown> = {
    prompts: [{ role: 'user', content: template }],
  };
  const config = {
    name: 'prompt_config:rendering-test',
    getValue: (key: string, fallback: unknown) => values[key] ?? fallback,
  };
  const version = new PromptVersion(config as never, false);
  return version.getPromptMessages(params)[0].content;
}

class Account {
  public email = 'ada@example.com';
  public _token = 'token-value';
  public profile = { plan: 'pro' };
  public resets = 0;
  public getterRuns = 0;

  get display(): string {
    this.getterRuns++;
    return 'display-value';
  }

  reset(): string {
    this.resets++;
    return 'reset-value';
  }

  toString(): string {
    return 'Account(ada)';
  }
}

describe('PromptVersion.getPromptMessages template variables', () => {
  afterEach(() => {
    delete (Object.prototype as Record<string, unknown>).length;
    jest.restoreAllMocks();
  });

  it('renders plain data', () => {
    const params = {
      user: { name: 'Ada' },
      items: [{ title: 'A' }, { title: 'B' }],
      tags: ['x', 'y'],
      code: 'xyz',
      count: 3,
      flag: true,
      empty: [],
      html: '<b>&</b>',
      dict: Object.assign(Object.create(null), { k: 'v' }),
      meta: { constructor: 'own-key' },
      foreign: vm.runInNewContext('({ name: "Grace", list: ["z"] })'),
    };

    expect(
      render(
        '{{user.name}} has {{items.length}} items, first {{items.0.title}}; ' +
          '{{code.length}} {{code.0}} {{count}} {{flag}}',
        params,
      ),
    ).toBe('Ada has 2 items, first A; 3 x 3 true');
    expect(
      render(
        '{{#items}}[{{title}} {{user.name}}]{{/items}}' +
          '{{#tags}}{{.}},{{/tags}}{{^empty}}none{{/empty}}{{#flag}} yes{{/flag}}',
        params,
      ),
    ).toBe('[A Ada][B Ada]x,y,none yes');
    expect(
      render(
        '{{dict.k}} {{meta.constructor}} {{foreign.name}} {{foreign.list.0}}',
        params,
      ),
    ).toBe('v own-key Grace z');
    expect(render('{{html}} {{{html}}} {{&html}}', params)).toBe(
      '<b>&</b> <b>&</b> <b>&</b>',
    );
    expect(render('{{missing}}{{user.missing}}{{items.5}}', params)).toBe('');
    const loop: unknown[] = ['x'];
    loop.push(loop);
    expect(render('{{loop}} {{loop.1.0}}', { loop })).toBe('x, x');
    // The global Mustache settings are left alone.
    expect(Mustache.render('{{html}}', params)).toBe(
      '&lt;b&gt;&amp;&lt;&#x2F;b&gt;',
    );
  });

  it('does not let a template change Object.prototype', () => {
    const params = { a: ['x'] };

    expect(render('{{#__proto__}}{{a.pop}}{{/__proto__}}', params)).toBe('');
    expect(
      render(
        '{{#a.__proto__.__proto__}}{{a.push}}{{/a.__proto__.__proto__}}',
        params,
      ),
    ).toBe('');

    expect(Object.prototype.hasOwnProperty('length')).toBe(false);
    expect(Object.keys({ x: 1 })).toEqual(['x']);
  });

  it("does not change the caller's variables", () => {
    const params = {
      a: ['x'],
      m: [
        [1, 2],
        [3, 4],
      ],
    };

    expect(render('{{a.pop}}{{a.shift}}{{#m}}{{pop}}{{/m}}', params)).toBe('');

    expect(params).toEqual({
      a: ['x'],
      m: [
        [1, 2],
        [3, 4],
      ],
    });
    expect(Object.prototype.hasOwnProperty.call(params, 'length')).toBe(false);
  });

  it.each([
    ['{{s.constructor.name}}'],
    ['{{o.constructor.name}}'],
    ['{{o.constructor}}'],
    ['{{o.toString}}'],
    ['{{toString}}'],
    ['{{o.__proto__}}'],
    ['{{#__proto__}}x{{/__proto__}}'],
    ['{{#rows}}{{join}}{{/rows}}'],
    ['{{n.constructor.name}}'],
    ['{{o.constructor.keys}}'],
  ])('renders inherited members of variables as empty: %s', (template) => {
    const params = { s: 'abc', o: { k: 'v' }, n: 1.5, rows: [['x', 'y']] };

    expect(render(template, params)).toBe('');
  });

  it('does not call functions reached through a variable', () => {
    const from = jest.spyOn(Array, 'from').mockReturnValue(['called']);

    const output = render('{{a.constructor.from}}', { a: ['x'] });
    const calls = from.mock.calls.length;
    from.mockRestore();

    expect(output).toBe('');
    expect(calls).toBe(0);
  });

  it('renders members of class instances as empty and runs none of their code', () => {
    const account = new Account();
    const params: Record<string, unknown> = { account };

    expect(
      render(
        '{{account.email}}|{{account._token}}|{{account.profile.plan}}|' +
          '{{account.display}}|{{account.reset}}|{{account.resets}}',
        params,
      ),
    ).toBe('|||||');
    expect(
      render(
        '{{#account}}[{{email}}{{display}}{{reset}}{{profile.plan}}]{{/account}}',
        params,
      ),
    ).toBe('[]');
    expect(render('{{account}}', params)).toBe('Account(ada)');

    expect(account.getterRuns).toBe(0);
    expect(account.resets).toBe(0);
    expect(Object.keys(params)).toEqual(['account']);
  });

  it('does not run getters on plain objects', () => {
    let runs = 0;
    const params = {
      o: {
        get value(): string {
          runs++;
          return 'getter-value';
        },
      },
    };

    expect(render('{{o.value}}{{#o}}{{value}}{{/o}}', params)).toBe('');
    expect(runs).toBe(0);
  });

  it.each([
    ['{{#list}}[{{.}}]{{/list}}', '[a][]'],
    ['{{list}}', 'a,'],
    ['{{#nested}}{{#.}}<{{.}}>{{/.}}{{/nested}}', '<a><>'],
    ['{{nested}}', 'a,'],
  ])(
    'does not run getters on array indexes: %s',
    (template: string, expected: string) => {
      let runs = 0;
      const list: unknown[] = ['a'];
      Object.defineProperty(list, 1, {
        enumerable: true,
        get(): string {
          runs++;
          return 'getter-value';
        },
      });

      expect(render(template, { list, nested: [list] })).toBe(expected);
      expect(runs).toBe(0);
    },
  );

  it('renders functions passed as variables as empty', () => {
    const greet = jest.fn(() => 'hi');
    const upper = jest.fn(() => (text: string) => text.toUpperCase());
    const method = jest.fn(() => 'called');
    const params = { greet, upper, o: { method }, list: [greet] };

    expect(
      render(
        '{{greet}}|{{#upper}}abc{{/upper}}|{{o.method}}|{{list.0}}|' +
          '{{#list}}{{.}}{{/list}}|{{list}}|{{^greet}}missing{{/greet}}',
        params,
      ),
    ).toBe('||||||missing');

    expect(greet).not.toHaveBeenCalled();
    expect(upper).not.toHaveBeenCalled();
    expect(method).not.toHaveBeenCalled();
  });
});
