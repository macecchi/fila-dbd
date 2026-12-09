import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { hedgedNarrative, NarrativeError } from './wrapped';
import type { WrappedNarrative } from '@filadbd/shared';

const N = (title: string) => ({ personaTitle: title } as WrappedNarrative);
const opts = { maxCalls: 3, hedgeMs: 20_000, budgetMs: 75_000 };

// A call that settles when told to, and records whether it was aborted.
function deferredCalls() {
  const calls: Array<{ resolve: (n: WrappedNarrative) => void; reject: (e: unknown) => void; signal: AbortSignal }> = [];
  const call = (signal: AbortSignal) => new Promise<WrappedNarrative>((resolve, reject) => calls.push({ resolve, reject, signal }));
  return { calls, call };
}

describe('hedgedNarrative', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('makes a single call when it answers in time', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    await vi.advanceTimersByTimeAsync(10_000);
    calls[0].resolve(N('a'));
    expect((await p).narrative.personaTitle).toBe('a');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it('hedges a slow call and takes the first answer, aborting the other', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(2);
    calls[1].resolve(N('hedge'));
    expect((await p).narrative.personaTitle).toBe('hedge');
    expect(calls[0].signal.aborted).toBe(true);
  });

  it('replaces a failed call at once', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    calls[0].reject(new Error('gemini-3.6-flash: hit the token cap'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    calls[1].resolve(N('b'));
    expect((await p).narrative.personaTitle).toBe('b');
  });

  it('gives up after maxCalls failures', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    const failed = expect(p).rejects.toBeInstanceOf(NarrativeError);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(0);
      calls[i].reject(new Error('empty response'));
    }
    await failed;
    expect(calls).toHaveLength(3);
  });

  it('stops on a fatal error instead of repeating it', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    const failed = expect(p).rejects.toBeInstanceOf(NarrativeError);
    calls[0].reject(Object.assign(new Error('400 bad key'), { fatal: true }));
    await failed;
    expect(calls).toHaveLength(1);
  });

  it('gives up when the budget runs out, aborting what is still running', async () => {
    const { calls, call } = deferredCalls();
    const p = hedgedNarrative('r', call, opts);
    const failed = expect(p).rejects.toBeInstanceOf(NarrativeError);
    await vi.advanceTimersByTimeAsync(75_000);
    await failed;
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
  });
});
