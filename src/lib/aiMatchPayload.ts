/**
 * Pure payload builders for /start-wager and /wager/{id}/submit-scores.
 * Kept free of browser imports so the game mapping and score shapes are unit-tested.
 * Only games whose result metrics the Python stream worker can verify are included.
 */

export interface AiWorkerMatchInput {
  id: string;
  game_id: string;
  format?: string | null;
  format_name?: string | null;
  player1_id?: string | null;
  player2_id?: string | null;
  player1_username?: string | null;
  player2_username?: string | null;
  player1_score?: number | string | null;
  player2_score?: number | string | null;
  twitch_stream_p1?: string | null;
  twitch_stream_p2?: string | null;
  p1_twitch_username?: string | null;
  p2_twitch_username?: string | null;
  match_started_at?: string | null;
}

export interface AiLinkedGamertagMaps {
  player1?: Record<string, string | null> | null;
  player2?: Record<string, string | null> | null;
}

export interface WorkerGameSpec {
  game: string;
  metric: string;
  wager_config: Record<string, unknown>;
  /** Keys in profiles.linked_gamertags, most specific first. */
  account_keys: string[];
}

const killsWithPlacement = {
  type: 'highest_total',
  metric: 'kills',
  tie_breakers: [{ metric: 'placement', direction: 'lower' }],
};

const killsOnly = {
  type: 'highest_total',
  metric: 'kills',
  tie_breakers: [] as Array<Record<string, string>>,
};

const highestScore = (metric = 'score') => ({
  type: 'highest_total',
  metric,
  tie_breakers: [] as Array<Record<string, string>>,
});

const roundMatch = (roundsToWin: number, winByTwo: boolean) => ({
  type: 'team_round_match',
  rounds_to_win: roundsToWin,
  win_by_two: winByTwo,
  round_metric: 'round_score',
});

const WORKER_GAME_SPECS: Record<string, WorkerGameSpec> = {
  warzone: {
    game: 'warzone',
    metric: 'kills',
    wager_config: killsWithPlacement,
    account_keys: ['activision'],
  },
  fortnite: {
    game: 'fortnite',
    metric: 'kills',
    wager_config: killsWithPlacement,
    account_keys: ['epic'],
  },
  apex: {
    game: 'apex_legends',
    metric: 'kills',
    wager_config: killsOnly,
    account_keys: ['apex', 'ea'],
  },
  'halo-infinite': {
    game: 'halo',
    metric: 'kills',
    wager_config: killsOnly,
    account_keys: ['xbox'],
  },
  r6siege: {
    game: 'rainbow_six_siege',
    metric: 'round_score',
    wager_config: roundMatch(4, true),
    account_keys: ['ubisoft'],
  },
  nba2k27: {
    game: 'nba_2k',
    metric: 'pts',
    wager_config: highestScore('pts'),
    account_keys: ['2k', 'sports', 'psn', 'xbox', 'ea'],
  },
  tekken8: {
    game: 'tekken',
    metric: 'round_score',
    wager_config: roundMatch(2, false),
    account_keys: ['tekken', 'psn', 'xbox'],
  },
  sf6: {
    game: 'street_fighter',
    metric: 'round_score',
    wager_config: roundMatch(2, false),
    account_keys: ['capcom', 'psn', 'xbox'],
  },
};

/** Map an app game id to the worker game key + wager config, or null when unsupported. */
export function workerGameSpec(gameId: string | null | undefined): WorkerGameSpec | null {
  const key = String(gameId ?? '').trim().toLowerCase();
  const spec = WORKER_GAME_SPECS[key];
  if (!spec) return null;
  return {
    game: spec.game,
    metric: spec.metric,
    wager_config: { ...spec.wager_config },
    account_keys: [...spec.account_keys],
  };
}

function cleanChannel(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .replace(/^@/, '')
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/\/+$/, '');
}

export function normalizeTwitchStreamUrl(
  stream: string | null | undefined,
  fallbackLogin?: string | null,
): string | null {
  const raw = String(stream ?? '').trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (/twitch\.tv$/i.test(url.hostname) && url.pathname.replace(/^\/+/, '')) return raw;
    } catch {
      return null;
    }
  }
  const login = cleanChannel(raw) || cleanChannel(fallbackLogin);
  if (!/^[A-Za-z0-9_]{2,30}$/.test(login)) return null;
  return `https://www.twitch.tv/${login}`;
}

