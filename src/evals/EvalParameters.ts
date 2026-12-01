/**
 * A schema for one eval parameter. Any object with a `parse` method works,
 * such as a Zod 3 or Zod 4 schema with a `.default()`. The eval calls
 * `parse(undefined)` to get the parameter's value.
 */
export interface EvalParameterSchema<Output = unknown> {
  parse(input: unknown): Output;
}

export type EvalParameters = Record<string, EvalParameterSchema>;

type InferParameterValue<T> = T extends {
  parse(input: unknown, ...rest: any[]): infer Output;
}
  ? Output
  : never;

export function parseParameters<Parameters extends EvalParameters>(
  parameters: Parameters,
): InferParameters<Parameters> {
  const parsed: any = {};
  for (const key in parameters) {
    if (parameters.hasOwnProperty(key)) {
      // Parse with undefined to trigger default values
      parsed[key] = parameters[key].parse(undefined);
    }
  }
  return parsed as InferParameters<Parameters>;
}

export type InferParameters<T extends EvalParameters> = {
  [K in keyof T]: InferParameterValue<T[K]>;
};
