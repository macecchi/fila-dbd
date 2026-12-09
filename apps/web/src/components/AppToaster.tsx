import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Toaster } from 'sonner';

/** A layer next to <body>, not inside it: on mobile `body` carries the `.scroll-mask`
 *  fade, and a mask applies to every descendant, fixed ones included, so the toasts at
 *  the bottom faded out with the page. (Portaling into <html> itself doesn't work:
 *  React 19 redirects that to <body>.) */
function useToastLayer() {
  const [layer] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    document.documentElement.appendChild(layer);
    return () => layer.remove();
  }, [layer]);
  return layer;
}

/** The app's one toast outlet. Every page that calls `toast()` must render it: sonner
 *  queues toasts globally, so one raised on a page without a Toaster (the Wrapped page
 *  used to be one) stays hidden and pops up on the next page that has one — the
 *  failed generation's error showed up minutes later, back on the queue. */
export function AppToaster() {
  const layer = useToastLayer();
  return createPortal(
    <Toaster
      theme="dark"
      position="bottom-center"
      closeButton
      toastOptions={{
        style: {
          // Near-opaque instead of a 0.9 fill over a 12px backdrop blur: behind 90%
          // cover the blur was barely visible, but every new-request toast made the
          // compositor re-blur what sat under it for as long as it animated.
          background: 'rgba(30, 30, 30, 0.95)',
          border: '1px solid var(--border)',
          borderRadius: '8px',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
          color: 'var(--text)',
          fontFamily: "'DM Sans', 'DM Sans Fallback', sans-serif",
          fontSize: '0.85rem',
        },
      }}
    />,
    layer,
  );
}
