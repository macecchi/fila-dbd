import { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect, type ReactNode } from 'react';
import { toast } from 'sonner';
import { renderSVG as renderQrSvg } from 'uqr';
import { useAuth } from '../../store';
import { useTranslation, tLocale, type Locale } from '../../i18n';
import { navigate } from '../../utils/helpers';
import { getCharacterPortrait, getCharacterPortraitLarge, tryLocalMatch } from '../../data/characters';
import { CURRENT_WRAPPED_EDITION, WRAPPED_MIN_BUILDS, getWrappedEdition, type WrappedPayload, type WrappedLanguage, type WrappedFeedback } from '@filadbd/shared';
import { fetchPublicWrapped, generateWrapped, waitForWrapped, fetchWrappedFeedback, saveWrappedFeedback, WrappedError } from '../../services/wrapped';
import { AppToaster } from '../AppToaster';
import { track } from '../../services/analytics';
import { AppEmblem, ReachingLimbs, SplitDial } from './marks';
import { PRODUCTION_HOST } from '../../services/oauthRelay';
import '../../styles/wrapped.css';

const base = import.meta.env.BASE_URL;
// This page's toasts, dismissed when it unmounts (others, like "what's new", stay).
const WRAPPED_TOASTS = ['wrapped-feedback', 'wrapped-copied'] as const;

function Thumb({ down }: { down?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" style={down ? { transform: 'scaleY(-1)' } : undefined}>
      <path
        d="M7 10.5V20H4V10.5h3Zm2 9.5h7.6a2 2 0 0 0 2-1.6l1.3-6.2A2 2 0 0 0 18 9.8h-4.6l.7-3.6A1.8 1.8 0 0 0 12.4 4L9 10.2V20Z"
        fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"
      />
    </svg>
  );
}

// The streamer's thumbs up/down at the end of their own recap, saved on the wrapped row.
function FeedbackVote({ wt, channel, edition }: { wt: (key: any) => string; channel: string; edition: string }) {
  const [vote, setVote] = useState<WrappedFeedback | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let alive = true;
    fetchWrappedFeedback(edition, channel)
      .then((v) => { if (alive) setVote(v); })
      .catch(() => {})
      .finally(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, [edition, channel]);

  const choose = async (pick: WrappedFeedback) => {
    const previous = vote;
    const next = previous === pick ? null : pick;
    setVote(next);
    try {
      await saveWrappedFeedback(edition, channel, next);
      track('fila_wrapped_feedback', { channel: channel.toLowerCase(), vote: next });
    } catch {
      setVote(previous);
      toast.error(wt('wrapped.feedbackFailed'), { id: WRAPPED_TOASTS[0] });
    }
  };

  return (
    <div className="wr-feedback" onClick={(e) => e.stopPropagation()} data-loaded={loaded || undefined}>
      <span className="wr-feedback-label" id="wr-feedback-label">{wt('wrapped.feedbackTitle')}</span>
      <div className="wr-feedback-votes" role="group" aria-labelledby="wr-feedback-label">
        {(['up', 'down'] as const).map((v) => (
          <button
            key={v}
            className="wr-feedback-vote"
            aria-pressed={vote === v}
            aria-label={wt(v === 'up' ? 'wrapped.feedbackUp' : 'wrapped.feedbackDown')}
            disabled={!loaded}
            onClick={() => choose(v)}
          >
            <Thumb down={v === 'down'} />
          </button>
        ))}
      </div>
    </div>
  );
}

const FIT_MIN_PX = 10;

// Shrinks the stage's font-size (every slide is sized in em) until the current slide fits
// between the top bar and the tap hint, so no window size ever needs a scroll.
function useFitStage(stageRef: React.RefObject<HTMLDivElement | null>, slideKey: string) {
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const slide = stage?.querySelector<HTMLElement>(':scope > .wrapped-slide, :scope > .wrapped-status');
    if (!stage || !slide) return;
    let frame = 0;
    const fit = () => {
      stage.style.fontSize = '';
      const cs = getComputedStyle(stage);
      const avail = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      let size = parseFloat(cs.fontSize);
      for (let i = 0; i < 8 && slide.offsetHeight > avail && size > FIT_MIN_PX; i++) {
        size = Math.max(FIT_MIN_PX, Math.floor(size * Math.min(0.97, avail / slide.offsetHeight) * 10) / 10);
        stage.style.fontSize = `${size}px`;
      }
    };
    fit();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    ro.observe(stage);
    ro.observe(slide);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [stageRef, slideKey]);
}

// Desktop/laptop pointers can't tap-navigate to the phone-only export flow —
// they get a QR to scan with their phone instead. Touch devices (the phone
// itself) jump straight to the route.
function hasFinePointer(): boolean {
  return typeof matchMedia !== 'undefined' && matchMedia('(pointer: fine)').matches;
}

