import type {
  AntiCheatFlag,
  AuditLogEntry,
  BracketTournamentTemplate,
  DisputeCase,
  Enforcement,
  GameConfig,
  GeoBlock,
  H2hFormat,
  KycRecord,
  PlatformId,
  PlatformSettings,
  StaffMember,
  SupportTicket,
  Tournament,
  UserProfile,
  WithdrawalRequest,
} from '../types';
import { GAME_META, US_STATES, STATE_CODES } from './games';
import {
  CATEGORY_LABELS,
  GAME_CATALOG,
  NON_AFFILIATION_DISCLAIMER,
  accountNoun,
} from './gameCatalog';
import { DEFAULT_PLATFORM_SETTINGS } from '../lib/fees';
import { slugify } from '../lib/platform';
import { isWinAdvanceGame } from '../lib/tournamentRules';
import { round2, uid } from '../lib/format';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export interface PlatformSeed {
  games: GameConfig[];
  h2hFormats: H2hFormat[];
  tournamentTemplates: BracketTournamentTemplate[];
  settings: PlatformSettings;
  staff: StaffMember[];
  auditLogs: AuditLogEntry[];
  disputes: DisputeCase[];
  antiCheatFlags: AntiCheatFlag[];
  kycRecords: KycRecord[];
  supportTickets: SupportTicket[];
  geoBlocks: GeoBlock[];
  enforcements: Enforcement[];
  withdrawals: WithdrawalRequest[];
}

/**
 * Seeds the dynamic configuration, staff operations and support data used by
 * /admin. Mirrors supabase/migrations seed rows; everything is plain mock data
 * stored in localStorage alongside the player database.
 */
