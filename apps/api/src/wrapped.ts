import type {
  WrappedStats,
  WrappedNarrative,
  WrappedEdition,
  WrappedLanguage,
  WrappedBuildStats,
} from '@filadbd/shared';
import { WRAPPED_MIN_BUILDS } from '@filadbd/shared';
import { errorMessage, log } from './log';

// Quality-first single model for the narrative: it runs at most 5x/day per
// room, so unlike the high-volume extraction path it's worth paying for the
// strongest flash model rather than degrading to a weaker fallback.
//
// Measured on a 2k-request channel (6k prompt tokens): a healthy answer takes
// 11–18s (~2.5k thought + <800 output tokens), but about one call in five goes
// wrong in a way that only shows at the end — a runaway string that runs into
// the token cap (~35s, unparseable JSON) or a RECITATION block (~40s, empty).
// A plain timeout + retry turned that into ~50s of spinning and a failure, so
// calls are hedged instead: a second one starts if the first hasn't answered
// by NARRATIVE_HEDGE_MS, a failed one is replaced at once, and the first good
// answer wins (the others are aborted). At most NARRATIVE_MAX_CALLS calls,
// all inside NARRATIVE_BUDGET_MS.
const NARRATIVE_MODEL = 'gemini-3.6-flash';
const NARRATIVE_MAX_CALLS = 3;
const NARRATIVE_HEDGE_MS = 20_000;
const NARRATIVE_BUDGET_MS = 75_000;
// Healthy answers use < 4k tokens (thoughts included); a runaway one is cut
// here instead of at 8k, so it fails ~15s sooner.
const NARRATIVE_MAX_OUTPUT_TOKENS = 5000;
const RETRIABLE_CODES = [429, 500, 502, 503, 504];

// The narrative is the heart of the retrospective — if every model fails, the
// generation fails (nothing is stored) rather than caching a generic recap.
export class NarrativeError extends Error {
  constructor() {
    super('narrative_failed');
  }
}

// Requests that count as real character requests for stats. `type = 'none'`
// rows are detected non-requests (small talk donations etc.) — excluded from
// the stats. A row the
// Worker never managed to identify ("Identificando...") names no character either.
//
// These read a room's whole history through `idx_requests_room` (done and pending
// alike, so neither partial index fits): about a dozen passes over the room's rows (thirteen with the build lookup)
// per generation, which the daily limit keeps to a handful of runs.
const REQ_FILTER = `room_id = ?1 AND deleted_at IS NULL AND timestamp >= ?2 AND timestamp < ?3 AND type != 'none' AND needs_identification = 0`;