// Share popover attached to both the floating pill and the finale button:
// copy link, native share (when available), and the video-export entry point
// (QR on desktop, direct navigation on touch devices).
function SharePopover({
  wt,
  exportUrl,
  onCopyLink,
  canNativeShare,
  onNativeShare,
  onNavigateExport,
  align,
}: {
  wt: (key: any, params?: Record<string, string | number>) => string;
  exportUrl: string;
  onCopyLink: () => void;
  canNativeShare: boolean;
  onNativeShare: () => void;
  onNavigateExport: () => void;
  align: 'float' | 'finale';
}) {
  // Desktop (fine pointer): the QR is always visible in the open popover —
  // no extra click. Touch devices navigate straight to the export page.
  const fine = hasFinePointer();
  const qrSvg = useMemo(() => (fine ? renderQrSvg(exportUrl, { border: 1 }) : ''), [fine, exportUrl]);

  return (
    <div className={`wr-share-menu wr-share-menu--${align}`} onClick={(e) => e.stopPropagation()}>
      <button className="wr-share-menu-item" onClick={onCopyLink}>{wt('wrapped.share.copyLink')}</button>
      {canNativeShare && <button className="wr-share-menu-item" onClick={onNativeShare}>{wt('wrapped.share')}</button>}
      {fine ? (
        <div className="wr-share-qr">
          <span className="wr-share-qr-title">{wt('wrapped.share.video')}</span>
          <div className="wr-share-qr-code" dangerouslySetInnerHTML={{ __html: qrSvg }} />
          <span className="wr-share-qr-hint">{wt('wrapped.share.scanHint')}</span>
        </div>
      ) : (
        <button className="wr-share-menu-item" onClick={onNavigateExport}>{wt('wrapped.share.video')}</button>
      )}
    </div>
  );
}

type PageState =
  | { phase: 'loading' }
  | { phase: 'not-generated' }
  | { phase: 'generate-cta'; failed?: boolean }
  | { phase: 'generating' }
  | { phase: 'not-enough-data'; total: number; min: number }
  | { phase: 'error' }
  | { phase: 'ready'; payload: WrappedPayload };

interface Slide {
  key: string;
  render: () => ReactNode;
}

// Perk-tier roman numerals — DBD's own ranking vocabulary.
const ROMAN = ['I', 'II', 'III', 'IV', 'V'];

const MONTH_NAMES_PT = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MONTH_NAMES_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function monthParts(month: string, locale: string): { name: string; year: string } {
  const idx = parseInt(month.slice(5, 7), 10) - 1;
  const names = locale === 'en' ? MONTH_NAMES_EN : MONTH_NAMES_PT;
  return { name: names[idx] ?? month, year: month.slice(0, 4) };
}

function formatDay(date: string, locale: string): string {
  const [y, m, d] = date.split('-');
  return locale === 'en' ? `${MONTH_NAMES_EN[parseInt(m, 10) - 1]} ${parseInt(d, 10)}, ${y}` : `${parseInt(d, 10)} de ${MONTH_NAMES_PT[parseInt(m, 10) - 1]} de ${y}`;
}

// Large (lg/) portraits may not exist for every character (freshly added
// ones the scrape hasn't picked up yet, or future data). Degrade to the
// small queue-avatar portrait rather than a broken image.
function fallbackToSmall(smallSrc: string) {
  return (e: React.SyntheticEvent<HTMLImageElement>) => {
    if (e.currentTarget.src !== window.location.origin + smallSrc && !e.currentTarget.src.endsWith(smallSrc)) {
      e.currentTarget.src = smallSrc;
    }
  };
}

// A character by name alone (an AI highlight names one without its role).
function portraitsByName(name: string | undefined): { small?: string; large?: string } {
  for (const type of ['killer', 'survivor'] as const) {
    const small = getCharacterPortrait(name, type);
    if (small) return { small, large: getCharacterPortraitLarge(name, type) };
  }
  return {};
}

// Number pop-in (transitions.dev): every displayed number reveals digit by
// digit, each popping in with a staggered overshoot. Keying each char by its
// value makes the animation re-run when the text changes .
function PopDigits({ value, delay = 0, step = 0.07 }: { value: string | number; delay?: number; step?: number }) {
  const chars = String(value).split('');
  return (
    <span className="wr-pop-num" aria-label={String(value)}>
      {chars.map((c, i) => (
        <span key={`${i}-${c}`} className="wrapped-digit" style={{ animationDelay: `${delay + i * step}s` }} aria-hidden="true">{c === ' ' || c === ' ' ? ' ' : c}</span>
      ))}
    </span>
  );
}

const EASE_OUT_EXPO = (p: number) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p));

// Count-up number: starts at 0 and climbs to the target in quick eased steps;
// every digit that changes on a tick remounts (char-keyed) and replays the
// pop-in, so the number visibly "picks up" like the transitions.dev demo.
function PopNumber({ n, format = String, delay = 0.15, duration = 1100 }: {
  n: number;
  format?: (v: number) => string;
  delay?: number;
  duration?: number;
}) {
  const [display, setDisplay] = useState(0);
  useEffect(() => {
    if (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setDisplay(n);
      return;
    }
    const STEP = 90;
    const steps = Math.max(1, Math.round(duration / STEP));
    let i = 0;
    let interval: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout(() => {
      interval = setInterval(() => {
        i += 1;
        setDisplay(i >= steps ? n : Math.round(n * EASE_OUT_EXPO(i / steps)));
        if (i >= steps) clearInterval(interval);
      }, STEP);
    }, delay * 1000);
    return () => { clearTimeout(timeout); if (interval) clearInterval(interval); };
  }, [n, delay, duration]);
  return (
    // Hidden sizer holds the FINAL value so the box never resizes while the
    // count runs — otherwise everything around the number shifts as digits
    // are added. The live digits animate in an overlay on top of it.
    <span className="wr-pop-num" aria-label={format(n)}>
      <span className="wr-pop-sizer" aria-hidden="true">{format(n)}</span>
      <span className="wr-pop-live" aria-hidden="true">
        {format(display).split('').map((c, i) => (
          <span key={`${i}-${c}`} className="wrapped-digit wrapped-digit--tick">{c === ' ' || c === ' ' ? ' ' : c}</span>
        ))}
      </span>
    </span>
  );
}

