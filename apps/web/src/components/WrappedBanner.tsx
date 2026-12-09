import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n';
import { useAuth, useChannel } from '../store';
import { navigate } from '../utils/helpers';
import { CURRENT_WRAPPED_EDITION, wrappedEditionLabel } from '@filadbd/shared';
import { AppEmblem } from './wrapped/marks';
import '../styles/wrapped-banner.css';
import { API_URL } from '../config';
import { trackAutoWrapped } from '../services/wrappedAutoRun';

// Retrospectiva discovery banner, a strip above the channel header. Deliberately does NOT
// import the lazy wrapped chunk (services/wrapped stays lazy) — it only needs
// to know whether this edition was generated, via the public endpoint (a
// single-row PK lookup, cheap enough to ask on every mount). The check is
// deferred so it never competes with the queue's first paint.
//
// When it shows the owner "generate your retrospective", it also starts that
// generation in the background (`auto`), so the recap is ready by the time they
// click. The server makes that idempotent (an `auto` request for a channel that
// already has one returns it as is). Not enough requests (422) or a failure just
// leave the banner as it was.
export function WrappedBanner({ channel, isOwner }: { channel: string; isOwner: boolean }) {
  const { t, locale } = useTranslation();
  const { useChannelInfo } = useChannel();
  const owner = useChannelInfo((s) => s.owner);
  const edition = CURRENT_WRAPPED_EDITION;
  const label = wrappedEditionLabel(edition, locale === 'en' ? 'en' : 'pt-BR');
  const dismissKey = `dbd-wrapped-banner-dismissed-${edition.id}`;

  const [generated, setGenerated] = useState<boolean | null>(null);
  const [payloadName, setPayloadName] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(dismissKey) === '1'; } catch { return false; }
  });

  useEffect(() => {
    let cancelled = false;
    const id = setTimeout(async () => {
      try {
        const res = await fetch(`${API_URL}/rooms/${channel.toLowerCase()}/wrapped/${edition.id}`);
        if (cancelled) return;
        setGenerated(res.ok);
        if (res.ok) {
          const data = await res.json().catch(() => null) as { wrapped?: { channel?: { displayName?: string } } } | null;
          if (cancelled) return;
          const name = data?.wrapped?.channel?.displayName || '';
          if (name) setPayloadName(name);
        }
      } catch { /* leave as-is — no banner is better than a wrong one */ }
    }, 1500);
    return () => { cancelled = true; clearTimeout(id); };
  }, [channel, edition.id]);

  const getAccessToken = useAuth((s) => s.getAccessToken);
  const autoStarted = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!isOwner || generated !== false || dismissed || autoStarted.current) return;
    autoStarted.current = true;
    const run = (async () => {
      const token = await getAccessToken();
      if (!token) return;
      try {
        // Not aborted on unmount: a click on the banner navigates to the Wrapped
        // page, which waits for this run (trackAutoWrapped) instead of starting another.
        const res = await fetch(`${API_URL}/api/wrapped/${edition.id}/generate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            auto: true,
            language: locale === 'en' ? 'en' : 'pt-BR',
            ...(import.meta.env.DEV && { channel: channel.toLowerCase() }),
          }),
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok && mounted.current) setGenerated(true);
      } catch { /* the page's button is still there */ }
    })();
    trackAutoWrapped(channel, edition.id, run);
  }, [isOwner, generated, dismissed, getAccessToken, edition.id, locale, channel]);

  if (dismissed || generated === null) return null;
  // A viewer is only told about a retrospective that exists: one they can't watch
  // and can't generate isn't worth a strip on every channel.
  if (!isOwner && !generated) return null;
  const open = () => navigate(`/${channel.toLowerCase()}/wrapped`);

  const channelName = owner?.displayName || payloadName || channel;

  const text = isOwner
    ? (generated ? t('wrapped.banner.ownerReady', { label }) : t('wrapped.banner.ownerCta', { label }))
    : t('wrapped.banner.viewerReady', { label, channel: channelName });

  return (
    <div className="wrapped-banner">
      <AppEmblem className="wrapped-banner-mark" />
      <span className="wrapped-banner-text">{text}</span>
      <button className="wrapped-banner-cta" onClick={open}>
        {generated ? t('wrapped.banner.watch') : t('wrapped.banner.generate')}
      </button>
      <button
        className="wrapped-banner-dismiss"
        aria-label={t('wrapped.banner.dismiss')}
        onClick={() => {
          setDismissed(true);
          try { localStorage.setItem(dismissKey, '1'); } catch { /* ignore */ }
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </div>
  );
}
