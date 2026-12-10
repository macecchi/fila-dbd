import type { Request, SourcesEnabled, RequestExtra, RoomExtras } from './types';

// Bump on non-backwards-compatible changes to PartyMessage formats or the sync endpoints.
// 2: rooms over HTTP polling (GET /rooms/:id/state, REST edits — `editRoute`), no lock;
//    requests are identified by the Worker, never by a window.
export const PROTOCOL_VERSION = 2;
// The cap counts the requests the streamer has to play. Messages that weren't requests
// (type 'none', hidden by `hideNonRequests`) don't count: a streamer who never closes the
// queue piled them up until every !fila was refused while the visible queue held 8.
export const MAX_PENDING_REQUESTS = 99;
// Pending 'none' rows kept per room, newest first; an add drops the older ones.
export const MAX_PENDING_SKIPPED = 50;
export const countsTowardPendingCap = (r: { done?: boolean; type?: string }) => !r.done && r.type !== 'none';
// How many done requests the room state carries, newest first, for the header's
// "recently played" strip (so it is the same in every window and survives a reload).
export const RECENT_DONE_KEPT = 5;

export interface SourcesSettings {
  enabled: SourcesEnabled;
  chatCommand: string;
  chatTiers: number[];
  priority: ('donation' | 'resub' | 'chat' | 'manual')[];
  sortMode: 'priority' | 'fifo';
  minDonation: number;
  hideNonRequests?: boolean;
  confirmInChat?: boolean;
  extrasConfig?: RoomExtras;
  recoveryVodId?: string;
  recoveryVodOffset?: number;
  prioritizeTiers?: boolean;
  prioritizeDonations?: boolean;
  /**
   * Whether the channel may be featured on the landing page. Stored in its own column
   * (`rooms.featured`), not in `sources_config`; absent from an edit = left as it is.
   */
  featuredOnHome?: boolean;
}

export type ChannelStatus = 'offline' | 'online' | 'live';

export interface ChannelState {
  status: ChannelStatus;
  owner: { login: string; displayName: string; avatar: string } | null;
  /** The streamer closed the queue. Their windows stay off chat until they open it again. */
  closedByOwner?: boolean;
}

export interface SerializedRequest {
  id: number;
  timestamp: string;
  donor: string;
  amount: string;
  amountVal: number;
  message: string;
  character: string;
  type: 'survivor' | 'killer' | 'unknown' | 'none';
  done?: boolean;
  doneAt?: string;
  source: 'donation' | 'resub' | 'chat' | 'manual';
  subTier?: number;
  isBroadcaster?: boolean;
  needsIdentification?: boolean;
  validating?: boolean;
  matchedTerm?: string;
  extras?: RequestExtra[];
}

export type PartyMessage =
  | { type: 'sync-full'; requests: SerializedRequest[]; sources: SourcesSettings; channel: ChannelState }
  | { type: 'add-request'; request: SerializedRequest }
  | { type: 'update-request'; id: number; updates: Partial<SerializedRequest> }
  | { type: 'toggle-done'; id: number; done: boolean; doneAt?: string }
  | { type: 'reorder'; fromId: number; toId: number; opId?: string }
  | { type: 'delete-request'; id: number }
  | { type: 'set-all'; requests: SerializedRequest[] }
  | { type: 'update-sources'; sources: SourcesSettings }
  | { type: 'update-channel'; channel: ChannelState }
  | { type: 'irc-status'; connected: boolean }
  | { type: 'open-queue' }
  | { type: 'close-queue' }
  | { type: 'server-error'; code: string; message: string; id?: number };

/**
 * The REST call for an edit, relative to `/rooms/:id` (served by apps/api/src/rooms.ts,
 * which turns it back into the same message).
 */
export function editRoute(msg: PartyMessage): { method: string; path: string; body?: unknown } | null {
  switch (msg.type) {
    case 'add-request': return { method: 'POST', path: '/requests', body: msg.request };
    case 'set-all': return { method: 'PUT', path: '/requests', body: { requests: msg.requests } };
    case 'update-request': return { method: 'PATCH', path: `/requests/${msg.id}`, body: msg.updates };
    case 'toggle-done': return { method: 'PATCH', path: `/requests/${msg.id}`, body: { done: msg.done, ...(msg.doneAt !== undefined ? { doneAt: msg.doneAt } : {}) } };
    case 'delete-request': return { method: 'DELETE', path: `/requests/${msg.id}` };
    case 'reorder': return { method: 'POST', path: `/requests/${msg.fromId}/move`, body: { before: msg.toId, opId: msg.opId } };
    case 'update-sources': return { method: 'PUT', path: '/sources', body: msg.sources };
    case 'irc-status': return { method: 'PUT', path: '/status', body: { chat: msg.connected } };
    case 'open-queue': return { method: 'PUT', path: '/status', body: { open: true } };
    case 'close-queue': return { method: 'PUT', path: '/status', body: { open: false } };
    default: return null;
  }
}

