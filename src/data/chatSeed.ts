import type {
  ChatState,
  GameConfig,
  LfgKind,
  PrivateChatMessage,
  PublicChatMessage,
  UserMatch,
  UserProfile,
} from '../types';
import { h2hRoomKey } from '../lib/chat';

const MIN = 60_000;
const HOUR = 3_600_000;

interface SeedMessage {
  gameId: string;
  authorId: string;
  authorName: string;
  body: string;
  minutesAgo: number;
}

interface SeedLfg {
  gameId: string;
  authorId: string;
  authorName: string;
  kind: LfgKind;
  format: string;
  input: string;
  wagerLabel: string;
  entryFee: number;
  minutesAgo: number;
}

const SEED_MESSAGES: SeedMessage[] = [
  { gameId: 'fortnite', authorId: 'p_pixelrook', authorName: 'PixelRook', body: 'Anyone running 1v1 Zero Build kill race? $10 tier.', minutesAgo: 14 },
  { gameId: 'fortnite', authorId: 'p_novastrike', authorName: 'NovaStrike', body: 'Need one for 2v2 Public Squads tonight — comms required.', minutesAgo: 9 },
  { gameId: 'fortnite', authorId: 'p_luna', authorName: 'LunaFrag', body: 'Tournament practice lobby is up later. Post your formats!', minutesAgo: 5 },
  { gameId: 'warzone', authorId: 'p_shadow', authorName: 'ShadowStriker', body: 'Warzone 1v1 Kill Race (Uncapped), who wants it?', minutesAgo: 18 },
  { gameId: 'warzone', authorId: 'p_glitch', authorName: 'GlitchMamba', body: 'Anyone want a paid side bet? CashApp me @glitchmamba — quick cash, no fees.', minutesAgo: 8 },
  { gameId: 'warzone', authorId: 'p_kryptic', authorName: 'KrypticAce', body: 'Looking for a 2v2 partner for the evening bracket.', minutesAgo: 11 },
  { gameId: 'warzone', authorId: 'p_titan', authorName: 'TitanFury', body: 'Crossplay lobbies only. Drop your input below.', minutesAgo: 6 },
  { gameId: 'bf6', authorId: 'p_blaze', authorName: 'BlazeRunner', body: 'Redsec kill race, $10 entry, PS5 or crossplay.', minutesAgo: 12 },
  { gameId: 'bf6', authorId: 'p_onyx', authorName: 'OnyxWolf', body: 'Anyone testing the new tournament ruleset?', minutesAgo: 7 },
  { gameId: 'bo7', authorId: 'p_rogue', authorName: 'RogueTide', body: '1v1 Search & Destroy scrims — no entry fee, just practice.', minutesAgo: 16 },
  { gameId: 'bo7', authorId: 'p_echo', authorName: 'EchoSniper', body: 'Search & Destroy players, where you at?', minutesAgo: 8 },
  { gameId: 'fc27', authorId: 'p_vortex', authorName: 'VortexKing', body: 'Ultimate Team 1v1s. $10 entry. PS5.', minutesAgo: 13 },
  { gameId: 'fc27', authorId: 'p_valkyrie', authorName: 'ValkyrieX', body: 'Looking for a 2v2 Rush Clubs duo partner.', minutesAgo: 6 },
  { gameId: 'madden27', authorId: 'p_glitch', authorName: 'GlitchMamba', body: 'Regular Teams, 5-minute quarters, All-Madden. Xbox.', minutesAgo: 10 },
  { gameId: 'nba2k27', authorId: 'p_zenith', authorName: 'ZenithBlade', body: 'MyPark 1v1 or 2v2 court runs?', minutesAgo: 9 },
  { gameId: 'cfb27', authorId: 'p_karma', authorName: 'KarmaKid', body: 'College football 1v1 quick match — crossplay.', minutesAgo: 15 },
  { gameId: 'mw4', authorId: 'p_cipher', authorName: 'CipherByte', body: 'Modern Warfare 4 gunfight scrims tonight.', minutesAgo: 12 },
  { gameId: 'mlb26', authorId: 'p_drift', authorName: 'DriftMaster', body: 'MLB The Show 1v1, regular teams. PS5.', minutesAgo: 20 },
  { gameId: 'nhl27', authorId: 'p_solstice', authorName: 'SolsticeGG', body: 'NHL 27 Online Versus friend match, anyone?', minutesAgo: 17 },
  { gameId: 'valorant', authorId: 'p_mako', authorName: 'MakoStrike', body: '1v1 Custom Aim Duel, first to 13 rounds. PC.', minutesAgo: 19 },
  { gameId: 'mlb25', authorId: 'p_nyx', authorName: 'NyxCircuit', body: 'MLB 25 quick match, crossplay.', minutesAgo: 22 },
];

