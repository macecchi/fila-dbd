// Wrapped ("Retrospectiva") API calls. Imported only by the lazy WrappedPage
// chunk — keep it out of the eager entry.
import { useAuth } from '../store/auth';
import type { WrappedPayload, WrappedLanguage, WrappedFeedback } from '@filadbd/shared';
import { API_URL } from '../config';

export class WrappedError extends Error {
  constructor(
    public code: 'not_generated' | 'not_enough_data' | 'daily_limit_exceeded' | 'generating' | 'auto_exhausted' | 'failed',
    public detail?: { totalRequests?: number; minRequests?: number }
  ) {
    super(code);
  }
}

async function parseWrapped(res: Response): Promise<WrappedPayload> {
  if (res.status === 404) throw new WrappedError('not_generated');
  if (res.status === 422) {
    const body = await res.json().catch(() => ({})) as { totalRequests?: number; minRequests?: number };
    throw new WrappedError('not_enough_data', body);
  }
  if (res.status === 429) throw new WrappedError('daily_limit_exceeded');
  // Another run for this room (the banner's automatic one, another window) holds
  // the claim: wait for it with waitForWrapped.
  if (res.status === 202) throw new WrappedError('generating');
  if (res.status === 409) throw new WrappedError('auto_exhausted');
  if (!res.ok) throw new WrappedError('failed');
  const data = await res.json() as { wrapped: WrappedPayload };
  return data.wrapped;
}

// The stored payload: the same for the streamer and for viewers.
export async function fetchPublicWrapped(channel: string, edition: string): Promise<WrappedPayload> {
  const res = await fetch(`${API_URL}/rooms/${channel.toLowerCase()}/wrapped/${edition}`);
  return parseWrapped(res);
}

// Local dev only: any authenticated user acts as the room owner (mirrors the
// channel page's dev bypass), so tell the API which room to target. In prod
// this is never sent and the server would ignore it anyway.
const devChannel = (channel: string): string | undefined =>
  import.meta.env.DEV ? channel.toLowerCase() : undefined;

// `language` is baked into the payload — the whole retrospective (narrative
// and UI labels) renders in it, for every viewer. `auto` is the background run
// started as soon as the owner sees the banner (the server returns a stored
// payload as is, and only tries a couple of times per channel).
export async function generateWrapped(
  edition: string, language: WrappedLanguage, channel: string, { auto = false } = {}
): Promise<WrappedPayload> {
  const token = await useAuth.getState().getAccessToken();
  if (!token) throw new WrappedError('failed');
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/wrapped/${edition}/generate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ language, channel: devChannel(channel), ...(auto && { auto: true }) }),
      // Past the server's narrative budget (75s) plus the stats and media around it.
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new WrappedError('failed');
  }
  return parseWrapped(res);
}

const WAIT_POLL_MS = 4_000;

// Waits out another run (202): asks again every few seconds as an automatic run,
// which returns the payload once it's stored, answers 202 while that run is still
// going, and takes over (or reports `auto_exhausted`) if it died or failed.
export async function waitForWrapped(
  edition: string, language: WrappedLanguage, channel: string, signal: AbortSignal
): Promise<WrappedPayload> {
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const id = setTimeout(resolve, WAIT_POLL_MS);
      signal.addEventListener('abort', () => { clearTimeout(id); reject(signal.reason); }, { once: true });
    });
    try {
      return await generateWrapped(edition, language, channel, { auto: true });
    } catch (e) {
      if (!(e instanceof WrappedError && e.code === 'generating')) throw e;
    }
  }
}

async function feedbackRequest(edition: string, channel: string, init?: RequestInit): Promise<WrappedFeedback | null> {
  const token = await useAuth.getState().getAccessToken();
  if (!token) throw new WrappedError('failed');
  const query = init ? '' : devChannel(channel) ? `?channel=${devChannel(channel)}` : '';
  const res = await fetch(`${API_URL}/api/wrapped/${edition}/feedback${query}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new WrappedError(res.status === 404 ? 'not_generated' : 'failed');
  return ((await res.json()) as { feedback: WrappedFeedback | null }).feedback;
}

// The streamer's own thumbs up/down: owner-only, kept outside the public payload.
export const fetchWrappedFeedback = (edition: string, channel: string) => feedbackRequest(edition, channel);

export const saveWrappedFeedback = (edition: string, channel: string, vote: WrappedFeedback | null) =>
  feedbackRequest(edition, channel, { method: 'PUT', body: JSON.stringify({ vote, channel: devChannel(channel) }) });
