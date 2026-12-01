import { z as z3 } from 'zod/v3';
import { z as z4 } from 'zod';
import { parseParameters } from '../../evals/EvalParameters';

describe('parseParameters', () => {
  it('reads defaults from Zod 3 schemas', () => {
    const parsed = parseParameters({
      model: z3.string().default('gpt-4o'),
      temperature: z3.number().default(0.2),
    });
    const model: string = parsed.model;
    const temperature: number = parsed.temperature;
    // @ts-expect-error model is inferred as a string
    const wrong: number = parsed.model;
    expect({ model, temperature, wrong }).toEqual({
      model: 'gpt-4o',
      temperature: 0.2,
      wrong: 'gpt-4o',
    });
  });

  it('reads defaults from Zod 4 schemas', () => {
    const parsed = parseParameters({
      model: z4.string().default('gpt-4o'),
      tags: z4.array(z4.string()).default(['a']),
    });
    const model: string = parsed.model;
    const tags: string[] = parsed.tags;
    // @ts-expect-error tags is inferred as string[]
    const wrong: number = parsed.tags;
    expect({ model, tags, wrong }).toEqual({
      model: 'gpt-4o',
      tags: ['a'],
      wrong: ['a'],
    });
  });
});