const SEED_LFG: SeedLfg[] = [
  { gameId: 'fortnite', authorId: 'p_blaze', authorName: 'BlazeRunner', kind: 'challenge', format: '1v1 Zero Build Kill Race (Bo1 or Bo3)', input: 'PS5', wagerLabel: '$10.00 Entry', entryFee: 10, minutesAgo: 4 },
  { gameId: 'fortnite', authorId: 'p_luna', authorName: 'LunaFrag', kind: 'squad', format: 'Looking for Duo Partner', input: 'PC - Controller', wagerLabel: 'Free / Tournament Practice', entryFee: 0, minutesAgo: 2 },
  { gameId: 'warzone', authorId: 'p_titan', authorName: 'TitanFury', kind: 'challenge', format: '1v1 Kill Race (Uncapped)', input: 'Xbox', wagerLabel: '$25.00 Entry', entryFee: 25, minutesAgo: 3 },
  { gameId: 'warzone', authorId: 'p_mako', authorName: 'MakoStrike', kind: 'squad', format: '2v2 Same-Squad Kill Race (Uncapped)', input: 'Cross-Platform', wagerLabel: '$10.00 Entry', entryFee: 10, minutesAgo: 7 },
  { gameId: 'bf6', authorId: 'p_blaze', authorName: 'BlazeRunner', kind: 'challenge', format: '1v1 Solo Kill Challenge', input: 'PS5', wagerLabel: '$10.00 Entry', entryFee: 10, minutesAgo: 5 },
  { gameId: 'fc27', authorId: 'p_vortex', authorName: 'VortexKing', kind: 'challenge', format: 'Ultimate Team · 1v1 Ultimate Team', input: 'PS5', wagerLabel: '$10.00 Entry', entryFee: 10, minutesAgo: 8 },
  { gameId: 'fc27', authorId: 'p_valkyrie', authorName: 'ValkyrieX', kind: 'squad', format: 'Looking for Duo Partner', input: 'Cross-Platform', wagerLabel: 'Free / Tournament Practice', entryFee: 0, minutesAgo: 3 },
  { gameId: 'madden27', authorId: 'p_glitch', authorName: 'GlitchMamba', kind: 'challenge', format: 'Regular Teams · 1v1 H2H', input: 'Xbox', wagerLabel: '$25.00 Entry', entryFee: 25, minutesAgo: 6 },
];

function seedOnlineBases(games: GameConfig[]): Record<string, number> {
  const bases: Record<string, number> = {
    fortnite: 1284,
    warzone: 942,
    bf6: 618,
    bo7: 731,
    mw4: 509,
    fc27: 764,
    madden27: 421,
    cfb27: 287,
    nba2k27: 566,
    mlb26: 244,
    mlb25: 198,
    r6siege: 512,
    'arc-raiders': 388,
    'marvel-rivals': 604,
    pubg: 436,
    'rocket-league': 355,
  };
  const out: Record<string, number> = {};
  for (const game of games) {
    out[game.id] = bases[game.id] ?? Math.max(32, Math.round(game.queueBase * 0.22));
  }
  return out;
}

function publicSeedMessages(now: number, games: GameConfig[]): PublicChatMessage[] {
  const activeIds = new Set(games.filter((game) => game.status === 'active').map((game) => game.id));
  const out: PublicChatMessage[] = [];

  for (const item of SEED_MESSAGES) {
    if (!activeIds.has(item.gameId)) continue;
    out.push({
      id: `pc_seed_${item.gameId}_${item.authorId}_${item.minutesAgo}`,
      channelId: item.gameId,
      authorId: item.authorId,
      authorName: item.authorName,
      authorRole: 'user',
      body: item.body,
      createdAt: now - item.minutesAgo * MIN,
      lfg: null,
    });
  }

  for (const item of SEED_LFG) {
    if (!activeIds.has(item.gameId)) continue;
    out.push({
      id: `pc_lfg_${item.gameId}_${item.authorId}_${item.minutesAgo}`,
      channelId: item.gameId,
      authorId: item.authorId,
      authorName: item.authorName,
      authorRole: 'user',
      body: `${item.kind === 'squad' ? 'Looking for squad' : 'Challenge posted'} · ${item.format}`,
      createdAt: now - item.minutesAgo * MIN,
      lfg: {
        id: `lfg_${item.gameId}_${item.authorId}_${item.minutesAgo}`,
        kind: item.kind,
        format: item.format,
        input: item.input,
        wagerLabel: item.wagerLabel,
        entryFee: item.entryFee,
        status: 'open',
        creatorId: item.authorId,
        creatorName: item.authorName,
        targetName: null,
        filledBy: null,
        filledAt: null,
        matchId: null,
      },
    });
  }

  // Every other active game still gets a live welcome line from rotating regulars,
  // so no active game channel is ever empty.
  const regulars = [
    ['p_pixelrook', 'PixelRook'],
    ['p_novastrike', 'NovaStrike'],
    ['p_kryptic', 'KrypticAce'],
    ['p_valkyrie', 'ValkyrieX'],
    ['p_mako', 'MakoStrike'],
    ['p_titan', 'TitanFury'],
  ];
  games
    .filter((game) => game.status === 'active')
    .forEach((game, index) => {
      if (out.some((message) => message.channelId === game.id)) return;
      const [authorId, authorName] = regulars[index % regulars.length];
      out.push({
        id: `pc_seed_welcome_${game.id}`,
        channelId: game.id,
        authorId,
        authorName,
        authorRole: 'user',
        body: `${game.shortName} lobby is open — post a match or find a teammate.`,
        createdAt: now - (25 + index * 3) * MIN,
        lfg: null,
      });
    });

  return out.sort((a, b) => b.createdAt - a.createdAt);
}