export function serializeRequest(req: Request): SerializedRequest {
  return {
    ...req,
    timestamp: req.timestamp.toISOString(),
    doneAt: req.doneAt?.toISOString(),
  };
}

export function deserializeRequest(req: SerializedRequest): Request {
  return {
    ...req,
    timestamp: new Date(req.timestamp),
    doneAt: req.doneAt ? new Date(req.doneAt) : undefined,
  };
}

export function deserializeRequests(requests: SerializedRequest[]): Request[] {
  return requests.map(deserializeRequest);
}

export function normalizeSourcesSettings(sources: any): SourcesSettings {
  if (!sources) {
    return {
      enabled: { donation: true, chat: true, resub: false, manual: true },
      chatCommand: '!fila',
      chatTiers: [2, 3],
      priority: ['donation', 'chat', 'resub', 'manual'],
      sortMode: 'fifo',
      minDonation: 5,
      hideNonRequests: true,
      confirmInChat: false,
      prioritizeTiers: false,
      prioritizeDonations: false,
    };
  }

  const enabled = sources.enabled || {};
  return {
    enabled: {
      donation: enabled.donation === true || enabled.donation === 1 || enabled.donation === 'true',
      chat: enabled.chat === true || enabled.chat === 1 || enabled.chat === 'true',
      resub: enabled.resub === true || enabled.resub === 1 || enabled.resub === 'true',
      manual: enabled.manual === true || enabled.manual === 1 || enabled.manual === 'true',
    },
    chatCommand: typeof sources.chatCommand === 'string' ? sources.chatCommand : '!fila',
    chatTiers: Array.isArray(sources.chatTiers) ? sources.chatTiers.map(Number) : [2, 3],
    priority: Array.isArray(sources.priority) ? sources.priority : ['donation', 'chat', 'resub', 'manual'],
    sortMode: sources.sortMode === 'priority' ? 'priority' : 'fifo',
    minDonation: typeof sources.minDonation === 'number' ? sources.minDonation : 5,
    hideNonRequests: sources.hideNonRequests === undefined ? true : (sources.hideNonRequests === true || sources.hideNonRequests === 1 || sources.hideNonRequests === 'true'),
    confirmInChat: sources.confirmInChat === true || sources.confirmInChat === 1 || sources.confirmInChat === 'true',
    prioritizeTiers: sources.prioritizeTiers === true || sources.prioritizeTiers === 1 || sources.prioritizeTiers === 'true',
    prioritizeDonations: sources.prioritizeDonations === true || sources.prioritizeDonations === 1 || sources.prioritizeDonations === 'true',
    extrasConfig: sources.extrasConfig ? {
      build: sources.extrasConfig.build ? {
        enabled: sources.extrasConfig.build.enabled === true || sources.extrasConfig.build.enabled === 1 || sources.extrasConfig.build.enabled === 'true',
        price: typeof sources.extrasConfig.build.price === 'number' ? sources.extrasConfig.build.price : 10,
      } : undefined
    } : undefined,
    recoveryVodId: sources.recoveryVodId,
    recoveryVodOffset: sources.recoveryVodOffset,
    // Kept absent when absent: an edit without it must not change the stored value.
    ...(sources.featuredOnHome === undefined ? {} : {
      featuredOnHome: !(sources.featuredOnHome === false || sources.featuredOnHome === 0 || sources.featuredOnHome === 'false'),
    }),
  };
}

export function compareRequests(
  a: { done?: boolean; source: string; subTier?: number; amountVal?: number; timestamp: Date | string },
  b: { done?: boolean; source: string; subTier?: number; amountVal?: number; timestamp: Date | string },
  priority?: string[],
  prioritizeTiers?: boolean,
  prioritizeDonations?: boolean
): number {
  if (a.done && !b.done) return 1;
  if (!a.done && b.done) return -1;

  const actualPriority = priority || ['donation', 'chat', 'resub', 'manual'];
  const aPri = actualPriority.indexOf(a.source);
  const bPri = actualPriority.indexOf(b.source);
  if (aPri !== bPri) return aPri - bPri;

  if (a.source === 'chat' || a.source === 'resub') {
    if (prioritizeTiers) {
      const aTier = a.subTier || 1;
      const bTier = b.subTier || 1;
      if (aTier !== bTier) return bTier - aTier;
    }
  } else if (a.source === 'donation') {
    if (prioritizeDonations) {
      const aAmt = a.amountVal ?? 0;
      const bAmt = b.amountVal ?? 0;
      if (aAmt !== bAmt) return bAmt - aAmt;
    }
  }

  const aTime = typeof a.timestamp === 'string' ? new Date(a.timestamp).getTime() : a.timestamp.getTime();
  const bTime = typeof b.timestamp === 'string' ? new Date(b.timestamp).getTime() : b.timestamp.getTime();
  return aTime - bTime;
}