export function buildPlatformSeed(
  now: number,
  tournaments: Tournament[],
  profile: UserProfile,
): PlatformSeed {
  /* ---------------- Games (39 pre-loaded Master Game Catalog titles) ---------------- */
  const games: GameConfig[] = GAME_CATALOG.map((entry) => {
    const meta = GAME_META[entry.id];
    return {
      id: entry.id,
      name: entry.name,
      shortName: entry.shortName,
      slug: entry.slug,
      genre: entry.genre,
      icon: entry.icon,
      accent: entry.accent,
      art: meta?.art ?? '',
      platforms: [...entry.platforms],
      gamertagType: entry.gamertagType,
      twitchCategoryId: entry.twitchCategoryId,
      status: 'active' as const,
      queueBase: entry.queueBase,
      restrictedTeams: [...entry.restrictedTeams],
      restrictedTeamsEnabled: entry.restrictedTeamsEnabled,
      category: CATEGORY_LABELS[entry.category],
      riskTier: entry.riskTier,
      disclaimer: entry.riskTier === 2 ? NON_AFFILIATION_DISCLAIMER : '',
      createdAt: now - 180 * DAY,
      updatedAt: now - 12 * DAY,
    };
  });

  /* ---------------- H2H format cards (from the catalog) ---------------- */
  const h2hFormats: H2hFormat[] = [];
  GAME_CATALOG.forEach((entry) => {
    const noun = accountNoun(entry.gamertagType);
    entry.formats.forEach((format, index) => {
      const rulePills = [...format.rulePills];
      h2hFormats.push({
        id: `${entry.id}__${slugify(format.name)}`,
        gameId: entry.id,
        name: format.name,
        badge: format.badge,
        rulePills,
        supportsRestrictedTeams: Boolean(format.supportsRestrictedTeams),
        sortOrder: index,
        teamSize: format.teamSize,
        teamSizes: format.teamSizes ? [...format.teamSizes] : [format.teamSize],
        scoreType: format.scoreType,
        description: format.description,
        entryFeeTiers: [5, 10, 25, 50, 100],
        matchTimerMins: format.matchTimerMins,
        confirmTimerMins: 30,
        disputeWindowMins: 10,
        tiebreakers: [...format.tiebreakers],
        defaultTiebreaker: format.defaultTiebreaker,
        partyUpInstructions: `Set up the lobby with: ${rulePills.join(' · ')}. Add your opponent using their ${noun}, confirm both players are in the match, and keep the final score screen or clip for disputes.`,
        isActive: true,
        updatedAt: now - 12 * DAY,
      });
    });
  });

  /* ---------------- Win-and-Advance bracket tournament templates ---------------- */
  // Every tournament on the platform runs as a Single-Elimination bracket.
  // Battle Royale titles use 1v1 Solo or 2v2 Duo Team Kill-Race brackets; all other titles run 1v1 brackets.
  const tournamentTemplates: BracketTournamentTemplate[] = [];
  const brTemplateSeeds: Array<{
    gameId: string;
    bracketMode: '1v1' | '2v2';
    name: string;
    formatCard: string;
    bracketSize: number;
    updatedDaysAgo: number;
  }> = [
    { gameId: 'fortnite', bracketMode: '1v1', name: 'Fortnite · 1v1 Zero Build Kill Race (Bo1 or Bo3) · 16-Player Bracket', formatCard: '1v1 Zero Build Kill Race (Bo1 or Bo3)', bracketSize: 16, updatedDaysAgo: 2 },
    { gameId: 'fortnite', bracketMode: '2v2', name: 'Fortnite · 2v2 Public Squads Kill Race (Uncapped) · 16-Team Bracket', formatCard: '2v2 Public Squads Kill Race (Uncapped)', bracketSize: 16, updatedDaysAgo: 2 },
    { gameId: 'warzone', bracketMode: '1v1', name: 'Warzone · 1v1 Kill Race (Uncapped) · 32-Player Bracket', formatCard: '1v1 Kill Race (Uncapped)', bracketSize: 32, updatedDaysAgo: 3 },
    { gameId: 'warzone', bracketMode: '2v2', name: 'Warzone · 2v2 Same-Squad Kill Race (Uncapped) · 16-Team Bracket', formatCard: '2v2 Same-Squad Kill Race (Uncapped)', bracketSize: 16, updatedDaysAgo: 3 },
    { gameId: 'bf6', bracketMode: '1v1', name: 'Battlefield 6: Redsec · 1v1 Solo Kill Challenge · 16-Player Bracket', formatCard: '1v1 Solo Kill Challenge', bracketSize: 16, updatedDaysAgo: 4 },
    { gameId: 'bf6', bracketMode: '2v2', name: 'Battlefield 6: Redsec · 2v2 Kill & Score Race · 16-Team Bracket', formatCard: '2v2 Same-Squad Kill & Score Race', bracketSize: 16, updatedDaysAgo: 4 },
  ];
  brTemplateSeeds.forEach((seed) => {
    tournamentTemplates.push({
      id: `tpl_${seed.gameId}_${seed.bracketMode}_${slugify(seed.formatCard).slice(0, 26)}`,
      gameId: seed.gameId,
      name: seed.name,
      bracketMode: seed.bracketMode,
      bracketSize: seed.bracketSize,
      formatCard: seed.formatCard,
      prizeStructure: 'dynamic',
      payoutSplit: [50, 30, 20],
      isActive: true,
      updatedAt: now - seed.updatedDaysAgo * DAY,
      updatedBy: 'Marcus Vale (Owner)',
    });
  });
  GAME_CATALOG.forEach((entry, entryIndex) => {
    if (!isWinAdvanceGame(entry.id)) return;
    const directCards = entry.formats.filter((format) => format.scoreType === 'direct');
    const isShortBracket = entry.id === 'bo7' || entry.id === 'mw4' || entry.id === 'bo6' || entry.id === 'cod-legacy';
    const isMlb = entry.id === 'mlb26' || entry.id === 'mlb25';
    const chosenCards = isMlb
      ? directCards.filter(
          (format) => format.name === 'Regular Teams (3 Innings)' || format.name === 'Diamond Dynasty (3 Innings)',
        )
      : directCards.slice(0, isShortBracket ? 1 : 2);
    chosenCards.forEach((format, index) => {
      const bracketSize = isShortBracket ? 8 : isMlb ? (index === 0 ? 8 : 16) : index === 0 ? 16 : 32;
      tournamentTemplates.push({
        id: `tpl_${entry.id}_${slugify(format.name)}`,
        gameId: entry.id,
        name: `${entry.shortName} · ${format.name} · ${bracketSize}-Player Bracket`,
        bracketMode: '1v1',
        bracketSize,
        formatCard: format.name,
        prizeStructure: 'dynamic',
        payoutSplit: [50, 30, 20],
        isActive: true,
        updatedAt: now - (entryIndex % 5 + 2) * DAY,
        updatedBy: 'Marcus Vale (Owner)',
      });
    });
  });

  /* ---------------- Platform settings ---------------- */
  const settings: PlatformSettings = {
    ...DEFAULT_PLATFORM_SETTINGS,
    updatedAt: now - 4 * DAY,
    updatedBy: 'Marcus Vale (Owner)',
  };

  /* ---------------- Staff roster ---------------- */
  const staff: StaffMember[] = [
    {
      id: 's_owner',
      name: 'Marcus Vale',
      email: 'marcus@vanta.gg',
      role: 'owner',
      status: 'active',
      shift: 'On call · escalations',
      ticketsResolved: 0,
      avgResolutionMins: 0,
      invitedAt: now - 420 * DAY,
      lastActiveAt: now - 3 * 60_000,
    },
    {
      id: 's_manager',
      name: 'Dana Reyes',
      email: 'dana@vanta.gg',
      role: 'manager',
      status: 'active',
      shift: 'Day · 08:00–16:00 ET',
      ticketsResolved: 4,
      avgResolutionMins: 14,
      invitedAt: now - 210 * DAY,
      lastActiveAt: now - 9 * 60_000,
    },
    {
      id: 's_hr',
      name: 'Priya Shah',
      email: 'priya@vanta.gg',
      role: 'hr',
      status: 'active',
      shift: 'Day · 09:00–17:00 ET',
      ticketsResolved: 0,
      avgResolutionMins: 0,
      invitedAt: now - 160 * DAY,
      lastActiveAt: now - 21 * 60_000,
    },
    {
      id: 's_support1',
      name: 'Jules Park',
      email: 'jules@vanta.gg',
      role: 'support',
      status: 'active',
      shift: 'Morning · 06:00–14:00 ET',
      ticketsResolved: 23,
      avgResolutionMins: 6,
      invitedAt: now - 88 * DAY,
      lastActiveAt: now - 2 * 60_000,
    },
    {
      id: 's_support2',
      name: 'Kai Ito',
      email: 'kai@vanta.gg',
      role: 'support',
      status: 'active',
      shift: 'Evening · 14:00–22:00 ET',
      ticketsResolved: 17,
      avgResolutionMins: 8,
      invitedAt: now - 45 * DAY,
      lastActiveAt: now - 12 * 60_000,
    },
    {
      id: 's_support3',
      name: 'Mara Voss',
      email: 'mara@vanta.gg',
      role: 'support',
      status: 'invited',
      shift: 'Night · 22:00–06:00 ET',
      ticketsResolved: 0,
      avgResolutionMins: 0,
      invitedAt: now - 6 * HOUR,
      lastActiveAt: now - 6 * HOUR,
    },
  ];

  /* ---------------- Withdrawal queue (other players; user's own stays in player wallet) ---------------- */
  const withdrawals: WithdrawalRequest[] = [
    {
      id: 'wd_7001',
      playerId: 'p_nova',
      playerName: 'NovaClutch',
      method: 'paypal',
      destination: 'nova.clutch@example.com',
      amount: 120,
      fee: 0,
      net: 120,
      status: 'Pending Review',
      createdAt: now - 22 * 60_000,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      paidAt: null,
    },
    {
      id: 'wd_7002',
      playerId: 'p_shadow',
      playerName: 'ShadowStriker',
      method: 'venmo',
      destination: '@ShadowStriker',
      amount: 320,
      fee: 0,
      net: 320,
      status: 'Pending Review',
      createdAt: now - 48 * 60_000,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      paidAt: null,
    },
    {
      id: 'wd_7003',
      playerId: 'p_blaze',
      playerName: 'BlazeRunner',
      method: 'paypal',
      destination: 'blaze.runner@example.com',
      amount: 75,
      fee: 1.5,
      net: 73.5,
      status: 'Pending Review',
      createdAt: now - 84 * 60_000,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      paidAt: null,
    },
    {
      id: 'wd_7004',
      playerId: 'p_rogue',
      playerName: 'RogueTide',
      method: 'paypal',
      destination: 'rogue.tide@example.com',
      amount: 480,
      fee: 1.5,
      net: 478.5,
      status: 'Pending Owner Approval',
      createdAt: now - 150 * 60_000,
      reviewedBy: 'Dana Reyes',
      reviewedAt: now - 60 * 60_000,
      reviewNote: 'Above the $250 threshold. Sent to Owner for final approval.',
      paidAt: null,
    },
    {
      id: 'wd_7005',
      playerId: 'p_echo',
      playerName: 'EchoSniper',
      method: 'venmo',
      destination: '@EchoSniper',
      amount: 90,
      fee: 0,
      net: 90,
      status: 'Approved',
      createdAt: now - 180 * 60_000,
      reviewedBy: 'Dana Reyes',
      reviewedAt: now - 156 * 60_000,
      reviewNote: 'KYC verified, fair-play score 93. Standard withdrawal.',
      paidAt: null,
    },
    {
      id: 'wd_7006',
      playerId: 'p_zero',
      playerName: 'ZeroChill',
      method: 'paypal',
      destination: 'zero.chill@example.com',
      amount: 25,
      fee: 0,
      net: 25,
      status: 'Pending Review',
      createdAt: now - 300 * 60_000,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      paidAt: null,
    },
    {
      id: 'wd_7007',
      playerId: 'p_luna',
      playerName: 'LunaFrag',
      method: 'paypal',
      destination: 'luna.frag@example.com',
      amount: 40,
      fee: 0,
      net: 40,
      status: 'Paid',
      createdAt: now - 21 * 60 * 60_000,
      reviewedBy: 'Dana Reyes',
      reviewedAt: now - 20 * 60 * 60_000,
      reviewNote: 'Standard withdrawal released.',
      paidAt: now - 19 * 60 * 60_000,
      payoutReference: 'PAYPAL-2M8Q-6621',
      payoutRail: 'PayPal',
      paidBy: 'Dana Reyes (Manager)',
    },
  ];

  /* ---------------- Disputes & anti-cheat flags ----------------
   * Real rows only: the staff dispute and anti-cheat queues read real backend rows.
   * No hardcoded demo dispute cases or fake flags are seeded. */
  // Seeded disputed match with the automatic internal staff-only dispute card.
  // The card is rendered only for Support / Manager / HR / Owner views.
  const seededSupportCardReason =
    'Dispute opened: Opponent score misreported — cropped 21-kill scoreboard vs full Twitch VOD showing 17–14.';
  const supportCaseSeed: DisputeCase = {
    id: 'dsp_3001',
    matchId: 'm_flag',
    game: 'fortnite',
    format: '1v1 Reload Kill Race (Bo1 or Bo3)',
    entryFee: 50,
    pot: 100,
    playerA: {
      id: profile.id,
      username: profile.username,
      sr: profile.sr,
      score: 14,
      vodUrl: 'https://www.twitch.tv/videos/2190000001',
      accountAgeDays: 186,
      twitchHandle: profile.twitchHandle ?? profile.username,
    },
    playerB: {
      id: 'p_nova',
      username: 'NovaClutch',
      sr: 1385,
      score: 21,
      vodUrl: '',
      accountAgeDays: 74,
      twitchHandle: 'NovaClutch',
    },
    reason: 'Opponent score misreported',
    details:
      'NovaClutch posted a cropped scoreboard showing 21 kills. My full Twitch VOD shows 17–14 after the 10-minute mark.',
    vodUrl: 'https://www.twitch.tv/videos/2190000001',
    vodTimestamp: '00:42:15',
    evidenceFiles: [{ name: 'final-scoreboard.png', size: 184320, type: 'image/png' }],
    status: 'open',
    flags: [],
    messages: [
      {
        id: 'dm_seed_3001_sys',
        sender: 'system',
        senderName: 'VANTA',
        body: `Dispute opened by ${profile.username}. Reported score 14–21.`,
        at: now - 18 * 60_000,
      },
      {
        id: 'dm_seed_3001_player',
        sender: 'player_a',
        senderName: profile.username,
        body: 'Opponent score misreported. NovaClutch posted a cropped scoreboard showing 21 kills; my full VOD shows 17–14 after the 10-minute mark.',
        at: now - 18 * 60_000,
      },
    ],
    openedAt: now - 18 * 60_000,
    isUserMatch: true,
    staffCard: {
      id: 'sdc_3001',
      caseId: 'dsp_3001',
      roomKey: 'h2h:m_flag',
      matchId: 'm_flag',
      source: 'match_disputed',
      conflictReason: seededSupportCardReason,
      createdAt: now - 18 * 60_000,
      updatedAt: now - 18 * 60_000,
    },
  };
  const disputes: DisputeCase[] = [supportCaseSeed];
  const antiCheatFlags: AntiCheatFlag[] = [];

  /* ---------------- KYC records ---------------- */
  const kycRecords: KycRecord[] = [
    {
      id: 'kyc_2001',
      username: 'FrostByte',
      legalName: 'Jamie Frost',
      stateCode: 'CA',
      age: 22,
      docType: 'State ID + Selfie',
      status: 'pending',
      submittedAt: now - 2 * HOUR,
    },
    {
      id: 'kyc_2002',
      username: 'LunaFrag',
      legalName: 'Mia Chen',
      stateCode: 'TX',
      age: 19,
      docType: 'Driver License + Selfie',
      status: 'pending',
      submittedAt: now - 5 * HOUR,
      note: 'New account (2 days) — match with dispute history.',
    },
    {
      id: 'kyc_2003',
      username: 'KiloFang',
      legalName: 'Andre Cole',
      stateCode: 'NV',
      age: 27,
      docType: 'Passport + Selfie',
      status: 'pending',
      submittedAt: now - 7 * HOUR,
      note: 'Address document pending review — secondary ID requested.',
    },
    {
      id: 'kyc_2004',
      username: 'VantaProspect',
      legalName: 'Tyler Reed',
      stateCode: 'OH',
      age: 17,
      docType: 'State ID',
      status: 'pending',
      submittedAt: now - 9 * HOUR,
      note: 'Document shows 17 years old. Under 18 — reject.',
    },
    {
      id: 'kyc_2005',
      username: 'GlitchMamba',
      legalName: 'Owen Park',
      stateCode: 'CA',
      age: 24,
      docType: 'Driver License + Selfie',
      status: 'approved',
      submittedAt: now - 3 * DAY,
      reviewedBy: 'Priya Shah',
      reviewedAt: now - 2 * DAY,
      note: 'Document clear, selfie match confirmed, 18+ verified.',
    },
    {
      id: 'kyc_2006',
      username: 'RogueTide',
      legalName: 'Devon Ellis',
      stateCode: 'WA',
      age: 29,
      docType: 'Passport + Selfie',
      status: 'rejected',
      submittedAt: now - 4 * DAY,
      reviewedBy: 'Priya Shah',
      reviewedAt: now - 3 * DAY,
      note: 'Document photo was unclear; selfie match could not be confirmed.',
    },
    {
      id: 'kyc_2007',
      playerId: profile.id,
      username: profile.username,
      legalName: profile.legalName,
      stateCode: profile.stateCode ?? 'CA',
      age: 24,
      docType: 'State ID + Selfie',
      status: 'approved',
      submittedAt: now - 12 * DAY,
      reviewedBy: 'Priya Shah',
      reviewedAt: now - 12 * DAY,
      note: 'Auto-verified during sandbox onboarding.',
    },
  ];

  /* ---------------- Support tickets (for HR metrics) ---------------- */
  const ticketSeeds: Array<[string, string, SupportTicket['channel'], SupportTicket['priority'], 'open' | 'resolved', string | null, string | null, number, number]> = [
    ['Where is my ACH deposit?', 'VortexKing', 'Live Chat', 'High', 'open', null, null, 14, 0],
    ['Cannot link my PSN gamertag', 'EmberQuinn', 'Email', 'Normal', 'open', null, null, 42, 0],
    ['Withdrawal still pending review', 'NovaClutch', 'Live Chat', 'Normal', 'open', 's_support1', 'Jules Park', 22, 0],
    ['Dispute evidence upload failed', 'KrypticAce', 'Discord', 'High', 'open', 's_support1', 'Jules Park', 55, 0],
    ['How does the score fallback timer work?', 'ZeroChill', 'Live Chat', 'Low', 'resolved', 's_support1', 'Jules Park', 140, 4],
    ['Tournament launched before I entered', 'MakoStrike', 'Email', 'Normal', 'resolved', 's_support2', 'Kai Ito', 190, 11],
    ['Two-factor code not arriving', 'OnyxWolf', 'Live Chat', 'High', 'resolved', 's_support2', 'Kai Ito', 260, 7],
    ['Change PayPal withdrawal email', 'TitanFury', 'Email', 'Normal', 'resolved', 's_support1', 'Jules Park', 320, 5],
    ['Opponent disconnected — entry refund', 'SableFPS', 'Discord', 'Normal', 'resolved', 's_support1', 'Jules Park', 400, 9],
    ['Twitch VOD expired before dispute', 'RogueTide', 'Email', 'High', 'resolved', 's_support2', 'Kai Ito', 480, 13],
    ['State eligibility question', 'JinxedAce', 'Live Chat', 'Low', 'resolved', 's_support2', 'Kai Ito', 520, 6],
    ['Account hacked report', 'CipherByte', 'Email', 'High', 'resolved', 's_support1', 'Jules Park', 610, 16],
  ];
  const supportTickets: SupportTicket[] = ticketSeeds.map(
    ([subject, player, channel, priority, status, assigneeId, assigneeName, openedMinsAgo, resolvedAfterMins], index) => {
      const id = `tkt_${3001 + index}`;
      const openedAt = now - openedMinsAgo * 60_000;
      const messages: NonNullable<SupportTicket['messages']> = [
        {
          id: `stm_seed_${3001 + index}_player`,
          senderId: 'seed_player',
          senderName: player,
          senderRole: 'player',
          body: `${subject}. Can someone from support take a look?`,
          createdAt: openedAt,
        },
      ];
      if (assigneeName) {
        messages.push({
          id: `stm_seed_${3001 + index}_staff`,
          senderId: assigneeId ?? 'seed_staff',
          senderName: assigneeName,
          senderRole: 'staff',
          body:
            status === 'resolved'
              ? 'Thanks for your patience — this is fixed on our side. Let us know if anything still looks off.'
              : 'Thanks for reaching out. I am checking this now and will update you here shortly.',
          createdAt: openedAt + Math.max(1, Math.round(resolvedAfterMins / 2)) * 60_000,
        });
      }
      if (status === 'resolved') {
        messages.push({
          id: `stm_seed_${3001 + index}_resolved`,
          senderId: assigneeId ?? 'seed_staff',
          senderName: assigneeName ?? 'Support',
          senderRole: 'system',
          body: 'Marked resolved — player confirmed the fix.',
          createdAt: now - (openedMinsAgo - resolvedAfterMins) * 60_000,
        });
      }
      return {
        id,
        subject,
        player,
        playerId: null,
        channel,
        priority,
        status,
        openedAt,
        resolvedAt: status === 'resolved' ? now - (openedMinsAgo - resolvedAfterMins) * 60_000 : null,
        assigneeId,
        assigneeName,
        resolvedBy: status === 'resolved' ? assigneeName : null,
        resolutionTag: null,
        resolutionNote: null,
        matchId: null,
        roomKey: null,
        disputeCaseId: null,
        lastReplyAt: messages.length > 1 ? messages[messages.length - 1].createdAt : null,
        messages,
      };
    },
  );

  /* ---------------- Geo compliance blocks ---------------- */
  const blockedAttempts: Record<string, [number, number]> = {
    FL: [6, 3],
    AZ: [2, 9],
    TN: [3, 14],
    LA: [1, 22],
    SC: [2, 30],
  };
  const geoBlocks: GeoBlock[] = Object.entries(blockedAttempts).map(([code, [attempts, hoursAgo]]) => {
    const stateName = US_STATES.find((name) => STATE_CODES[name] === code) ?? code;
    return { stateCode: code, stateName, attempts, lastAt: now - hoursAgo * HOUR };
  });

  /* ---------------- Enforcement history ---------------- */
  const enforcements: Enforcement[] = [
    {
      id: 'enf_4001',
      playerId: 'p_ronin',
      username: 'RoninSix',
      type: 'suspend',
      reason: 'Collusion in Sunday Circuit — shared party with opponent for three matches.',
      expiresAt: now + 3 * DAY,
      active: true,
      issuedBy: 'Dana Reyes',
      issuedByRole: 'manager',
      createdAt: now - 4 * DAY,
    },
    {
      id: 'enf_4002',
      playerId: 'p_jinx',
      username: 'JinxedAce',
      type: 'warn',
      reason: 'Toxic chat in match room. First offense warning.',
      expiresAt: null,
      active: true,
      issuedBy: 'Dana Reyes',
      issuedByRole: 'manager',
      createdAt: now - 2 * DAY,
    },
  ];

  /* ---------------- Audit log history (immutable) ---------------- */
  const auditLogs: AuditLogEntry[] = [
    {
      id: 'aud_5001',
      actorId: 's_manager',
      actorName: 'Dana Reyes',
      actorRole: 'manager',
      actionType: 'tournament.create',
      targetTable: 'tournaments',
      targetId: 't-firestorm',
      summary: 'Created tournament "Friday Night Firestorm" (Warzone, $10 entry, 32 cap).',
      reason: 'Weekly featured 1v1 kill-race bracket event.',
      beforeState: null,
      afterState: { title: 'Friday Night Firestorm', game: 'warzone', capacity: 32, entryFee: 10 },
      createdAt: now - 72 * HOUR,
    },
    {
      id: 'aud_5002',
      actorId: 's_owner',
      actorName: 'Marcus Vale',
      actorRole: 'owner',
      actionType: 'settings.update',
      targetTable: 'platform_settings',
      targetId: 'global',
      summary: 'Updated Tournament Platform Fee from 20% to 10%.',
      reason: 'Pricing update — 10% tournament fee ships with 90% dynamic prize pools.',
      beforeState: { tournamentFeePct: 20 },
      afterState: { tournamentFeePct: 10 },
      createdAt: now - 4 * DAY,
    },
    {
      id: 'aud_5003',
      actorId: 's_hr',
      actorName: 'Priya Shah',
      actorRole: 'hr',
      actionType: 'kyc.approve',
      targetTable: 'profiles',
      targetId: 'GlitchMamba',
      summary: 'Approved KYC for GlitchMamba (CA, 24).',
      reason: 'Document clear, selfie match confirmed, 18+ verified.',
      beforeState: { kyc_status: 'pending' },
      afterState: { kyc_status: 'verified' },
      createdAt: now - 2 * DAY,
    },
    {
      id: 'aud_5004',
      actorId: 's_hr',
      actorName: 'Priya Shah',
      actorRole: 'hr',
      actionType: 'kyc.reject',
      targetTable: 'profiles',
      targetId: 'RogueTide',
      summary: 'Rejected KYC for RogueTide (WA) — document unclear, selfie match failed.',
      reason: 'Document photo was unclear; selfie match could not be confirmed.',
      beforeState: { kyc_status: 'pending' },
      afterState: { kyc_status: 'rejected' },
      createdAt: now - 3 * DAY,
    },
    {
      id: 'aud_5005',
      actorId: 's_manager',
      actorName: 'Dana Reyes',
      actorRole: 'manager',
      actionType: 'payout.approve',
      targetTable: 'withdrawals',
      targetId: 'wd_7005',
      summary: 'Approved $90.00 Venmo withdrawal for EchoSniper (net $90.00).',
      reason: 'KYC verified, fair-play score 93. Standard withdrawal.',
      beforeState: { status: 'Pending Review' },
      afterState: { status: 'Approved' },
      createdAt: now - 156 * 60_000,
    },
    {
      id: 'aud_5007',
      actorId: 's_manager',
      actorName: 'Dana Reyes',
      actorRole: 'manager',
      actionType: 'enforcement.issue',
      targetTable: 'enforcements',
      targetId: 'enf_4001',
      summary: 'Suspended RoninSix for 7 days (collusion).',
      reason: 'Shared party with opponent for three matches in Sunday Circuit.',
      beforeState: null,
      afterState: { type: 'suspend', expiresInDays: 7 },
      createdAt: now - 4 * DAY,
    },
    {
      id: 'aud_5008',
      actorId: 's_hr',
      actorName: 'Priya Shah',
      actorRole: 'hr',
      actionType: 'staff.invite',
      targetTable: 'staff',
      targetId: 's_support3',
      summary: 'Invited Mara Voss as Support Agent (Night shift).',
      reason: 'Backfill night-shift coverage for dispute queue.',
      beforeState: null,
      afterState: { role: 'support', status: 'invited', shift: 'Night · 22:00–06:00 ET' },
      createdAt: now - 6 * HOUR,
    },
  ];

  return {
    games,
    h2hFormats,
    tournamentTemplates,
    settings,
    staff,
    auditLogs,
    disputes,
    antiCheatFlags,
    kycRecords,
    supportTickets,
    geoBlocks,
    enforcements,
    withdrawals,
  };
}

/** Helper for building brand-new tournaments from the admin console. */
export function newTournamentId(): string {
  return `t_${uid('n').slice(2)}`;
}

export function expectedPool(entrants: number, entryFee: number, feePct: number): number {
  return round2(entrants * entryFee * (1 - feePct / 100));
}
