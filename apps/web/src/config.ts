// Dev fallback derives the host from the page URL so the app also works when
// opened from another device on the LAN (e.g. a phone hitting http://<lan-ip>:5173),
// where "localhost" would point at the device itself. Production always sets the env var.
const devHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';

// Dev over `tailscale serve` (https://<machine>.<tailnet>.ts.net): the page is a
// real secure context (needed for navigator.share with files), and the API is
// proxied on one of Tailscale's allowed HTTPS ports — 8443 → 8787.
const devSecure = typeof window !== 'undefined' && window.location.protocol === 'https:';

export const API_URL: string =
  import.meta.env.VITE_API_URL ||
  (devSecure ? `https://${devHost}:8443` : `http://${devHost}:8787`);
