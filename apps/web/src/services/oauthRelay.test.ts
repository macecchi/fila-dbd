import { describe, it, expect } from 'vitest';
import { oauthRedirectUri, oauthState, relayTarget } from './oauthRelay';

const PREVIEW = 'my-branch.filadbd.pages.dev';

describe('oauthRelay', () => {
  it('signs in with its own callback on production and in dev', () => {
    expect(oauthRedirectUri({ origin: 'https://filadbd.pages.dev', hostname: 'filadbd.pages.dev' })).toBe('https://filadbd.pages.dev/auth/callback');
    expect(oauthRedirectUri({ origin: 'http://localhost:5173', hostname: 'localhost' })).toBe('http://localhost:5173/auth/callback');
    expect(oauthState('nonce', 'filadbd.pages.dev')).toBe('nonce');
    expect(oauthState('nonce', 'localhost')).toBe('nonce');
  });

  it('signs in through production from a preview', () => {
    expect(oauthRedirectUri({ origin: `https://${PREVIEW}`, hostname: PREVIEW })).toBe('https://filadbd.pages.dev/auth/callback');
    expect(oauthState('nonce', PREVIEW)).toBe(`nonce@${PREVIEW}`);
  });

  it('hands the code from production back to the preview that asked', () => {
    const target = relayTarget({ hostname: 'filadbd.pages.dev', pathname: '/auth/callback', search: `?code=abc&scope=&state=nonce%40${PREVIEW}` });
    expect(target).toBe(`https://${PREVIEW}/auth/callback?code=abc&state=nonce%40${PREVIEW}`);
  });

  it('hands a refusal back too', () => {
    const target = relayTarget({ hostname: 'filadbd.pages.dev', pathname: '/auth/callback', search: `?error=access_denied&state=nonce%40${PREVIEW}` });
    expect(target).toBe(`https://${PREVIEW}/auth/callback?error=access_denied&state=nonce%40${PREVIEW}`);
  });

  it('keeps production\'s own sign-in', () => {
    expect(relayTarget({ hostname: 'filadbd.pages.dev', pathname: '/auth/callback', search: '?code=abc&state=nonce' })).toBeNull();
  });

  it.each([
    'evil.com',
    'filadbd.pages.dev.evil.com',
    'evil.com/.filadbd.pages.dev',
    'evil.com#.filadbd.pages.dev',
    'a.b.filadbd.pages.dev',
    'user:pw@x.filadbd.pages.dev',
    '.filadbd.pages.dev',
    'filadbd.pages.dev',
  ])('never hands a code to %s', (host) => {
    const search = `?code=abc&state=${encodeURIComponent(`nonce@${host}`)}`;
    expect(relayTarget({ hostname: 'filadbd.pages.dev', pathname: '/auth/callback', search })).toBeNull();
  });

  it('only relays on production\'s callback', () => {
    const search = `?code=abc&state=nonce%40${PREVIEW}`;
    expect(relayTarget({ hostname: PREVIEW, pathname: '/auth/callback', search })).toBeNull();
    expect(relayTarget({ hostname: 'filadbd.pages.dev', pathname: '/meriw_', search })).toBeNull();
  });
});
