import type { Request, Response } from 'express';
import { PROGRESS_MIME, type ProgressEvent, type StepEvent, type StepId } from '../src/lib/progress.ts';
import type { Usage } from './model.ts';

export interface ModelHooks {
  onStage?: (detail: string) => void;
  signal?: AbortSignal;
  onChars?: (count: number) => void;
  onRetry?: (description: string) => void;
  onUsage?: (usage: Usage) => void;
}

// Only explicit opt-in changes the response. Existing JSON and PDF clients keep their contracts.
export class Progress {
  private response?: Response;
  private controller = new AbortController();
  private failed?: StepId;

  private listener?: (event: ProgressEvent) => void;

  constructor(req?: Request, res?: Response, listener?: (event: ProgressEvent) => void) {
    this.listener = listener;
    if (req?.get('accept') === PROGRESS_MIME && res) {
      this.response = res;
      res.set({
        'Content-Type': PROGRESS_MIME + '; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.on('close', () => {
        if (!res.writableEnded) this.controller.abort();
      });
    }
  }

  get streaming() {
    return !!this.response || !!this.listener;
  }
  get signal() {
    return this.controller.signal;
  }

  emit(event: ProgressEvent) {
    this.listener?.(event);
    const res = this.response;
    if (res && !res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
  }

  cancel() {
    this.controller.abort();
  }

  get failedStep() {
    return this.failed;
  }

  finish(event: Extract<ProgressEvent, { type: 'result' | 'pdf' }>) {
    this.emit(event);
    this.response?.end();
  }

  fail(message: string) {
    this.controller.abort();
    this.emit({ type: 'error', id: this.failed, message });
    this.response?.end();
  }

  async run<T>(
    id: StepId,
    detail: string,
    action: (hooks: ModelHooks) => Promise<T> | T,
    summary: (value: T) => string | Pick<StepEvent, 'detail' | 'output'>,
    model?: string,
    onUsage?: (u: Usage) => void
  ): Promise<T> {
    this.signal.throwIfAborted();
    const started = Date.now();
    const step: StepEvent = { type: 'step', id, status: 'running', detail };
    if (model) step.model = model;
    this.emit(step);
    let lastUpdate = 0;
    try {
      const result = await action({
        signal: this.signal,
        onStage: detail => {
          step.detail = detail;
          step.chars = 0;
          this.emit(step);
        },
        onChars: this.streaming
          ? (count) => {
              step.chars = count;
              if (Date.now() - lastUpdate >= 250) {
                lastUpdate = Date.now();
                this.emit(step);
              }
            }
          : undefined,
        onRetry: (description) => {
          step.retries = [...(step.retries ?? []), description];
          step.detail = description;
          this.emit(step);
        },
        onUsage: (usage) => {
          onUsage?.(usage);
          if (usage.prompt || usage.completion) step.tokens = {
            input: (step.tokens?.input ?? 0) + usage.prompt,
            output: (step.tokens?.output ?? 0) + usage.completion,
          };
        },
      });
      if (this.streaming) {
        const info = summary(result);
        this.emit({
          ...step,
          status: 'done',
          duration: Date.now() - started,
          ...(typeof info === 'string' ? { detail: info } : info),
        });
      }
      return result;
    } catch (err) {
      this.failed ??= id;
      throw err;
    }
  }
}