export function resolveLinkedGamertag(
  linked: Record<string, string | null> | null | undefined,
  keys: string[],
): string | null {
  if (!linked || typeof linked !== 'object') return null;
  for (const key of keys) {
    const value = linked[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export function startWagerIssue(
  match: AiWorkerMatchInput,
): 'UNSUPPORTED_GAME' | 'MISSING_STREAM' | null {
  if (!match.id || !workerGameSpec(match.game_id)) return 'UNSUPPORTED_GAME';
  const stream1 = normalizeTwitchStreamUrl(match.twitch_stream_p1, match.p1_twitch_username);
  const stream2 = normalizeTwitchStreamUrl(match.twitch_stream_p2, match.p2_twitch_username);
  if (!stream1 || !stream2) return 'MISSING_STREAM';
  return null;
}

export function buildStartWagerPayload(
  match: AiWorkerMatchInput,
  linked: AiLinkedGamertagMaps = {},
): Record<string, unknown> | null {
  const spec = workerGameSpec(match.game_id);
  if (!spec || !match.id) return null;
  const stream1 = normalizeTwitchStreamUrl(match.twitch_stream_p1, match.p1_twitch_username);
  const stream2 = normalizeTwitchStreamUrl(match.twitch_stream_p2, match.p2_twitch_username);
  if (!stream1 || !stream2) return null;
  // The worker verifies the in-game gamertag on stream, so prefer the linked
  // game account ID over the website username.
  const gamertag1 =
    resolveLinkedGamertag(linked.player1, spec.account_keys) ||
    String(match.player1_username ?? '').trim() ||
    'Player 1';
  const gamertag2 =
    resolveLinkedGamertag(linked.player2, spec.account_keys) ||
    String(match.player2_username ?? '').trim() ||
    'Player 2';
  return {
    match_id: match.id,
    game: spec.game,
    player1_stream_url: stream1,
    player2_stream_url: stream2,
    player1_gamertag: gamertag1,
    player2_gamertag: gamertag2,
    player1_id: match.player1_id ?? null,
    player2_id: match.player2_id ?? null,
    wager_config: spec.wager_config,
  };
}

function scoreMetricOf(spec: WorkerGameSpec): string {
  if (typeof spec.wager_config.round_metric === 'string' && spec.wager_config.round_metric.trim()) {
    return spec.wager_config.round_metric.trim();
  }
  if (typeof spec.wager_config.metric === 'string' && spec.wager_config.metric.trim()) {
    return spec.wager_config.metric.trim();
  }
  return spec.metric || 'score';
}

function numericScore(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed);
}

/** One captain's reported score; the other captain's fields stay null until they confirm. */
export function buildScoreReportPayload(
  match: AiWorkerMatchInput,
  reporterUserId: string | null | undefined,
  myScore: number,
  oppScore: number,
): Record<string, unknown> | null {
  const spec = workerGameSpec(match.game_id);
  if (!spec) return null;
  const mine = numericScore(myScore);
  const theirs = numericScore(oppScore);
  if (mine === null || theirs === null) return null;
  let slot: 'player1' | 'player2' | null = null;
  if (reporterUserId && match.player1_id && reporterUserId === match.player1_id) slot = 'player1';
  else if (reporterUserId && match.player2_id && reporterUserId === match.player2_id) slot = 'player2';
  if (!slot) return null;
  const score1 = slot === 'player1' ? mine : theirs;
  const score2 = slot === 'player2' ? mine : theirs;
  const winnerSlot = score1 > score2 ? 'player1' : score2 > score1 ? 'player2' : null;
  const metric = scoreMetricOf(spec);
  return {
    player1_reported_winner: slot === 'player1' ? winnerSlot : null,
    player2_reported_winner: slot === 'player2' ? winnerSlot : null,
    player1_reported_score: slot === 'player1' ? { [metric]: mine } : null,
    player2_reported_score: slot === 'player2' ? { [metric]: mine } : null,
    timeout_expired: false,
  };
}

/** Both captains agreed after confirm_match_score; send both reports so the worker can confirm. */
export function buildScoreConfirmPayload(match: AiWorkerMatchInput): Record<string, unknown> | null {
  const spec = workerGameSpec(match.game_id);
  if (!spec) return null;
  const score1 = numericScore(match.player1_score);
  const score2 = numericScore(match.player2_score);
  if (score1 === null || score2 === null || score1 === score2) return null;
  const winnerSlot = score1 > score2 ? 'player1' : 'player2';
  const metric = scoreMetricOf(spec);
  return {
    player1_reported_winner: winnerSlot,
    player2_reported_winner: winnerSlot,
    player1_reported_score: { [metric]: score1 },
    player2_reported_score: { [metric]: score2 },
    timeout_expired: false,
  };
}
