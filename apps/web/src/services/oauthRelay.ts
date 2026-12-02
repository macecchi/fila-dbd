// Sign-in from a Cloudflare Pages preview.
//
// Twitch only redirects to URLs registered on the app, with no wildcards, and the Worker
// only exchanges a code issued for the production callback. A preview lives at a new
// `<hash>.filadbd.pages.dev` on every deploy, so it can register neither. It signs in
// through production instead: it asks Twitch to come back to production's callback, with
// its own host in `state`; production's page sees that host and hands `code` + `state`
// over (`relayTarget`), and the preview exchanges the code naming production's callback.
//
// Only this project's own previews are ever a target: a code handed to any other host
// would be a sign-in handed to a stranger.

export const PRODUCTION_HOST = 'filadbd.pages.dev';
const PRODUCTION_CALLBACK = `https://${PRODUCTION_HOST}/auth/callback`;
const SEPARATOR = '@';

const isPreviewHost = (hostname: string): boolean =>
  /^[a-z0-9-]+$/.test(hostname.slice(0, -PRODUCTION_HOST.length - 1)) && hostname.endsWith(`.${PRODUCTION_HOST}`);

/** The `redirect_uri` this page signs in with: its own callback, or production's from a preview. */
export function oauthRedirectUri(location: Pick<Location, 'origin' | 'hostname'>): string {
  return isPreviewHost(location.hostname) ? PRODUCTION_CALLBACK : `${location.origin}/auth/callback`;
}

/** The `state` to send: the nonce, plus this host when production has to hand the code back. */
export function oauthState(nonce: string, hostname: string): string {
  return isPreviewHost(hostname) ? `${nonce}${SEPARATOR}${hostname}` : nonce;
}

/**
 * On production's callback: the preview URL this sign-in belongs to, or null when it is
 * production's own. Carries Twitch's answer (`code` or `error`) and the `state` untouched.
 */
export function relayTarget(location: Pick<Location, 'hostname' | 'pathname' | 'search'>): string | null {
  if (location.hostname !== PRODUCTION_HOST || location.pathname !== '/auth/callback') return null;
  const params = new URLSearchParams(location.search);
  const state = params.get('state') ?? '';
  const at = state.indexOf(SEPARATOR);
  if (at < 0) return null;
  const host = state.slice(at + 1);
  if (!isPreviewHost(host)) return null;
  const out = new URLSearchParams();
  for (const key of ['code', 'error', 'state']) {
    const value = params.get(key);
    if (value) out.set(key, value);
  }
  return `https://${host}/auth/callback?${out}`;
}
