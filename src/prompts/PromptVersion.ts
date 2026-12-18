import { DynamicConfig } from '@statsig/statsig-node-core';
import { DynamicConfigRC } from '../wrappers/statsig';
import { recordPromptTemplateVariables } from '../otel/prompt-context';
import { renderPromptTemplate } from './renderPromptTemplate';

export type PromptParams = {
  [key: string]: any;
};

export type PromptMessage = {
  role: string;
  content: string;
};

export class PromptVersion {
  public readonly name: string;
  private _promptVariant: DynamicConfig | DynamicConfigRC;
  private _id: string;
  private _temperature: number;
  private _maxTokens: number;
  private _topP: number;
  private _frequencyPenalty: number;
  private _presencePenalty: number;
  private _provider: string;
  private _model: string;
  private _workflowBody: Record<string, any>;
  private _evalModel: string;
  private _type: string;
  private _aiConfigName: string;
  public readonly isLiveForUser: boolean;

  constructor(
    promptVariant: DynamicConfig | DynamicConfigRC,
    isLiveForUser: boolean,
  ) {
    this.name = promptVariant.getValue('name', '');
    this._type = promptVariant.getValue('type', '');
    this._aiConfigName = promptVariant.getValue('aiConfigName', '');
    const parts = promptVariant.name.split(':');
    this._id = parts.length > 1 ? parts[1] : '';
    this.isLiveForUser = isLiveForUser;

    this._promptVariant = promptVariant;
    this._temperature = promptVariant.getValue('temperature', null);
    this._maxTokens = promptVariant.getValue('maxTokens', null);
    this._topP = promptVariant.getValue('topP', null);
    this._frequencyPenalty = promptVariant.getValue('frequencyPenalty', null);
    this._presencePenalty = promptVariant.getValue('presencePenalty', null);
    this._provider = promptVariant.getValue('provider', null);
    this._model = promptVariant.getValue('model', null);
    this._workflowBody = promptVariant.getValue('workflowBody', null);
    this._evalModel = promptVariant.getValue('evalModel', null);
  }

  getName(): string {
    return this.name;
  }

  getID(): string {
    return this._id;
  }

  getType(): string {
    return this._type;
  }

  getPromptName(): string {
    return this._aiConfigName;
  }

  getTemperature(options?: { fallback: number }): number {
    return this._temperature ?? options?.fallback ?? 0;
  }

  getMaxTokens(options?: { fallback: number }): number {
    return this._maxTokens ?? options?.fallback ?? 0;
  }

  getTopP(options?: { fallback: number }): number {
    return this._topP ?? options?.fallback ?? 0;
  }

  getFrequencyPenalty(options?: { fallback: number }): number {
    return this._frequencyPenalty ?? options?.fallback ?? 0;
  }

  getPresencePenalty(options?: { fallback: number }): number {
    return this._presencePenalty ?? options?.fallback ?? 0;
  }

  getProvider(options?: { fallback: string }): string {
    return this._provider || options?.fallback || '';
  }

  getModel(options?: { fallback: string }): string {
    return this._model || options?.fallback || '';
  }

  getWorkflowBody(options?: {
    fallback: Record<string, any>;
  }): Record<string, any> {
    return this._workflowBody ?? options?.fallback ?? {};
  }

  getEvalModel(options?: { fallback: string }): string {
    return this._evalModel || options?.fallback || '';
  }

  getValue(
    key: string,
    fallback: boolean | number | string | object | Array<any> | null,
  ): any {
    const value = this._promptVariant.getValue(key, fallback);
    return value;
  }

  /**
   * Renders this version's messages as Mustache templates with `params`.
   *
   * Pass strings, numbers, booleans, and plain objects and arrays of them.
   * Templates read the keys of plain objects and the indexes and `length` of
   * arrays and strings. They don't read inherited members such as
   * `constructor` or the fields and methods of class instances, they don't
   * run getters, and they don't call functions: those render as empty.
   * Values are not HTML-escaped.
   */
  getPromptMessages(params: PromptParams): PromptMessage[] {
    const prompts = this._promptVariant.getValue('prompts', [
      { role: 'system', content: '' },
    ]);
    recordPromptTemplateVariables(this._id, params);

    return prompts.map((p: { role: string; content: string }) => ({
      role: p.role,
      content: renderPromptTemplate(p.content, params),
    }));
  }
}