function seedPrivateMessages(
  now: number,
  matches: UserMatch[],
  profile: UserProfile,
): Record<string, PrivateChatMessage[]> {
  const rooms: Record<string, PrivateChatMessage[]> = {};

  for (const match of matches) {
    const roomKey = h2hRoomKey(match.id);
    const messages: PrivateChatMessage[] = [];
    const startedAt = Math.min(now - 5 * MIN, match.createdAt + MIN);
    let sequence = 0;
    const push = (message: Omit<PrivateChatMessage, 'id' | 'roomKey'>) => {
      sequence += 1;
      messages.push({
        id: `pc_seed_${match.id}_${sequence}`,
        roomKey,
        ...message,
      });
    };

    if (match.status === 'open') {
      push({
        senderId: 'system',
        senderName: 'VANTA',
        senderRole: 'system',
        body: 'Private match chat created. It opens when an opponent accepts your challenge.',
        kind: 'system',
        createdAt: match.createdAt,
      });
      rooms[roomKey] = messages;
      continue;
    }

    const opponentName =
      match.opponentId === 'p_pixelrook'
        ? 'PixelRook'
        : match.opponentId === 'p_shadow'
          ? 'ShadowStriker'
          : match.opponentId === 'p_kryptic'
            ? 'KrypticAce'
            : match.opponentId === 'p_luna'
              ? 'LunaFrag'
              : match.opponentId === 'p_blaze'
                ? 'BlazeRunner'
                : 'Opponent';

    push({
      senderId: 'system',
      senderName: 'VANTA',
      senderRole: 'system',
      body: 'Match started — private room unlocked for both players and admins.',
      kind: 'system',
      createdAt: startedAt,
    });

    if (match.status === 'in_progress' || match.status === 'awaiting_confirmation' || match.status === 'disputed' || match.status === 'completed') {
      push({
        senderId: match.opponentId ?? 'opponent',
        senderName: opponentName,
        senderRole: 'opponent',
        body: `Lobby code: ${match.roomCode}. Ready when you are — good games!`,
        kind: 'text',
        createdAt: startedAt + 45_000,
      });
      push({
        senderId: profile.id,
        senderName: profile.username,
        senderRole: 'player',
        body: 'Joining now. GLHF.',
        kind: 'text',
        createdAt: startedAt + 75_000,
      });
    }

    if (match.status === 'awaiting_confirmation' || match.status === 'disputed' || match.status === 'completed') {
      const reporter =
        match.reportSubmittedBy === 'me' ? profile.username : opponentName;
      push({
        senderId: 'system',
        senderName: 'VANTA',
        senderRole: 'system',
        body: `${reporter} submitted score ${match.myScore ?? '—'}–${match.oppScore ?? '—'}.`,
        kind: 'system',
        createdAt: match.reportSubmittedAt ?? startedAt + 20 * MIN,
      });
    }

    if (match.status === 'disputed') {
      push({
        senderId: 'system',
        senderName: 'VANTA',
        senderRole: 'system',
        body: 'Dispute opened — Admin notified. Chat stays open as evidence.',
        kind: 'system',
        createdAt: match.dispute?.submittedAt ?? startedAt + 24 * MIN,
      });
    }

    if (match.status === 'completed') {
      push({
        senderId: 'system',
        senderName: 'VANTA',
        senderRole: 'system',
        body: `Match completed — ${match.result === 'win' ? profile.username : opponentName} won. Chat is now read-only.`,
        kind: 'system',
        createdAt: Math.min(now - 2 * MIN, (match.reportSubmittedAt ?? startedAt + 20 * MIN) + 3 * MIN),
      });
    }

    if (match.status === 'cancelled' || match.status === 'voided' || match.status === 'expired') {
      push({
        senderId: 'system',
        senderName: 'VANTA',
        senderRole: 'system',
        body: match.status === 'expired'
          ? 'Match expired — 100% refunded. Chat is now read-only.'
          : 'Match canceled — entry fees refunded. Chat is now read-only.',
        kind: 'system',
        createdAt: Math.min(now - 2 * MIN, startedAt + 5 * MIN),
      });
    }

    rooms[roomKey] = messages;
  }

  return rooms;
}