export async function computeWrappedStats(
  db: D1Database,
  roomId: string,
  edition: WrappedEdition
): Promise<{ stats: WrappedStats; sampleMessages: string[]; requesterNames: string[]; buildTexts: string[] }> {
  const bind = [roomId, edition.start, edition.end] as const;

  const [
    totals,
    topKillers,
    topSurvivors,
    topRequesters,
    monthly,
    busiestDay,
    sources,
    firstRequest,
    loyalFan,
    samples,
    requesterNames,
    buildRows,
  ] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN type = 'killer' THEN 1 ELSE 0 END) AS killer_count,
              SUM(CASE WHEN type = 'survivor' THEN 1 ELSE 0 END) AS survivor_count,
              COUNT(DISTINCT CASE WHEN character != '' THEN character END) AS distinct_chars,
              COUNT(DISTINCT LOWER(donor)) AS distinct_requesters
       FROM requests WHERE ${REQ_FILTER}`
    ).bind(...bind).first<Record<string, number>>(),

    db.prepare(
      `SELECT character, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} AND type = 'killer' AND character != ''
       GROUP BY character ORDER BY count DESC LIMIT 5`
    ).bind(...bind).all<{ character: string; count: number }>(),

    db.prepare(
      `SELECT character, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} AND type = 'survivor' AND character != ''
       GROUP BY character ORDER BY count DESC LIMIT 5`
    ).bind(...bind).all<{ character: string; count: number }>(),

    db.prepare(
      `SELECT donor, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} AND source != 'manual' AND LOWER(donor) != LOWER(?1)
       GROUP BY LOWER(donor) ORDER BY count DESC LIMIT 5`
    ).bind(...bind).all<{ donor: string; count: number }>(),

    db.prepare(
      `SELECT substr(timestamp, 1, 7) AS month, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} GROUP BY month ORDER BY month ASC`
    ).bind(...bind).all<{ month: string; count: number }>(),

    db.prepare(
      `SELECT substr(timestamp, 1, 10) AS date, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} GROUP BY date ORDER BY count DESC, date ASC LIMIT 1`
    ).bind(...bind).first<{ date: string; count: number }>(),

    db.prepare(
      `SELECT source, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} GROUP BY source`
    ).bind(...bind).all<{ source: string; count: number }>(),

    db.prepare(
      `SELECT donor, character, timestamp FROM requests
       WHERE ${REQ_FILTER} AND character != ''
       ORDER BY timestamp ASC LIMIT 1`
    ).bind(...bind).first<{ donor: string; character: string; timestamp: string }>(),

    db.prepare(
      `SELECT donor, character, COUNT(*) AS count FROM requests
       WHERE ${REQ_FILTER} AND character != '' AND source != 'manual' AND LOWER(donor) != LOWER(?1)
       GROUP BY LOWER(donor), character ORDER BY count DESC LIMIT 1`
    ).bind(...bind).first<{ donor: string; character: string; count: number }>(),

    // Sample of real messages for the LLM (longest ones carry the most voice).
    db.prepare(
      `SELECT donor, message, character FROM requests
       WHERE ${REQ_FILTER} AND message != '' AND source != 'manual'
       ORDER BY LENGTH(message) DESC LIMIT 40`
    ).bind(...bind).all<{ donor: string; message: string; character: string }>(),

    // All distinct requester usernames — the LLM picks the funniest ones.
    db.prepare(
      `SELECT DISTINCT donor FROM requests
       WHERE ${REQ_FILTER} AND source != 'manual' AND LOWER(donor) != LOWER(?1)
       LIMIT 200`
    ).bind(...bind).all<{ donor: string }>(),

    // Every build the room was asked for. `extras` is free JSON: anything that isn't a
    // valid array of objects is skipped rather than failing the generation.
    db.prepare(
      `SELECT r.donor, r.character, r.type, r.source, r.timestamp,
              json_extract(e.value, '$.text') AS text
       FROM (SELECT donor, character, type, source, timestamp, extras FROM requests
             WHERE ${REQ_FILTER} AND extras IS NOT NULL) r,
            json_each(CASE WHEN json_valid(r.extras) THEN r.extras ELSE '[]' END) e
       WHERE (CASE WHEN e.type = 'object' THEN json_extract(e.value, '$.type') END) = 'build'`
    ).bind(...bind).all<BuildRow>(),
  ]);

  const sourceMap: Record<string, number> = {};
  for (const s of sources.results ?? []) sourceMap[s.source] = s.count;

  const stats: WrappedStats = {
    totalRequests: totals?.total ?? 0,
    killerCount: totals?.killer_count ?? 0,
    survivorCount: totals?.survivor_count ?? 0,
    distinctCharacters: totals?.distinct_chars ?? 0,
    distinctRequesters: totals?.distinct_requesters ?? 0,
    topKillers: topKillers.results ?? [],
    topSurvivors: topSurvivors.results ?? [],
    topRequesters: topRequesters.results ?? [],
    monthly: monthly.results ?? [],
    busiestDay: busiestDay ?? null,
    sources: {
      donation: sourceMap.donation ?? 0,
      resub: sourceMap.resub ?? 0,
      chat: sourceMap.chat ?? 0,
      manual: sourceMap.manual ?? 0,
    },
    firstRequest: firstRequest ?? null,
    loyalFan: loyalFan && loyalFan.count >= 3 ? loyalFan : null,
  };

  const { builds, buildTexts } = summarizeBuilds(buildRows.results ?? [], roomId);
  if (builds) stats.builds = builds;

  const sampleMessages = (samples.results ?? []).map(
    (s) => `${s.donor}${s.character ? ` (pediu ${s.character})` : ''}: ${s.message.slice(0, 200)}`
  );

  return { stats, sampleMessages, requesterNames: (requesterNames.results ?? []).map((r) => r.donor), buildTexts };
}

type BuildRow = { donor: string; character: string; type: string; source: string; timestamp: string; text: unknown };

const BUILD_TEXT_MAX = 120;
const BUILD_TEXTS_KEPT = 40;

// Viewers bid on the build slot too ("100 no Over", "bota mais 50"): a short text with an
// amount is money, not a build, and must never reach the narrative.
export function isMoneyText(text: string): boolean {
  if (/r\$|\breais\b|\breal\b/i.test(text)) return true;
  return /\d{2,}/.test(text) && text.trim().split(/\s+/).length <= 4;
}

export function summarizeBuilds(
  rows: BuildRow[],
  roomId: string
): { builds: WrappedBuildStats | null; buildTexts: string[] } {
  const donations = new Map<string, { donor: string; manual: boolean; text: string; characters: Map<string, 'killer' | 'survivor'> }>();
  for (const row of rows) {
    const text = typeof row.text === 'string' ? row.text.replace(/\s+/g, ' ').trim() : '';
    if (!text || isMoneyText(text)) continue;
    // A donation that pays for several requests writes one row per request, same donor and timestamp.
    const key = `${row.donor.toLowerCase()}|${row.timestamp}`;
    let d = donations.get(key);
    if (!d) {
      d = { donor: row.donor, manual: row.source === 'manual', text, characters: new Map() };
      donations.set(key, d);
    }
    if (row.character && (row.type === 'killer' || row.type === 'survivor')) d.characters.set(row.character, row.type);
  }
  if (donations.size === 0) return { builds: null, buildTexts: [] };

  const perCharacter = new Map<string, { character: string; type: 'killer' | 'survivor'; count: number }>();
  const perDonor = new Map<string, { donor: string; count: number }>();
  for (const d of donations.values()) {
    for (const [character, type] of d.characters) {
      const c = perCharacter.get(character) ?? { character, type, count: 0 };
      c.count += 1;
      perCharacter.set(character, c);
    }
    if (d.manual || d.donor.toLowerCase() === roomId.toLowerCase()) continue;
    const r = perDonor.get(d.donor.toLowerCase()) ?? { donor: d.donor, count: 0 };
    r.count += 1;
    perDonor.set(d.donor.toLowerCase(), r);
  }
  const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
  const topCharacters = [...perCharacter.values()].sort((a, b) => byCount(a, b) || a.character.localeCompare(b.character)).slice(0, 3);
  const topDonor = [...perDonor.values()].sort(byCount)[0];

  const seen = new Set<string>();
  const buildTexts: string[] = [];
  for (const d of [...donations.values()].sort((a, b) => b.text.length - a.text.length)) {
    const lower = d.text.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const characters = [...d.characters.keys()].join(', ');
    const text = d.text.length > BUILD_TEXT_MAX ? `${d.text.slice(0, BUILD_TEXT_MAX - 1)}…` : d.text;
    buildTexts.push(characters ? `${characters}: ${text}` : text);
    if (buildTexts.length >= BUILD_TEXTS_KEPT) break;
  }

  return {
    builds: {
      count: donations.size,
      topCharacters,
      topRequester: topDonor && topDonor.count >= 2 ? topDonor : null,
    },
    buildTexts,
  };
}

export function hasBuildsSlide(stats: WrappedStats): boolean {
  return (stats.builds?.count ?? 0) >= WRAPPED_MIN_BUILDS;
}

function buildNarrativePrompt(
  language: WrappedLanguage,
  channelName: string,
  stats: WrappedStats,
  sampleMessages: string[],
  requesterNames: string[],
  buildTexts: string[]
): string {
  const withBuilds = hasBuildsSlide(stats) && buildTexts.length > 0;
  if (language === 'en') {
    return `You write the "Wrapped" for Fila DBD — a Spotify-Wrapped-style recap for Dead by Daylight streamers on Twitch. The wrapped for channel "${channelName}" is a sequence of slides; you write the texts that make each slide personal, funny and emotional.

