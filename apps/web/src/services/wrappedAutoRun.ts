// The automatic Retrospectiva generation started by the owner's banner, so the
// Wrapped page can wait for that run instead of starting a second one when the
// owner clicks before it lands. Eager and dependency-free: the banner is on the
// queue's paint path, and the page that reads this is a lazy chunk.
let current: { key: string; done: Promise<void> } | null = null;

const keyOf = (channel: string, edition: string) => `${channel.toLowerCase()}|${edition}`;

export function trackAutoWrapped(channel: string, edition: string, run: Promise<unknown>): void {
  const entry = { key: keyOf(channel, edition), done: run.then(() => {}, () => {}) };
  current = entry;
  entry.done.then(() => { if (current === entry) current = null; });
}

/** The banner's run for this channel while it is still going, else null. */
export function pendingAutoWrapped(channel: string, edition: string): Promise<void> | null {
  return current?.key === keyOf(channel, edition) ? current.done : null;
}