// Big stat counted up digit-by-digit.
function BigNumber({ value, format }: { value: number; format: (v: number) => string }) {
  return (
    <div className="wr-giant-number">
      <PopNumber n={value} format={format} delay={0.25} duration={1400} />
    </div>
  );
}

export function WrappedPage({ channel }: { channel: string }) {
  const { t, locale } = useTranslation();
  const { isAuthenticated, user, login } = useAuth();
  // Dev bypass mirrors ChannelContext's isOwnChannel: locally, any logged-in
  // user is treated as the owner of every channel.
  const isOwner = isAuthenticated && !!user &&
    (import.meta.env.DEV || user.login.toLowerCase() === channel.toLowerCase());
  const edition = CURRENT_WRAPPED_EDITION.id;

  const [state, setState] = useState<PageState>({ phase: 'loading' });
  const [index, setIndex] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    stageRef.current?.scrollTo(0, 0);
  }, [index]);
  useFitStage(stageRef, `${state.phase}:${index}`);
  const [generatingMsg, setGeneratingMsg] = useState(0);
  // Language the retrospective will be generated in (owner picks on the CTA).
  const [genLang, setGenLang] = useState<WrappedLanguage>(locale);

  // Once generated, the whole page renders in the payload's language — the
  // narrative is baked in one language, so the UI labels must match it for
  // every viewer, whatever their app locale. Older payloads are pt-BR.
  const pageLang: Locale = state.phase === 'ready' ? (state.payload.language ?? 'pt-BR') : locale;
  const wt = useCallback(
    (key: Parameters<typeof t>[0], params?: Record<string, string | number>) => tLocale(pageLang, key, params),
    [pageLang]
  );

  // Runs a generation to its end: waits out another run that holds the room's
  // claim (the banner's automatic one, usually), and lands on the page state for
  // whatever happened. `manual` is a click on the button, whose failure says so.
  const runGeneration = useCallback(async (
    start: () => Promise<WrappedPayload>, signal: AbortSignal, manual: boolean
  ) => {
    setState({ phase: 'generating' });
    try {
      let payload: WrappedPayload;
      try {
        payload = await start();
      } catch (e) {
        if (!(e instanceof WrappedError && e.code === 'generating')) throw e;
        payload = await waitForWrapped(edition, genLang, channel, signal);
      }
      if (signal.aborted) return;
      setState({ phase: 'ready', payload });
      setIndex(0);
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof WrappedError && e.code === 'not_enough_data') {
        setState({ phase: 'not-enough-data', total: e.detail?.totalRequests ?? 0, min: e.detail?.minRequests ?? 10 });
      } else {
        // An automatic run that gave up (or was never allowed) just leaves the button.
        setState({ phase: 'generate-cta', failed: manual || !(e instanceof WrappedError && e.code === 'auto_exhausted') });
      }
    }
  }, [edition, genLang, channel]);

  // Aborted on unmount and channel change, so a wait never lands on another page.
  const runAbort = useRef<AbortController | null>(null);
  const nextRunSignal = () => {
    runAbort.current?.abort();
    runAbort.current = new AbortController();
    return runAbort.current.signal;
  };
  useEffect(() => () => runAbort.current?.abort(), []);
  // Leaving the page takes its own toasts along instead of handing them to the queue's.
  useEffect(() => () => { WRAPPED_TOASTS.forEach((id) => toast.dismiss(id)); }, []);

  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'loading' });
    const load = async () => {
      try {
        const payload = await fetchPublicWrapped(channel, edition);
        if (!cancelled) setState({ phase: 'ready', payload });
      } catch (e) {
        if (cancelled) return;
        if (e instanceof WrappedError && e.code === 'not_generated') {
          if (!isOwner) return setState({ phase: 'not-generated' });
          // The owner never waits on a button: this is the same automatic run the
          // banner starts (or joins it, if the banner's is still going).
          const signal = nextRunSignal();
          runGeneration(() => generateWrapped(edition, locale, channel, { auto: true }), signal, false);
        } else {
          setState({ phase: 'error' });
        }
      }
    };
    load();
    return () => { cancelled = true; runAbort.current?.abort(); };
    // Not on locale/runGeneration: only a channel change reloads.
  }, [channel, edition, isOwner]);

  useEffect(() => {
    if (state.phase !== 'generating') return;
    const id = setInterval(() => setGeneratingMsg((m) => (m + 1) % 3), 2200);
    return () => clearInterval(id);
  }, [state.phase]);

  const handleGenerate = useCallback(() => {
    const signal = nextRunSignal();
    runGeneration(() => generateWrapped(edition, genLang, channel), signal, true);
  }, [edition, genLang, channel, runGeneration]);

  const shareUrl = `${window.location.origin}${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped`;
  const exportUrl = `${window.location.origin}${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped/export`;
  const canNativeShare = typeof navigator !== 'undefined' && !!navigator.share;

  const [shareOpenFloat, setShareOpenFloat] = useState(false);
  const [shareOpenFinale, setShareOpenFinale] = useState(false);
  const floatShareRef = useRef<HTMLDivElement>(null);
  const finaleShareRef = useRef<HTMLDivElement>(null);

  // Close whichever popover is open on an outside click — the popovers
  // themselves stopPropagation so their own clicks don't trigger this.
  useEffect(() => {
    if (!shareOpenFloat && !shareOpenFinale) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (shareOpenFloat && floatShareRef.current && !floatShareRef.current.contains(target)) setShareOpenFloat(false);
      if (shareOpenFinale && finaleShareRef.current && !finaleShareRef.current.contains(target)) setShareOpenFinale(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [shareOpenFloat, shareOpenFinale]);

  const copyLink = useCallback(async () => {
    await navigator.clipboard.writeText(shareUrl);
    toast.success(t('wrapped.copied'), { id: WRAPPED_TOASTS[1] });
    setShareOpenFloat(false);
    setShareOpenFinale(false);
  }, [shareUrl, t]);

  const nativeShare = useCallback(async () => {
    const payload = state.phase === 'ready' ? state.payload : null;
    const title = payload ? `${payload.editionLabel} — ${payload.channel.displayName} — Fila DBD` : 'Fila DBD';
    try {
      await navigator.share({ title, url: shareUrl });
    } catch { /* user cancelled */ }
    setShareOpenFloat(false);
    setShareOpenFinale(false);
  }, [shareUrl, state]);

  const navigateToExport = useCallback(() => {
    setShareOpenFloat(false);
    setShareOpenFinale(false);
    navigate(`${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped/export`);
  }, [channel]);

  const goToQueue = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    navigate(`/${channel.toLowerCase()}`);
  }, [channel]);

  const slides = useMemo<Slide[]>(() => {
    if (state.phase !== 'ready') return [];
    const { payload } = state;
    const { stats } = payload;
    const vodThumb = payload.media?.vodThumbs?.[0];
    // Same as pageLang — every slide renders in the payload's baked language.
    const lang: Locale = payload.language ?? 'pt-BR';
    // The LLM prose sometimes carries bare digits ("1361 requests") — add the
    // locale's thousands separator to every standalone number, leaving years
    // untouched and never rewriting usernames.
    const localizeDigits = (s: string) => s.replace(/(?<![\d.,])\d{4,}(?![\d.,])/g, (m) => {
      const n = parseInt(m, 10);
      return n >= 1900 && n <= 2099 ? m : n.toLocaleString(lang);
    });
    const narrative: typeof payload.narrative = JSON.parse(
      JSON.stringify(payload.narrative),
      (k, v) => (typeof v === 'string' && k !== 'name' ? localizeDigits(v) : v)
    );
    const built: Slide[] = [];

    // Locale-aware digits everywhere the component renders a number itself.
    const fmt = (n: number) => n.toLocaleString(lang);
    // Twitch avatar for a featured username (absent on older cached payloads).
    const avatarFor = (name: string) => payload.userAvatars?.[name.trim().toLowerCase()];
    // Proportional rank bar, rarity-tinted via the row's wr-rar-N class.
    const rankBar = (count: number, max: number) => (
      <span className="wr-rank-bar" style={{ width: `${Math.max((count / Math.max(max, 1)) * 100, 2)}%` }} aria-hidden="true" />
    );
    // Translated count label ("104 pedidos") with the number itself swapped
    // for pop-in digits: interpolate with the raw count (correct plural),
    // then splice locale-formatted PopDigits where the digits landed.
    const popCount = (key: Parameters<typeof wt>[0], n: number): ReactNode => {
      const s = wt(key, { count: n });
      const idx = s.indexOf(String(n));
      if (idx < 0) return s;
      return (
        <>
          {s.slice(0, idx)}
          <PopNumber n={n} format={fmt} />
          {s.slice(idx + String(n).length)}
        </>
      );
    };

    // "Retrospectiva 2026.1" → stacked wordmark + edition number.
    const labelWords = payload.editionLabel.split(' ');
    const editionNo = labelWords.length > 1 && /[\d.]/.test(labelWords[labelWords.length - 1]) ? labelWords[labelWords.length - 1] : '';
    const editionName = editionNo ? labelWords.slice(0, -1).join(' ') : payload.editionLabel;

    built.push({
      key: 'intro',
      render: () => (
        <div className="wr-poster wr-intro">
          {payload.channel.bannerUrl && (
            <div className="wr-intro-banner" style={{ backgroundImage: `url(${payload.channel.bannerUrl})` }} aria-hidden="true" />
          )}
          <AppEmblem className="wr-intro-logo" />
          <div className="wr-intro-head">
            {payload.channel.avatarUrl && <img className="wr-intro-avatar" src={payload.channel.avatarUrl} alt="" />}
            <span className="wr-eyebrow">{payload.channel.displayName}</span>
          </div>
          <h1 className="wr-intro-title">
            <span className="wr-intro-title-name">{editionName}</span>
            {editionNo && <span className="wr-intro-title-no">{editionNo}</span>}
          </h1>
          <p className="wr-lore wr-intro-caption">{narrative.intro}</p>
        </div>
      ),
    });

    // Analyzed period, shown beside the requests label. Edition 1 starts in
    // 2000 (all history) — render that as "until <last covered month>".
    const edMeta = getWrappedEdition(payload.edition);
    let period = '';
    if (edMeta) {
      const ey = parseInt(edMeta.end.slice(0, 4), 10);
      const em = parseInt(edMeta.end.slice(5, 7), 10);
      // `end` is exclusive — the last covered month is the one before it.
      const lastYM = em === 1 ? `${ey - 1}-12` : `${ey}-${String(em - 1).padStart(2, '0')}`;
      const endP = monthParts(lastYM, lang);
      if (parseInt(edMeta.start.slice(0, 4), 10) <= 2000) {
        period = wt('wrapped.periodUntil', { month: endP.name, year: endP.year });
      } else {
        const startP = monthParts(edMeta.start.slice(0, 7), lang);
        period = `${startP.name} ${startP.year} – ${endP.name} ${endP.year}`;
      }
    }

    // Payloads from before the played count was dropped may cite it in this caption.
    const totalsCaption = 'doneRequests' in stats ? undefined : narrative.captions.totals;
    built.push({
      key: 'totals',
      render: () => (
        <div className="wr-poster wr-totals">
          <span className="wr-eyebrow">{wt('wrapped.totalsTitle')}</span>
          <BigNumber value={stats.totalRequests} format={fmt} />
          <div className="wr-totals-label">
            {wt('wrapped.requestsLabel')}
            {period && <span className="wr-totals-period">{period}</span>}
          </div>
          <dl className="wr-tally">
            <div className="wr-tally-row"><dt>{wt('wrapped.peopleLabel')}</dt><dd><PopNumber n={stats.distinctRequesters} format={fmt} /></dd></div>
            <div className="wr-tally-row"><dt>{wt('wrapped.charactersLabel')}</dt><dd><PopNumber n={stats.distinctCharacters} format={fmt} /></dd></div>
          </dl>
          {totalsCaption && <p className="wr-lore">{totalsCaption}</p>}
        </div>
      ),
    });

    const champions: Array<{ key: string; title: string; kind: 'killer' | 'survivor'; list: typeof stats.topKillers; cap?: string }> = [];
    if (stats.topKillers[0]) champions.push({ key: 'topKiller', title: wt('wrapped.topKillerTitle'), kind: 'killer', list: stats.topKillers, cap: narrative.captions.topKiller });
    if (stats.topSurvivors[0]) champions.push({ key: 'topSurvivor', title: wt('wrapped.topSurvivorTitle'), kind: 'survivor', list: stats.topSurvivors, cap: narrative.captions.topSurvivor });

    for (const ch of champions) {
      const top = ch.list[0];
      const portraitSmall = getCharacterPortrait(top.character, ch.kind);
      const portraitLarge = getCharacterPortraitLarge(top.character, ch.kind);
      built.push({
        key: ch.key,
        render: () => (
          <div className={`wr-poster wr-champ wr-champ--${ch.kind}`}>
            <span className="wr-eyebrow">{ch.title}</span>
            <div className="wr-champ-hero">
              <div className="wr-frame wr-champ-frame">
                <AppEmblem className="wr-frame-logo" />
                {portraitLarge && portraitSmall && (
                  <img className="wr-frame-img" src={portraitLarge} onError={fallbackToSmall(portraitSmall)} alt={top.character} />
                )}
              </div>
              <div className="wr-champ-titleblock">
                <h2 className="wr-champ-name">{top.character}</h2>
                <div className="wr-champ-count">{popCount('wrapped.requestersCount', top.count)}</div>
              </div>
            </div>
            <ol className="wr-ranks">
              {ch.list.slice(1).map((k, i) => {
                const thumb = getCharacterPortrait(k.character, ch.kind);
                return (
                  <li key={k.character} className={`wr-rank wr-rar-${i + 2}`}>
                    <span className="wr-rank-pos"><b>{ROMAN[i + 1]}</b></span>
                    {thumb && <img className="wr-rank-thumb" src={thumb} alt="" />}
                    <span className="wr-rank-name">{k.character}</span>
                    <span className="wr-rank-count"><PopNumber n={k.count} format={fmt} /></span>
                    {rankBar(k.count, top.count)}
                  </li>
                );
              })}
            </ol>
            {ch.cap && <p className="wr-lore wr-champ-caption">{ch.cap}</p>}
          </div>
        ),
      });
    }

    const typed = stats.killerCount + stats.survivorCount;
    if (typed > 0) {
      const killerPct = Math.round((stats.killerCount / typed) * 100);
      built.push({
        key: 'ratio',
        render: () => (
          <div className="wr-poster wr-ratio">
            <span className="wr-eyebrow">{wt('wrapped.ratioTitle')}</span>
            <div className="wr-ratio-body">
              <SplitDial killerPct={killerPct}>
                <span className="wr-dial-pct"><PopNumber n={Math.max(killerPct, 100 - killerPct)} /><em>%</em></span>
                <span className="wr-dial-label">{killerPct >= 50 ? wt('wrapped.ratioKillers') : wt('wrapped.ratioSurvivors')}</span>
              </SplitDial>
              <dl className="wr-ratio-legend">
                <div className="wr-ratio-side wr-ratio-side--killer">
                  <dt>{wt('wrapped.ratioKillers')}</dt>
                  <dd><PopNumber n={killerPct} /><em>%</em></dd>
                  <span className="wr-ratio-n">{fmt(stats.killerCount)}</span>
                </div>
                <div className="wr-ratio-side wr-ratio-side--survivor">
                  <dt>{wt('wrapped.ratioSurvivors')}</dt>
                  <dd><PopNumber n={100 - killerPct} /><em>%</em></dd>
                  <span className="wr-ratio-n">{fmt(stats.survivorCount)}</span>
                </div>
              </dl>
            </div>
            {narrative.captions.ratio && <p className="wr-lore">{narrative.captions.ratio}</p>}
          </div>
        ),
      });
    }

    if (stats.topRequesters.length > 0) {
      built.push({
        key: 'requesters',
        render: () => (
          <div className="wr-poster wr-requesters">
            <span className="wr-eyebrow">{wt('wrapped.requestersTitle')}</span>
            <ol className="wr-ranks wr-ranks--people">
              {stats.topRequesters.map((r, i) => {
                const avatar = avatarFor(r.donor);
                const max = Math.max(...stats.topRequesters.map((x) => x.count));
                return (
                  <li key={r.donor} className={`wr-rank wr-rar-${i + 1}`}>
                    <span className="wr-rank-pos"><b>{ROMAN[i]}</b></span>
                    {avatar && <img className="wr-rank-thumb" src={avatar} alt="" />}
                    <span className="wr-rank-name">{r.donor}</span>
                    <span className="wr-rank-count">{popCount('wrapped.requestersCount', r.count)}</span>
                    {rankBar(r.count, max)}
                  </li>
                );
              })}
            </ol>
            {narrative.captions.requesters && <p className="wr-lore">{narrative.captions.requesters}</p>}
          </div>
        ),
      });
    }

    // Where requests come from, for a channel that really uses more than one source:
    // counted from the requests themselves, never from what is switched on in settings.
    const sourceRows = (['donation', 'resub', 'chat', 'manual'] as const)
      .map((key) => ({ key, count: stats.sources?.[key] ?? 0 }))
      .filter((r) => r.count > 0)
      .sort((a, b) => b.count - a.count);
    if (sourceRows.length > 1) {
      const sourceTotal = sourceRows.reduce((sum, r) => sum + r.count, 0);
      const top = sourceRows[0];
      const pct = (n: number) => Math.round((n / sourceTotal) * 100);
      built.push({
        key: 'sources',
        render: () => (
          <div className="wr-poster wr-sources">
            <span className="wr-eyebrow">{wt('wrapped.sourcesTitle')}</span>
            <div className="wr-sources-top">
              <div className="wr-sources-name">{wt(`wrapped.source.${top.key}`)}</div>
              <div className="wr-sources-share">{wt('wrapped.sourcesShare', { pct: pct(top.count) })}</div>
            </div>
            <ol className="wr-sources-list">
              {sourceRows.map((r, i) => (
                <li key={r.key} className={`wr-source${i === 0 ? ' is-top' : ''}`}>
                  <span className="wr-source-name">{wt(`wrapped.source.${r.key}`)}</span>
                  <span className="wr-source-count">{popCount('wrapped.requestersCount', r.count)}</span>
                  <span className="wr-source-pct">{pct(r.count)}%</span>
                  <span className="wr-source-track" aria-hidden="true">
                    <i style={{ transform: `scaleX(${Math.max(r.count / top.count, 0.015)})`, animationDelay: `${0.3 + i * 0.1}s` }} />
                  </span>
                </li>
              ))}
            </ol>
            {narrative.captions.sources && <p className="wr-lore">{narrative.captions.sources}</p>}
          </div>
        ),
      });
    }

    const builds = stats.builds;
    if (builds && builds.count >= WRAPPED_MIN_BUILDS) {
      const themes = narrative.buildThemes ?? [];
      const topBuildCount = builds.topCharacters[0]?.count ?? 1;
      built.push({
        key: 'builds',
        render: () => (
          <div className="wr-poster wr-builds">
            <span className="wr-eyebrow">{wt('wrapped.buildsTitle')}</span>
            <div className="wr-sources-top">
              <div className="wr-sources-name"><PopNumber n={builds.count} format={fmt} /></div>
              <div className="wr-sources-share">{wt('wrapped.buildsLabel', { count: builds.count })}</div>
            </div>
            {builds.topCharacters.length > 0 && (
              <ol className="wr-ranks">
                {builds.topCharacters.map((c, i) => {
                  const thumb = getCharacterPortrait(c.character, c.type);
                  return (
                    <li key={c.character} className={`wr-rank wr-rar-${i + 1}`}>
                      <span className="wr-rank-pos"><b>{ROMAN[i]}</b></span>
                      {thumb && <img className="wr-rank-thumb" src={thumb} alt="" />}
                      <span className="wr-rank-name">{c.character}</span>
                      <span className="wr-rank-count">{popCount('wrapped.buildsCount', c.count)}</span>
                      {rankBar(c.count, topBuildCount)}
                    </li>
                  );
                })}
              </ol>
            )}
            {themes.length > 0 && (
              <div className="wr-build-themes">
                <span className="wr-build-themes-label">{wt('wrapped.buildsThemes')}</span>
                <ul>
                  {themes.map((theme) => <li key={theme}>{theme}</li>)}
                </ul>
              </div>
            )}
            {builds.topRequester && (
              <dl className="wr-tally">
                <div className="wr-tally-row">
                  <dt>{wt('wrapped.buildsTopRequester')}</dt>
                  <dd>{builds.topRequester.donor}</dd>
                </div>
              </dl>
            )}
            {narrative.captions.builds && <p className="wr-lore">{narrative.captions.builds}</p>}
          </div>
        ),
      });
    }

    const peakMonth = stats.monthly.length > 1
      ? stats.monthly.reduce((a, b) => (b.count > a.count ? b : a))
      : null;
    if (peakMonth || stats.busiestDay) {
      const mp = peakMonth ? monthParts(peakMonth.month, lang) : null;
      // The last two years at most: every bar has to stay wide enough to read on a phone.
      const months = stats.monthly.slice(-24);
      const monthMax = Math.max(1, ...months.map((m) => m.count));
      built.push({
        key: 'timeline',
        render: () => (
          <div className="wr-poster wr-timeline">
            {vodThumb && <div className="wr-vod-backdrop" style={{ backgroundImage: `url(${vodThumb})` }} aria-hidden="true" />}
            <span className="wr-eyebrow">{wt('wrapped.timelineTitle')}</span>
            {mp && peakMonth && (
              <div className="wr-timeline-peak">
                <div className="wr-timeline-month">{mp.name}</div>
                <div className="wr-timeline-count">
                  {popCount('wrapped.requestersCount', peakMonth.count)}
                  <span className="wr-timeline-year">{mp.year}</span>
                </div>
              </div>
            )}
            {months.length > 2 && (
              <div className="wr-months" aria-hidden="true">
                {months.map((m, i) => (
                  <div key={m.month} className={`wr-month${m === peakMonth ? ' is-peak' : ''}`}>
                    <i style={{ height: `${Math.max((m.count / monthMax) * 100, 3)}%`, animationDelay: `${0.25 + i * 0.04}s` }} />
                    <span>{monthParts(m.month, lang).name.slice(0, 1)}</span>
                  </div>
                ))}
              </div>
            )}
            {stats.busiestDay && (
              <div className="wr-record">
                <span className="wr-record-label">{wt('wrapped.timelineBusiestDay')}</span>
                <span className="wr-record-date">{formatDay(stats.busiestDay.date, lang)}</span>
                <span className="wr-record-count">{popCount('wrapped.requestersCount', stats.busiestDay.count)}</span>
              </div>
            )}
            {narrative.captions.timeline && <p className="wr-lore">{narrative.captions.timeline}</p>}
          </div>
        ),
      });
    }

    if (narrative.funniestNames?.length > 0) {
      built.push({
        key: 'funniestNames',
        render: () => (
          <div className="wr-poster wr-notes">
            <span className="wr-eyebrow">{wt('wrapped.funniestNamesTitle')}</span>
            <div className="wr-notes-stack">
              {narrative.funniestNames.map((f, i) => {
                const avatar = avatarFor(f.name);
                return (
                  <div className="wr-note" key={f.name} style={{ animationDelay: `${0.15 + i * 0.25}s` }}>
                    <div className="wr-note-who">
                      {avatar && <img className="wr-note-avatar" src={avatar} alt="" />}
                      <span>{f.name}</span>
                    </div>
                    <p className="wr-note-text">{f.comment}</p>
                  </div>
                );
              })}
            </div>
          </div>
        ),
      });
    }

    for (const [i, h] of narrative.highlights.entries()) {
      // The character the highlight is about: the explicit field first, then a local
      // match on the title (cached payloads predate `character`).
      const { small: portrait, large: portraitLarge } = portraitsByName(h.character ?? tryLocalMatch(h.title)?.character);
      built.push({
        key: `highlight-${i}`,
        render: () => (
          <div className="wr-poster wr-highlight">
            {portrait ? (
              <div className="wr-frame wr-highlight-frame">
                <img className="wr-frame-img" src={portraitLarge ?? portrait} onError={fallbackToSmall(portrait)} alt="" />
              </div>
            ) : (
              <AppEmblem className="wr-highlight-logo" />
            )}
            <h3 className="wr-highlight-title">{h.title}</h3>
            <p className="wr-lore wr-highlight-text">{h.text}</p>
          </div>
        ),
      });
    }

    built.push({
      key: 'persona',
      render: () => (
        <div className="wr-poster wr-persona">
          <span className="wr-eyebrow">{wt('wrapped.personaTitle')}</span>
          <h2 className="wr-persona-title">{narrative.personaTitle}</h2>
          <p className="wr-lore wr-persona-text">{narrative.personaText}</p>
        </div>
      ),
    });

    built.push({
      key: 'finale',
      render: () => (
        <div className="wr-poster wr-finale">
          <AppEmblem className="wr-emblem" />
          <span className="wr-eyebrow">{wt('wrapped.superlativeTitle')}</span>
          <h2 className="wr-finale-title">{narrative.superlative.title}</h2>
          <p className="wr-lore wr-finale-text">{narrative.superlative.text}</p>
          <div className="wrapped-finale-actions" ref={finaleShareRef}>
            <button className="wrapped-share-btn" onClick={(e) => { e.stopPropagation(); setShareOpenFinale((v) => !v); }}>
              {wt('wrapped.share')}
            </button>
            {shareOpenFinale && (
              <SharePopover
                wt={wt}
                exportUrl={exportUrl}
                onCopyLink={copyLink}
                canNativeShare={canNativeShare}
                onNativeShare={nativeShare}
                onNavigateExport={navigateToExport}
                align="finale"
              />
            )}
            <a className="wrapped-back-link" href={`${base.replace(/\/$/, '')}/${channel.toLowerCase()}`} onClick={goToQueue}>
              {wt('wrapped.backToQueue')}
            </a>
          </div>
          {isOwner && <FeedbackVote wt={wt} channel={channel} edition={payload.edition} />}
          <div className="wrapped-branding">{PRODUCTION_HOST}</div>
        </div>
      ),
    });

    return built;
  }, [state, wt, channel, isOwner, handleGenerate, goToQueue, shareOpenFinale, exportUrl, copyLink, canNativeShare, nativeShare, navigateToExport]);

  const goTo = useCallback((next: number) => {
    setIndex((_) => Math.max(0, Math.min(slides.length - 1, next)));
  }, [slides.length]);

  const handleTap = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (state.phase !== 'ready') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < rect.width * 0.3) goTo(index - 1);
    else goTo(index + 1);
  }, [state.phase, index, goTo]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === ' ') goTo(index + 1);
      else if (e.key === 'ArrowLeft') goTo(index - 1);
      else if (e.key === 'Escape') navigate(`/${channel.toLowerCase()}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, goTo, channel]);

  const generatingKeys = ['wrapped.generating', 'wrapped.generating2', 'wrapped.generating3'] as const;

  return (
    <div className="wrapped-root">
      <AppToaster />
      <div className="wrapped-fog" aria-hidden="true" />
      <ReachingLimbs side="left" />
      <ReachingLimbs side="right" />
      <button className="wrapped-close" onClick={goToQueue} aria-label={t('wrapped.backToQueue')}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <div className="wrapped-stage" ref={stageRef} onClick={handleTap}>
        {state.phase === 'loading' && (
          <div className="wrapped-slide-content wrapped-status">
            <div className="wrapped-spinner" />
            <p className="wrapped-pulse">{t('wrapped.loading')}</p>
          </div>
        )}

        {state.phase === 'not-generated' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <h2>{t('wrapped.notGenerated')}</h2>
            <p className="wrapped-caption">{t('wrapped.notGeneratedHint', { channel })}</p>
            {!isAuthenticated && (
              <button className="wrapped-share-btn" onClick={(e) => { e.stopPropagation(); login(); }}>
                {t('wrapped.ownerCta')}
              </button>
            )}
            <a className="wrapped-back-link" href={`${base.replace(/\/$/, '')}/${channel.toLowerCase()}`} onClick={goToQueue}>
              {t('wrapped.backToQueue')}
            </a>
          </div>
        )}

        {state.phase === 'generate-cta' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <h2>{t('wrapped.generateTitle')}</h2>
            <p className="wrapped-caption">{t('wrapped.generateHint')}</p>
            {state.failed && <p className="wrapped-caption wrapped-generate-failed" role="alert">{t('wrapped.generateFailed')}</p>}
            <div className="wrapped-lang-pick" onClick={(e) => e.stopPropagation()}>
              <span className="wrapped-lang-label">{t('wrapped.generateLangLabel')}</span>
              <div className="wrapped-lang-options" role="radiogroup">
                <button className={genLang === 'pt-BR' ? 'active' : ''} role="radio" aria-checked={genLang === 'pt-BR'} onClick={() => setGenLang('pt-BR')}>Português</button>
                <button className={genLang === 'en' ? 'active' : ''} role="radio" aria-checked={genLang === 'en'} onClick={() => setGenLang('en')}>English</button>
              </div>
            </div>
            <button className="wrapped-share-btn" onClick={(e) => { e.stopPropagation(); handleGenerate(); }}>
              {t('wrapped.generateButton')}
            </button>
          </div>
        )}

        {state.phase === 'generating' && (
          <div className="wrapped-slide-content wrapped-status">
            <div className="wrapped-spinner" />
            <p key={generatingMsg} className="wrapped-pulse wrapped-generating-msg">{t(generatingKeys[generatingMsg])}</p>
          </div>
        )}

        {state.phase === 'not-enough-data' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <p className="wrapped-caption">{t('wrapped.notEnoughData', { count: state.total, min: state.min })}</p>
            <a className="wrapped-back-link" href={`${base.replace(/\/$/, '')}/${channel.toLowerCase()}`} onClick={goToQueue}>
              {t('wrapped.backToQueue')}
            </a>
          </div>
        )}

        {state.phase === 'error' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <p className="wrapped-caption">{t('wrapped.generateFailed')}</p>
          </div>
        )}

        {state.phase === 'ready' && slides[index] && (
          <>
            <div className="wrapped-progress">
              {slides.map((s, i) => (
                <div key={s.key} className={`wrapped-progress-seg ${i < index ? 'past' : ''} ${i === index ? 'active' : ''}`} />
              ))}
            </div>
            <div className="wrapped-slide" key={slides[index].key}>
              {slides[index].render()}
            </div>
            {index < slides.length - 1 && <div className="wrapped-hint wrapped-tap-hint">{wt('wrapped.tapHint')}</div>}
            <button
              className="wrapped-nav prev"
              disabled={index === 0}
              onClick={(e) => { e.stopPropagation(); goTo(index - 1); }}
              aria-label="previous"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 6l-6 6 6 6" /></svg>
            </button>
            <button
              className="wrapped-nav next"
              disabled={index === slides.length - 1}
              onClick={(e) => { e.stopPropagation(); goTo(index + 1); }}
              aria-label="next"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
            </button>
            <div className="wr-share-root" ref={floatShareRef}>
              <button className="wrapped-share-float" onClick={(e) => { e.stopPropagation(); setShareOpenFloat((v) => !v); }} aria-label={wt('wrapped.share')}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
                  <path d="M8.6 13.5l6.8 3.9M15.4 6.6L8.6 10.5" />
                </svg>
                <span>{wt('wrapped.share')}</span>
              </button>
              {shareOpenFloat && (
                <SharePopover
                  wt={wt}
                  exportUrl={exportUrl}
                  onCopyLink={copyLink}
                  canNativeShare={canNativeShare}
                  onNativeShare={nativeShare}
                  onNavigateExport={navigateToExport}
                  align="float"
                />
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