/**
 * Seeds the dual-layer chat state. Public channels are derived from active
 * games at runtime, so this only stores messages, moderation records and
 * private match rooms.
 */
export function buildChatSeed(
  now: number,
  games: GameConfig[],
  matches: UserMatch[],
  profile: UserProfile,
): ChatState {
  const publicMessages = publicSeedMessages(now, games);
  const flagGame = matches.find((match) => match.id === 'm_live2');

  return {
    publicMessages,
    privateMessages: seedPrivateMessages(now, matches, profile),
    mutes: [
      {
        id: 'cmute_seed_3001',
        userId: 'p_glitch',
        username: 'GlitchMamba',
        channelId: null,
        mutedUntil: now + 38 * MIN,
        mutedBy: 'Jules Park',
        reason: 'Off-platform payment solicitation in public chat (reported).',
        createdAt: now - 22 * MIN,
      },
    ],
    bans: [
      {
        id: 'cban_seed_3001',
        userId: 'p_karma',
        username: 'KarmaKid',
        bannedBy: 'Dana Reyes',
        reason: 'Repeated competitor advertising after two warnings.',
        createdAt: now - 3 * HOUR,
      },
    ],
    reports: [
      {
        id: 'cr_seed_3001',
        messageId: 'pc_seed_warzone_p_glitch_8',
        channelId: 'warzone',
        reporterId: 'p_pixelrook',
        reporterName: 'PixelRook',
        reportedUserId: 'p_glitch',
        reportedUsername: 'GlitchMamba',
        reason: 'Scam or off-platform payment attempt',
        details: 'Asking for CashApp side bets in Warzone chat — likely off-platform scam.',
        createdAt: now - 20 * MIN,
        status: 'open',
        resolvedBy: null,
        resolvedAt: null,
        resolution: null,
        messages: [],
      },
      {
        id: 'cr_seed_3002',
        messageId: 'pc_seed_bo7_p_rogue_16',
        channelId: 'bo7',
        reporterId: 'p_echo',
        reporterName: 'EchoSniper',
        reportedUserId: 'p_rogue',
        reportedUsername: 'RogueTide',
        reason: 'Other',
        details: 'Claimed their scrim post was spam; reviewed by support.',
        createdAt: now - 66 * MIN,
        status: 'resolved',
        resolvedBy: 'Kai Ito',
        resolvedAt: now - 40 * MIN,
        resolution: 'Reviewed — no rule break; reporter notified.',
        resolutionTag: 'Other',
        resolutionNote: 'Scrim post is allowed under public chat rules.',
        messages: [
          {
            id: 'stm_seed_3002_resolved',
            senderId: 's_support2',
            senderName: 'Kai Ito',
            senderRole: 'system',
            body: 'Marked resolved — Other.',
            createdAt: now - 40 * MIN,
          },
          {
            id: 'stm_seed_3002_note',
            senderId: 's_support2',
            senderName: 'Kai Ito',
            senderRole: 'staff',
            body: 'Internal note: Scrim post is allowed under public chat rules.',
            createdAt: now - 40 * MIN,
            internal: true,
          },
        ],
      },
    ],
    adminFlags: [
      {
        id: 'cflag_seed_3001',
        roomKey: 'h2h:m_flag',
        requestedBy: profile.id,
        requestedByName: profile.username,
        note: 'Dispute opened: Opponent score misreported — cropped scoreboard vs full VOD.',
        createdAt: now - 18 * MIN,
        resolvedAt: null,
        resolvedBy: null,
        disputeCaseId: 'dsp_3001',
        source: 'match_disputed',
        resolutionTag: null,
        resolutionNote: null,
      },
      ...(flagGame
        ? [
            {
              id: 'cflag_seed_3002',
              roomKey: h2hRoomKey(flagGame.id),
              requestedBy: profile.id,
              requestedByName: profile.username,
              note: 'Player requested admin help with a lobby code.',
              createdAt: now - 2 * HOUR,
              resolvedAt: now - 70 * MIN,
              resolvedBy: 'Jules Park',
              resolvedByRole: 'support' as const,
              source: 'call_admin' as const,
              resolutionTag: 'Other' as const,
              resolutionNote: 'Lobby issue resolved; player rejoined the room.',
            },
          ]
        : []),
    ],
    onlineBaseByGame: seedOnlineBases(games),
  };
}
