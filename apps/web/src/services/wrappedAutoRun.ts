// The banner's automatic generation, so the Wrapped page can wait for it instead
// of starting a second one.
let current: { key: string; done: Promise<void> } | null = null;

const keyOf = (channel: string, edition: string) => `${channel.toLowerCase()}|${edition}`;

export function trackAutoWrapped(channel: string, edition: string, run: Promise<unknown>): void {
  const entry = { key: keyOf(channel, edition), done: run.then(() => {}, () => {}) };
  current = entry;
  entry.done.then(() => { if (current === entry) current = null; });
}

export function pendingAutoWrapped(channel: string, edition: string): Promise<void> | null {
  return current?.key === keyOf(channel, edition) ? current.done : null;
}