<stats>
${JSON.stringify(stats, null, 2)}
</stats>

<real_messages>
${sampleMessages.join('\n')}
</real_messages>

<usernames>
${requesterNames.join(', ')}
</usernames>
${withBuilds ? `
<builds>
${buildTexts.join('\n')}
</builds>
` : ''}
Write in English, in a fun, affectionate and dramatic tone (DBD theme: the fog, the Entity, hooks, generators — don't overdo it). Use the REAL nicknames and slang the community uses in the messages above when they exist. Use game terms (items, powers, mechanics) only as they appear in the real messages or by their in-game English name; never make one up. Never invent numbers — only use the ones provided, and write large numbers with thousands separators (e.g. 1,361). Short sentences: each text fits a phone slide (max ~140 characters, titles max ~40).

totalRequests counts requests RECEIVED; there is no figure for how many were played, so never say how many were played or completed. Requests are characters the community asks the streamer to PLAY, so the killerCount vs survivorCount split defines the channel's identity: a killer-heavy split means "${channelName}" mostly plays killer (and vice versa). Write every text from that identity — never portray the streamer as the opposite side.

Return ONLY JSON:
- personaTitle: a "personality" title for the community/streamer based on the data (e.g. "The Huntress Nation", "Temple of Killer Terror"). Creative and specific to this channel.
- personaText: 1 sentence explaining the title.
- intro: 1 opening sentence for the wrapped, building anticipation.
- captions: a short, witty caption for each slide — totals (total requests), topKiller, topSurvivor, ratio (killer vs survivor split), requesters (who requested most), sources (which request source brings the most: donation, resub, the subscribers' chat command, or added by hand), timeline (record month/day)${withBuilds ? ', builds (the builds the community asks the streamer to play, from <builds>)' : ''}. Never mention money or donation amounts.${withBuilds ? `
- buildThemes: up to 3 themes that recur in <builds> (a kind of build, a franchise, a running joke), each a few words in the community's own wording. No numbers, no amounts. Empty array if nothing recurs.` : ''}
- funniestNames: 2 to 4 genuinely funny/creative usernames picked EXACTLY as they appear in <usernames> (puns, references, absurdities). For each, a short good-humored comment celebrating the name (never mocking the person). If no name is truly funny, return an empty array — don't force it.
- highlights: 2 to 3 highlights that only make sense FOR THIS CHANNEL — pick what's unusual in the data (a fan obsessed with one character, an explosive day, one request source dominating, a memorable real message from above, etc). Each with title and text; when the highlight is about a specific character, also include character with their exact OFFICIAL name (the first name from the stats list, e.g. "Hag") — omit character when there isn't one. No emojis in any text.
- superlative: a final yearbook-style superlative "award" (title + text), specific to this channel.`;
  }
  return `Você escreve a "Retrospectiva" do Fila DBD — um recap estilo Spotify Wrapped para streamers de Dead by Daylight na Twitch. A retrospectiva do canal "${channelName}" é uma sequência de slides; você escreve os textos que tornam cada slide pessoal, engraçado e emocionante.

<estatisticas>
${JSON.stringify(stats, null, 2)}
</estatisticas>

<mensagens_reais>
${sampleMessages.join('\n')}
</mensagens_reais>

<nomes_de_usuarios>
${requesterNames.join(', ')}
</nomes_de_usuarios>
${withBuilds ? `
<builds>
${buildTexts.join('\n')}
</builds>
` : ''}
Escreva em português brasileiro, tom divertido, carinhoso e dramático (tema DBD: neblina, a Entidade, ganchos, geradores — sem exagerar). Use os apelidos e gírias REAIS que a comunidade usa nas mensagens acima quando existirem (ex: "demogogo", "pigzinha"). Termos do jogo (itens, poderes, mecânicas): use só como aparecem nas mensagens reais ou o nome em inglês do jogo; nunca traduza nem invente um termo. Nunca invente números — use apenas os fornecidos, e escreva números grandes com separador de milhar (ex: 1.361). Frases curtas: cada texto cabe num slide de celular (máx ~140 caracteres, títulos máx ~40).

totalRequests conta pedidos RECEBIDOS; não há número de quantos foram jogados, então nunca diga quantos foram jogados ou atendidos. Os pedidos são personagens que a comunidade pede para o streamer JOGAR, então a proporção killerCount vs survivorCount define a identidade do canal: maioria killer significa que "${channelName}" joga principalmente de killer (e vice-versa). Escreva todos os textos a partir dessa identidade — nunca retrate o streamer como o lado oposto.

Retorne APENAS JSON:
- personaTitle: um título de "personalidade" para a comunidade/streamer baseado nos dados (ex: "A Nação da Huntress", "Templo do Terror dos Killers"). Criativo e específico deste canal.
- personaText: 1 frase explicando o título.
- intro: 1 frase de abertura da retrospectiva, criando expectativa.
- captions: legenda curta e espirituosa para cada slide — totals (total de pedidos), topKiller, topSurvivor, ratio (proporção killer vs survivor), requesters (quem mais pediu), sources (de qual fonte vem a maioria dos pedidos: donate, resub, comando de inscritos no chat ou adicionados à mão), timeline (mês/dia recorde)${withBuilds ? ', builds (as builds que a comunidade pede para o streamer jogar, de <builds>)' : ''}. Nunca fale de dinheiro nem de valores de donate.${withBuilds ? `
- buildThemes: até 3 temas que se repetem em <builds> (um tipo de build, uma franquia, uma piada recorrente), cada um em poucas palavras, do jeito que a comunidade escreve. Sem números nem valores. Array vazio se nada se repete.` : ''}
- funniestNames: 2 a 4 nomes de usuário genuinamente engraçados/criativos escolhidos EXATAMENTE como aparecem em <nomes_de_usuarios> (trocadilhos, referências, absurdos). Para cada um, um comment curto e bem-humorado celebrando o nome (nunca zombando da pessoa). Se nenhum nome for realmente engraçado, retorne array vazio — não force.
- highlights: 2 a 3 destaques que só fazem sentido PARA ESTE CANAL — escolha o que os dados têm de incomum (um fã obcecado por um personagem, um dia explosivo, domínio de uma fonte de pedidos, uma mensagem marcante das reais acima, etc). Cada um com title e text; quando o destaque for sobre um personagem específico, inclua também character com o nome OFICIAL exato dele (o primeiro nome da lista de estatísticas, ex: "Hag") — omita character quando não houver um. Não use emojis em nenhum texto.
- superlative: um "prêmio" final no estilo superlativo de anuário (title + text), específico deste canal.`;
}

// One narrative attempt against one model. Returns the parsed narrative, or
// throws — { fatal: true } errors mean another call would fail the same way.
async function narrativeAttempt(
  model: string,
  prompt: string,
  requesterNames: string[],
  withBuilds: boolean,
  apiKey: string,
  signal: AbortSignal
): Promise<WrappedNarrative> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          // 3.6-flash is a thinking model and its thought tokens count toward
          // this limit — see NARRATIVE_MAX_OUTPUT_TOKENS.
          maxOutputTokens: NARRATIVE_MAX_OUTPUT_TOKENS,
          temperature: 1.0,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'object',
            properties: {
              personaTitle: { type: 'string' },
              personaText: { type: 'string' },
              intro: { type: 'string' },
              captions: {
                type: 'object',
                properties: {
                  totals: { type: 'string' },
                  topKiller: { type: 'string' },
                  topSurvivor: { type: 'string' },
                  ratio: { type: 'string' },
                  requesters: { type: 'string' },
                  sources: { type: 'string' },
                  timeline: { type: 'string' },
                  builds: { type: 'string' },
                },
              },
              buildThemes: { type: 'array', items: { type: 'string' } },
              highlights: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    title: { type: 'string' },
                    text: { type: 'string' },
                    character: { type: 'string' },
                  },
                  required: ['title', 'text'],
                },
              },
              funniestNames: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    comment: { type: 'string' },
                  },
                  required: ['name', 'comment'],
                },
              },
              superlative: {
                type: 'object',
                properties: { title: { type: 'string' }, text: { type: 'string' } },
                required: ['title', 'text'],
              },
            },
            required: ['personaTitle', 'personaText', 'intro', 'captions', 'highlights', 'funniestNames', 'superlative'],
          },
        },
      }),
    }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = (err as any).error?.message || `HTTP ${res.status}`;
    // A 4xx other than 429 (bad key, bad request) fails the same way again.
    throw Object.assign(new Error(`${model}: ${res.status} ${msg}`), {
      fatal: !RETRIABLE_CODES.includes(res.status),
    });
  }

  const data = (await res.json()) as any;
  const candidate = data.candidates?.[0];
  const text = candidate?.content?.parts?.[0]?.text;
  // Every way an answer goes wrong here is a dice roll, so all are worth
  // another call: empty (RECITATION/SAFETY), cut at the token cap, bad JSON.
  if (!text) throw new Error(`${model}: empty response (${candidate?.finishReason ?? data.promptFeedback?.blockReason ?? 'no candidate'})`);
  if (candidate.finishReason === 'MAX_TOKENS') throw new Error(`${model}: hit the token cap`);
  const parsed = JSON.parse(text) as WrappedNarrative;
  // Cap highlights defensively — the UI renders each as its own slide.
  parsed.highlights = (parsed.highlights ?? []).slice(0, 3);
  // Only keep funniest-name picks that actually exist in the community (no
  // hallucinated names), matched case-insensitively against the real list.
  const known = new Map(requesterNames.map((n) => [n.toLowerCase(), n]));
  parsed.funniestNames = (parsed.funniestNames ?? [])
    .filter((f) => known.has(f.name?.toLowerCase?.()))
    .map((f) => ({ name: known.get(f.name.toLowerCase())!, comment: f.comment }))
    .slice(0, 4);
  parsed.captions = parsed.captions ?? {};
  if (withBuilds) {
    parsed.buildThemes = sanitizeBuildThemes(parsed.buildThemes);
  } else {
    delete parsed.captions.builds;
    delete parsed.buildThemes;
  }
  return parsed;
}

const BUILD_THEME_MAX = 48;

export function sanitizeBuildThemes(themes: unknown): string[] {
  if (!Array.isArray(themes)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of themes) {
    if (typeof t !== 'string') continue;
    const theme = t.replace(/\s+/g, ' ').trim();
    if (!theme || theme.length > BUILD_THEME_MAX || /\d/.test(theme) || isMoneyText(theme)) continue;
    if (seen.has(theme.toLowerCase())) continue;
    seen.add(theme.toLowerCase());
    out.push(theme);
    if (out.length === 3) break;
  }
  return out;
}

export async function generateWrappedNarrative(
  roomId: string,
  channelName: string,
  stats: WrappedStats,
  sampleMessages: string[],
  requesterNames: string[],
  apiKey: string,
  language: WrappedLanguage = 'pt-BR',
  buildTexts: string[] = []
): Promise<{ narrative: WrappedNarrative; model: string }> {
  const prompt = buildNarrativePrompt(language, channelName, stats, sampleMessages, requesterNames, buildTexts);
  const withBuilds = hasBuildsSlide(stats) && buildTexts.length > 0;

  return hedgedNarrative(roomId, (signal) => narrativeAttempt(NARRATIVE_MODEL, prompt, requesterNames, withBuilds, apiKey, signal));
}

/** Runs `call` hedged (see NARRATIVE_HEDGE_MS): resolves with the first success,
 *  aborts the calls still running, and throws NarrativeError once every call
 *  failed or the budget ran out. Exported for tests, with the timings. */
export function hedgedNarrative(
  roomId: string,
  call: (signal: AbortSignal) => Promise<WrappedNarrative>,
  { maxCalls = NARRATIVE_MAX_CALLS, hedgeMs = NARRATIVE_HEDGE_MS, budgetMs = NARRATIVE_BUDGET_MS } = {}
): Promise<{ narrative: WrappedNarrative; model: string }> {
  return new Promise((resolve, reject) => {
    const controllers: AbortController[] = [];
    let running = 0;
    let settled = false;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (hedge !== undefined) clearTimeout(hedge);
      if (deadline !== undefined) clearTimeout(deadline);
      controllers.forEach((c) => c.abort());
      fn();
    };
    const fail = () => finish(() => reject(new NarrativeError()));
    const launch = () => {
      if (settled) return;
      if (controllers.length >= maxCalls) {
        if (running === 0) fail();
        return;
      }
      const n = controllers.length + 1;
      const controller = new AbortController();
      controllers.push(controller);
      running++;
      const started = Date.now();
      call(controller.signal).then(
        (narrative) => finish(() => resolve({ narrative, model: NARRATIVE_MODEL })),
        (e: any) => {
          running--;
          if (settled) return;
          // The streamer sees "try again" and can; a failed narrative never pages.
          log.warn(roomId, `[wrapped] narrative call ${n} failed: ${errorMessage(e)}`, { model: NARRATIVE_MODEL, durationMs: Date.now() - started });
          if (e?.fatal) {
            if (running === 0) fail();
            return;
          }
          launch();
        }
      );
      // The next hedge is counted from the newest call.
      if (hedge !== undefined) clearTimeout(hedge);
      if (controllers.length < maxCalls) hedge = setTimeout(launch, hedgeMs);
    };
    deadline = setTimeout(() => {
      log.warn(roomId, `[wrapped] narrative gave up after ${budgetMs}ms`, { model: NARRATIVE_MODEL, calls: controllers.length });
      fail();
    }, budgetMs);
    launch();
  });
}
