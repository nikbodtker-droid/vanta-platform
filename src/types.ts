// Games and H2H formats are dynamic: admins can add new ones from Platform Settings.
export type GameId = string;
export type PlatformId =
  | 'PC'
  | 'PlayStation'
  | 'Xbox'
  | 'Crossplay'
  | 'PlayStation 5'
  | 'PlayStation 4'
  | 'Xbox Series X/S'
  | 'PS/Xbox Controller';
export type MatchFormat = string;
export type MatchmakingMode = 'balanced' | 'any';
export type Tiebreaker =
  | 'Highest Damage'
  | 'Rematch'
  | 'Total Score'
  | 'Replay Review'
  | 'Best K/D'
  | 'Sudden Death';
export type StaffRole = 'player' | 'support' | 'hr' | 'manager' | 'owner';
export type KycStatus = 'unverified' | 'pending' | 'verified' | 'rejected';
export type SkillRestriction = 'all' | 'similar';
export type TierName = 'Bronze' | 'Silver' | 'Gold' | 'Diamond';
export type FormResult = 'W' | 'L';
export type AccountKey =
  | 'activision'
  | 'epic'
  | 'ea'
  | 'psn'
  | 'xbox'
  | '2k'
  | 'mlb'
  | 'sports'
  | 'ubisoft'
  | 'ingame'
  | 'embark'
  | 'marvel'
  | 'battletag'
  | 'apex'
  | 'pubg'
  | 'wbgames'
  | 'capcom'
  | 'tekken'
  | 'brawlhalla'
  | 'riot'
  | 'codmobile'
  | 'pubgmobile'
  | 'playertag'
  | 'pool';

/** Catalog risk tier: 1 = Standard, 2 = Moderate-Risk (shows the non-affiliation disclaimer). */
export type GameRiskTier = 1 | 2;

export interface Player {
  id: string;
  username: string;
  gamertag: string;
  platform: PlatformId;
  sr: number;
  wins: number;
  losses: number;
  recentForm: FormResult[];
  fairPlayPct: number;
  accent: string;
  /** Linked Twitch handle (without the twitch.tv/ prefix). Falls back to username. */
  twitchHandle?: string | null;
}

export type LinkedAccounts = Record<AccountKey, string | null>;

export type AccountStatus = 'active' | 'suspended' | 'banned';

/** Identifiers blocked after a permanent ban (3rd false-report strike). */
export interface PlayerBlacklist {
  gamertags: string[];
  twitchId: string | null;
  payoutHandles: string[];
  at: number;
}

export interface TermsSignatureRecord {
  version: string;
  signature: string;
  signedAt: number;
  ip: string;
  legalName: string;
}

export interface UserProfile extends Player {
  legalName: string;
  /** Competitor display name collected in Step 1 of the Pre-Play Onboarding Gate. */
  displayName?: string | null;
  /** 2-Step Pre-Play Onboarding Gate & e-signature audit fields. */
  onboarding_completed?: boolean;
  accepted_terms_version?: string | null;
  accepted_terms_at?: number | null;
  terms_esign_signature?: string | null;
  terms_esign_ip?: string | null;
  terms_signature_history?: TermsSignatureRecord[];
  date_of_birth?: string | null;
  phone?: string | null;
  legal_first_name?: string | null;
  legal_last_name?: string | null;
  verified_legal_name?: string | null;
  residential_address?: string | null;
  residential_city?: string | null;
  residential_state?: string | null;
  residential_zip?: string | null;
  email: string;
  stateCode: string | null;
  linkedAccounts: LinkedAccounts;
  role: StaffRole;
  kycStatus: KycStatus;
  twitchUserId?: string | null;
  createdAt?: number;
  /** Financial penalty ladder state (Owner-configurable strikes). */
  falseReportStrikes?: number;
  status?: AccountStatus;
  suspendedUntil?: number | null;
  bannedAt?: number | null;
  blacklist?: PlayerBlacklist | null;
  /** Free-tournament reward points and badges. */
  rp?: number;
  badges?: string[];
}

export interface OnboardingState {
  completed: boolean;
  ageConfirmed: boolean;
  stateCode: string | null;
  eligible: boolean;
  confirmedAt: number | null;
}

/** 4-Step New Player Launch Checklist state (dismissal + verified stream self-test). */
export interface LaunchChecklistState {
  dismissedAt: number | null;
  streamTestPassedAt: number | null;
  /** Short label of the passing stream check, for example "720p30 · VOD · Clips". */
  streamTestLabel?: string | null;
}

/**
 * Wallet buckets:
 * - unplayedDeposit: deposited funds with 1x playthrough, drained first on entries.
 * - playCredits: referral play credits (non-withdrawable), drained second.
 * - available: withdrawable balance, drained last.
 * - playableBalance: total playable balance (unplayedDeposit + playCredits + available).
 * - pendingAch tracks legacy ACH deposits still clearing.
 */
export type W9WalletStatus = 'not_required' | 'pending' | 'verified';

export interface WalletState {
  playCredits: number;
  available: number;
  pendingAch: number;
  /** Deposited balance with 1x playthrough, drained before other buckets. */
  unplayedDeposit?: number;
  /** Total playable balance (unplayed deposit + referral play credits + withdrawable). */
  playableBalance?: number;
  /** Explicit aliases for the ledger buckets. */
  withdrawableBalance?: number;
  referralPlayCredits?: number;
  unplayedDepositBalance?: number;
  /** All-time deposits and current-calendar-year deposit total. */
  totalDeposits?: number;
  totalDepositsCurrentYear?: number;
  /** Current-calendar-year entry fees paid, gross winnings, and net winnings. */
  totalEntryFeesPaid?: number;
  totalGrossWinnings?: number;
  annualNetWinnings?: number;
  /** Calendar year used for the current-year totals above. */
  ledgerYear?: number;
  /** Tax identity summary mirrored from the Form W-9 on file. */
  w9Status?: W9WalletStatus;
  w9SignedAt?: number | null;
  w9SignedIp?: string | null;
  w9LegalName?: string | null;
  w9BusinessName?: string | null;
  w9TaxClassification?: string | null;
  w9Address?: string | null;
  w9TinLast4?: string | null;
  withdrawalsThisMonth: number;
  withdrawalMonthKey: string;
}

export type PayoutBucket = 'play_credits' | 'available_cash';

/** Exact split of a paid entry across the wallet's spend buckets. */
export interface SpendSplit {
  unplayedDeposit?: number;
  playCredits: number;
  cash: number;
}

export type TxType =
  | 'deposit'
  | 'entry'
  | 'winnings'
  | 'fee'
  | 'withdrawal'
  | 'refund'
  | 'cashback'
  | 'commission'
  | 'vip'
  | 'adjustment'
  | 'false_report_penalty'
  | 'ban_forfeiture'
  | 'processor_fee'
  | 'match_entry'
  | 'match_win'
  | 'platform_fee';

/** Canonical transaction_history event names required by the wallet ledger. */
export type LedgerEventType =
  | 'deposit'
  | 'processor_fee'
  | 'match_entry'
  | 'match_win'
  | 'platform_fee'
  | 'withdrawal';
export type TxStatus =
  | 'Completed'
  | 'Pending ACH'
  | 'Card Verification / Hold'
  | 'Pending Review'
  | 'Processing'
  | 'Rejected'
  | 'Voided';

/** Funding rail for deposit transactions. */
export type DepositMethod = 'gocardless_ach' | 'card';

export interface Transaction {
  id: string;
  type: TxType;
  /** Canonical transaction_history event name for wallet-ledger rows. */
  eventType?: LedgerEventType;
  title: string;
  detail: string;
  amount: number;
  status: TxStatus;
  createdAt: number;
  reference?: string;
  /** Funding rail for deposit transactions (ACH or card). */
  depositMethod?: DepositMethod;
  /** Estimated clearing / review timestamp for pending rows. */
  clearsAt?: number;
  /** Wallet bucket the amount landed in (for credits) or came from. */
  bucket?: PayoutBucket | 'pending_ach';
  /** Entry split applied when this transaction paid for an entry. */
  split?: SpendSplit;
  /** Wallet owner for team ledger rows (2v2 teammate prizes are excluded from the demo user's personal totals). */
  playerId?: string;
}

export type WithdrawalStatus =
  | 'Pending Review'
  | 'Pending Owner Approval'
  | 'Approved'
  | 'Paid'
  | 'Rejected';

/** External payout rail used when a staff member releases an approved withdrawal. */
export type PayoutRail = 'PayPal' | 'Venmo' | 'ACH' | 'Instant Payout';

export interface WithdrawalRequest {
  id: string;
  playerId?: string;
  playerName?: string;
  method: 'paypal' | 'venmo';
  destination: string;
  amount: number;
  fee: number;
  net: number;
  status: WithdrawalStatus;
  createdAt: number;
  reviewedBy?: string | null;
  reviewedAt?: number | null;
  reviewNote?: string | null;
  paidAt?: number | null;
  /** External payout transaction / trace reference. Required before a request can become Paid. */
  payoutReference?: string | null;
  /** Rail that carried the external payout (PayPal, Venmo, ACH or Instant Payout). */
  payoutRail?: PayoutRail | null;
  /** Staff releaser who locked the Paid receipt. */
  paidBy?: string | null;
}

export interface Challenge {
  id: string;
  creatorId: string;
  game: GameId;
  platforms: PlatformId[];
  format: MatchFormat;
  entryFee: number;
  skillRestriction: SkillRestriction;
  tiebreaker: Tiebreaker;
  createdAt: number;
  status: 'open' | 'accepted' | 'closed';
  /** Format card badge pill (e.g. BR, TDM, GUNFIGHT). */
  formatBadge?: string;
  /** Rule pills shown on the challenge card and in the match room. */
  formatRules?: string[];
  /** Teams banned from the match when the creator enabled Restricted Teams. */
  restrictedTeams?: string[];
  /** Open challenge: the creator must approve the joining opponent before entry fees lock. */
  approvalRequired?: boolean;
  /** 2v2 team challenge: Total Prize Pool (selected tier = total prize pool). */
  teamTotalPot?: number;
  /** 2v2 team challenge: per-player entry share (25% of the prize pool). */
  teamPlayerShare?: number;
  /** 2v2 team challenge: invited teammate locked into the creator's duo. */
  teammateId?: string;
  teammateUsername?: string;
  /** 2v2 team challenge: how the creator's team entry was paid. */
  teamPaymentMode?: TeamPaymentMode;
}

/** Join request for an open challenge that needs creator approval. */
export interface JoinRequest {
  id: string;
  challengeId: string;
  matchId: string | null;
  requesterId: string;
  creatorId: string;
  status: 'pending' | 'approved' | 'declined';
  reason?: string | null;
  createdAt: number;
  decidedAt?: number | null;
}

export type UserMatchStatus =
  | 'pending_teammate'
  | 'open'
  | 'in_progress'
  | 'awaiting_confirmation'
  | 'disputed'
  | 'completed'
  | 'voided'
  | 'cancelled'
  | 'expired';

export interface MutualCancelState {
  requestedByMe: boolean;
  requestedByOpponent: boolean;
  cancelledAt?: number | null;
}

export interface EvidenceFile {
  name: string;
  size: number;
  type: string;
}

export interface MatchDispute {
  reason: string;
  details: string;
  vodUrl: string;
  vodTimestamp: string;
  evidenceFiles: EvidenceFile[];
  submittedAt: number;
  submittedBy: 'me' | 'opponent';
}

/** How a 2v2 team funds its Team Entry (50% of the Total Prize Pool). */
export type TeamPaymentMode = 'split_entry' | 'captain_covers';

export type TeamInviteStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';

/**
 * 2v2 team escrow + prize data stored on the match record.
 * Total Prize Pool = selected entry tier. Team Entry = 50% of the prize pool per side.
 * Per-Player Entry Share = 25% of the prize pool. Platform fee is the existing h2hFeePct.
 */
export interface TeamMatchDetails {
  totalPot: number;
  teamEntry: number;
  playerShare: number;
  paymentMode: TeamPaymentMode;
  captainId: string;
  captainUsername: string;
  teammateId: string;
  teammateUsername: string;
  /** Teammate's linked gamertag for this game at invite/accept time (null = not linked). */
  teammateGamertag: string | null;
  /** Locked prize split of Net Team Prize (prize pool minus platform fee). Split Entry is always 50/50; Captain Covers stores 0–50% teammate share. */
  teammateSharePct: number;
  captainSharePct: number;
  /** Teammate entry cost today: 1 player share in Split Entry, $0 when Captain Covers. */
  teammateEntryCost: number;
  /** Captain's escrowed payment deducted on creation (1 share or the full Team Entry). */
  captainEntryPaid: number;
  captainSpend: SpendSplit | null;
  /** Teammate's entry deducted on accept (0 when covered by Captain). */
  teammateEntryPaid: number;
  inviteStatus: TeamInviteStatus;
  inviteSentAt: number;
  /** 15-minute invite expiry — decline or expiry cancels the match and refunds the Captain 100%. */
  inviteExpiresAt: number;
  acceptedAt: number | null;
  declinedAt: number | null;
  expiredAt: number | null;
  cancelledAt?: number | null;
  /** Locked exact dollar prizes after the platform fee (Captain % / Teammate %). */
  captainPayout: number;
  teammatePayout: number;
  /** Set when the teammate explicitly accepts Single Payer prize split terms (captain covers). */
  payoutTermsAcceptedAt?: number | null;
  /** Populated on settlement. */
  captainPaid?: number;
  teammatePaid?: number;
  settledAt?: number | null;
  /** Populated when a pending invite or match is cancelled/expired and escrow is refunded. */
  refundedAmount?: number;
  refundedAt?: number | null;
  intent: 'matchmaking' | 'challenge';
  skillRestriction?: SkillRestriction;
  /** Opposing duo teammate (the opponentId is the opposing captain). */
  opponentTeammateId?: string | null;
  opponentTeammateUsername?: string | null;
}

export interface UserMatch {
  id: string;
  opponentId: string | null;
  isCustomOpen: boolean;
  challengeId?: string;
  game: GameId;
  platform: PlatformId;
  platforms: PlatformId[];
  format: MatchFormat;
  entryFee: number;
  pot: number;
  fee: number;
  netPayout: number;
  tiebreaker: Tiebreaker;
  roomCode: string;
  status: UserMatchStatus;
  createdAt: number;
  matchDeadline: number;
  myScore: number | null;
  oppScore: number | null;
  reportSubmittedBy: 'me' | 'opponent' | null;
  reportSubmittedAt: number | null;
  confirmationDeadline: number | null;
  disputeDeadline?: number | null;
  dispute: MatchDispute | null;
  result: 'win' | 'loss' | null;
  /** How the final score was agreed when the match settled. */
  settledBy?: 'confirm' | 'matching_score' | 'auto' | 'sandbox' | 'staff' | 'tiebreak' | null;
  /** When the match reached final settled status (ms). Starts the 10-minute Win Receipt grace window. */
  settledAt?: number | null;
  /** AI Watcher optical consensus at settlement (0–1), shown on the public Win Receipt. */
  aiConfidence?: number | null;
  /** Skill Rating change applied to the demo player and opponent on settlement. */
  mySrDelta?: number;
  opponentSrDelta?: number;
  streamReady: boolean;
  /** How the entry fee was funded (Play Credits first, then Available Cash). */
  spend?: SpendSplit | null;
  /** Mutual cancel requests before play begins (both sides required). */
  mutualCancel?: MutualCancelState | null;
  /** Match expiration outcome when the H2H Match Expiration Timer ends with no score report. */
  expiredAt?: number | null;
  /** 100% entry refund returned to the original wallet buckets on automatic expiry. */
  expirationRefund?: number;
  /** Format card badge pill shown in the match room. */
  formatBadge?: string;
  /** Rule pills (win condition, mode, quarters, innings, difficulty...). */
  formatRules?: string[];
  /** Teams banned from the match when Restricted Teams was checked. */
  restrictedTeams?: string[];
  /** Open challenge posted with creator approval required. */
  approvalRequired?: boolean;
  /** 2v2 team match escrow, teammate invite and locked prize split. */
  team?: TeamMatchDetails | null;
  /** Sports games: a tied score never settles the match. The tie is recorded, then players redo the match. */
  tieRedo?: {
    reportedBy: 'me' | 'opponent' | 'both';
    myScore: number;
    oppScore: number;
    times: number;
    at: number;
  } | null;
  /** Highest Damage tie: the tied score is accepted; both players submit their damage and the higher damage wins. */
  tiebreak?: {
    myScore: number;
    oppScore: number;
    reportedBy: 'me' | 'opponent' | 'both';
    at: number;
    myDamage?: number | null;
    oppDamage?: number | null;
    resolvedAt?: number | null;
  } | null;
}

export type TournamentFormat = 'Single Elimination';
export type BracketMode = '1v1' | '2v2';
export type TournamentDivision = 'Open Division' | 'Gold & Under' | 'Silver & Under';
/** Dynamic pool = entrants × entry fee × (1 − fee). Guaranteed = fixed $X paid regardless of entrants. */
export type PrizePoolMode = 'dynamic' | 'guaranteed';

/** How a 2v2 Duo Team Bracket entry is funded. */
export type DuoPaymentMode = 'captain_covers' | 'split_entry';

/** Locked 2v2 duo roster details (set only after the partner accepts the invite). */
export interface RegisteredDuo {
  inviteId: string;
  captainId: string | null;
  captainUsername: string;
  teammateId: string;
  teammateUsername: string;
  paymentMode: DuoPaymentMode;
  /** Official bracket slot assigned when the partner accepted. */
  spot: number;
  /** Partner's paid split share (0 when the captain covered the team entry). */
  teammatePaid: number;
  /** Locked teammate share of the team's net prize (50 for Split Entry; 0–50 custom for Single Payer). */
  teammateSharePct?: number;
  /** Locked captain share of the team's net prize (the remainder). */
  captainSharePct?: number;
  /** Set when the partner accepted the prize split terms before the spot locked. */
  payoutTermsAcceptedAt?: number | null;
}

export interface RegisteredPlayer {
  playerId: string | null;
  username: string;
  sr: number;
  wins: number;
  losses: number;
  isUser?: boolean;
  joinedAt: number;
  /** How the user's entry fee was funded (Play Credits first, then Available Cash). */
  spend?: SpendSplit | null;
  /** VIP cashback credited on this entry (clawed back if the tournament is cancelled). */
  cashback?: number;
  cashbackBucket?: PayoutBucket | null;
  /** 2v2 Duo Team Bracket: locked captain + partner roster. */
  duo?: RegisteredDuo | null;
}

/** Lifecycle of a 2v2 duo tournament invite. Only `accepted` locks a bracket spot. */
export type DuoInviteStatus =
  | 'pending'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'cancelled'
  | 'full'
  | 'started';

/**
 * 2v2 Duo Tournament invite. The captain's entry hold stays in pending escrow
 * and no bracket spot is assigned until the invited partner accepts.
 */
export interface DuoInvite {
  id: string;
  tournamentId: string;
  captainId: string;
  captainUsername: string;
  captainSr: number;
  captainTwitch?: string | null;
  teammateId: string;
  teammateUsername: string;
  teammateSr: number;
  teammateTwitch?: string | null;
  paymentMode: DuoPaymentMode;
  /** Full team entry fee (tournament.entryFee). */
  teamEntryFee: number;
  /** Captain's escrowed hold: full team entry or the captain's half on a split. */
  captainDue: number;
  captainSpend: SpendSplit | null;
  /** Partner's share when paymentMode is split_entry; 0 when the captain covers. */
  teammateDue: number;
  teammateSpend?: SpendSplit | null;
  /** Teammate share of the team's net prize: locked 50% for Split Entry, custom 0–50% for Single Payer. */
  teammateSharePct?: number;
  /** Set when the partner accepts the prize split terms. */
  payoutTermsAcceptedAt?: number | null;
  status: DuoInviteStatus;
  createdAt: number;
  expiresAt: number;
  respondedAt?: number | null;
  /** Official bracket slot, assigned only when the partner accepts. */
  spot?: number | null;
  /** Amount returned to the captain when the pending hold was released. */
  refunded?: number | null;
  /** Pending escrow hold transaction id (marked Voided on refund / Completed on lock). */
  holdTxId?: string | null;
}

/** In-app notification and activity feed entry for a player. */
export interface AppNotification {
  id: string;
  /** Recipient player id (demo user id or a registered platform player id). */
  recipientId: string;
  recipientUsername: string;
  kind:
    | 'duo_invite'
    | 'duo_declined'
    | 'duo_expired'
    | 'duo_cancelled'
    | 'duo_full'
    | 'duo_started'
    | 'duo_locked';
  title: string;
  body: string;
  createdAt: number;
  readAt?: number | null;
  tournamentId?: string;
  inviteId?: string;
  /** Partner invites show Accept & Lock Spot / Decline actions. */
  actionable?: boolean;
}

export interface PrizeSlot {
  place: string;
  label: string;
  pct: number;
  amount: number;
}

export type BracketRound =
  | `Round of ${number}`
  | 'Quarterfinals'
  | 'Semifinals'
  | 'Final'
  | 'Grand Final';

export type BracketMatchStatus = 'waiting' | 'ready' | 'awaiting_confirmation' | 'disputed' | 'completed';

/** Which earlier match feeds this slot: its winner or its loser. */
export interface BracketFeeder {
  matchId: string;
  take: 'winner' | 'loser';
}

export interface BracketMatch {
  id: string;
  round: BracketRound;
  label: string;
  playerA: string;
  playerB: string;
  playerAIsUser?: boolean;
  playerBIsUser?: boolean;
  placeholder?: boolean;
  formatLabel: string;
  /** Bracket template Format Card (e.g. MyTeam · 1v1, Regular Teams (3 Innings), 1v1 Kill Race (Uncapped)). */
  formatCard?: string;
  /** Asynchronous single-elimination bracket side. */
  bracket?: 'winners' | 'grand_final';
  roundIndex?: number;
  feederA?: BracketFeeder | null;
  feederB?: BracketFeeder | null;
  status?: BracketMatchStatus;
  startedAt?: number | null;
  matchDeadline?: number | null;
  playerAScore?: number | null;
  playerBScore?: number | null;
  reportedBy?: 'A' | 'B' | null;
  reportedAt?: number | null;
  confirmationDeadline?: number | null;
  /** How the bracket result was settled (confirm, matching score, fallback auto-confirm, etc.). */
  settledBy?: 'confirm' | 'matching_score' | 'simulated' | 'auto' | 'staff' | 'bye' | null;
  winner?: string | null;
  winnerIsUser?: boolean;
  completedAt?: number | null;
  disputedAt?: number | null;
  disputeReason?: string | null;
  disputeId?: string | null;
  /** Sandbox time when a non-user match auto-plays (keeps the demo bracket moving). */
  simAt?: number | null;
  /** Sports games: a tied score never settles the bracket match. The tie is recorded, then players redo the match. */
  tieRedo?: {
    reportedBy: 'A' | 'B' | 'both';
    playerAScore: number;
    playerBScore: number;
    times: number;
    at: number;
  } | null;
}

export interface Tournament {
  id: string;
  title: string;
  tagline: string;
  game: GameId;
  format: TournamentFormat;
  division: TournamentDivision;
  entryFee: number;
  capacity: number;
  grossEntries: number;
  platformFee: number;
  prizePool: number;
  /** Prize pool funding model chosen at creation (defaults to dynamic). */
  prizePoolMode?: PrizePoolMode;
  /** Fixed total prize pool for guaranteed events ($X regardless of entrants). */
  guaranteedPrizePool?: number | null;
  prizeSplit: number[];
  startsAt: number;
  description: string;
  rules: string[];
  registeredPlayers: RegisteredPlayer[];
  bracket: BracketMatch[];
  featured?: boolean;
  status?: 'scheduled' | 'live' | 'completed' | 'cancelled';
  /** Tournament Builder template that pre-filled this event (bracket:<id>). */
  templateId?: string;
  /** Bracket mode: 1v1 Solo Bracket or 2v2 Duo Team Bracket (BR kill-race titles). */
  bracketMode?: BracketMode;
  /** Bracket template format card (e.g. MyTeam · 1v1, Regular Teams (3 Innings), 1v1 Kill Race (Uncapped)). */
  formatCard?: string;
  createdAt?: number;
  /** True only for events created in Staff Console (mirrored to the backend prewarm cron). */
  createdInStaffConsole?: boolean;
  /** Free-entry reward table (Play Credits / RP / badges). */
  awards?: FreeTournamentReward[];
  /** Rewards released at finalization (paid cash or free Play Credits / RP / badges). */
  payouts?: TournamentPayout[];
  champion?: string | null;
  runnerUp?: string | null;
  thirdPlace?: string | null;
  bracketLockedAt?: number | null;
}

export interface FreeTournamentReward {
  place: number;
  label: string;
  playCredits: number;
  rp: number;
  badge?: string | null;
}

/** Locked 2v2 duo split of a team's tournament prize (accepted prize terms at entry). */
export interface TournamentDuoPayoutSplit {
  captainId: string | null;
  captainUsername: string;
  captainSharePct: number;
  captainAmount: number;
  teammateId: string;
  teammateUsername: string;
  teammateSharePct: number;
  teammateAmount: number;
}

export interface TournamentPayout {
  username: string;
  place: number;
  /** Cash amount for paid events (0 for free events). */
  amount: number;
  playCredits?: number;
  rp?: number;
  badge?: string | null;
  bucket: PayoutBucket;
  paidAt: number;
  /** Wallet transaction for the Captain's share (the full amount when there is no duo split). */
  txId?: string | null;
  /** Teammate wallet credit transaction when the winner is a locked 2v2 duo. */
  teammateTxId?: string | null;
  /** Set when a locked 2v2 duo won this paid place: Captain gets the rest, teammate gets the accepted share. */
  split?: TournamentDuoPayoutSplit | null;
  isUser?: boolean;
}

export interface AppDatabase {
  version: number;
  viewRole: StaffRole;
  onboarding: OnboardingState;
  /** 4-Step New Player Launch Checklist (Head-to-Head Lobby + Player Dashboard). */
  launchChecklist: LaunchChecklistState;
  profile: UserProfile;
  wallet: WalletState;
  transactions: Transaction[];
  withdrawals: WithdrawalRequest[];
  monetization: MonetizationSettings;
  membership: VipMembership;
  affiliate: AffiliateState;
  /** Content Creator Affiliate Partner Program (independent of standard referrals). */
  creatorProgram: CreatorProgramState;
  rules: MatchRulesSettings;
  strikes: StrikeRecord[];
  playerSanctions: PlayerSanction[];
  challenges: Challenge[];
  matches: UserMatch[];
  /** Pending / decided join requests for approval-required open challenges. */
  joinRequests: JoinRequest[];
  tournaments: Tournament[];
  games: GameConfig[];
  h2hFormats: H2hFormat[];
  /** Win-and-Advance Single-Elimination bracket tournament templates (all games). */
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
  /** Per-state mode permissions (50 states + D.C.) configured by the Owner. */
  stateCompliance: StateComplianceSettings;
  /** Demo geolocation tester result + append-only geolocation audit log. */
  geolocation: GeolocationState;
  /** Owner-only Treasury & CPA Tax records: sweeps, W-9s and tax baselines. */
  treasury: TreasuryState;
  /** Owner-edited Master Default Rulebook Template for games without a custom rulebook. */
  rulebookTemplate: RulebookTemplate;
  /** Owner-published per-game (or per-format) Master Game Rulebooks. */
  gameRulebooks: GameRulebook[];
  /** One-time marker: preloaded sports rulebooks were seeded, so an Owner delete stays deleted. */
  sportsRulebooksSeededAt?: number | null;
  /** Dual-layer chat: public game LFG channels + private match-scoped rooms. */
  chat: ChatState;
  /** 2v2 duo tournament invites: escrow stays held until the partner accepts. */
  duoInvites: DuoInvite[];
  /** In-app notifications and activity feed entries (newest first). */
  notifications: AppNotification[];
}

/* ------------------------------------------------------------------ */
/* Dual-layer chat: public game LFG channels & private match rooms     */
/* ------------------------------------------------------------------ */

export type ChatRoleTag = 'player' | 'opponent' | 'admin' | 'system';

export type LfgKind = 'challenge' | 'squad';

export interface LfgPost {
  id: string;
  kind: LfgKind;
  format: string;
  /** Console / input, e.g. PS5, Xbox, PC - Controller, Cross-Platform. */
  input: string;
  /** Display label, e.g. "$10.00 Entry" or "Free / Tournament Practice". */
  wagerLabel: string;
  entryFee: number;
  status: 'open' | 'filled';
  creatorId: string;
  creatorName: string;
  /** Optional user who was directly challenged from their public profile card. */
  targetName?: string | null;
  filledBy?: string | null;
  filledAt?: number | null;
  matchId?: string | null;
}

export interface PublicChatMessage {
  id: string;
  /** Game id — every active game gets its own channel automatically. */
  channelId: string;
  authorId: string;
  authorName: string;
  authorRole: 'user' | 'admin' | 'system';
  body: string;
  createdAt: number;
  lfg?: LfgPost | null;
}

export interface PrivateChatMessage {
  id: string;
  /** `h2h:<matchId>` or `tournament:<tournamentId>:<bracketMatchId>`. */
  roomKey: string;
  senderId: string;
  senderName: string;
  senderRole: ChatRoleTag;
  body: string;
  kind: 'text' | 'system' | 'proof';
  proofUrl?: string | null;
  proofType?: 'twitch' | 'youtube' | 'image' | null;
  proofImage?: string | null;
  createdAt: number;
}

export interface ChatMute {
  id: string;
  userId: string;
  username: string;
  /** null = all public game chats. */
  channelId: string | null;
  mutedUntil: number;
  mutedBy: string;
  reason: string;
  createdAt: number;
}

export interface ChatBan {
  id: string;
  userId: string;
  username: string;
  bannedBy: string;
  reason: string;
  createdAt: number;
}

export interface ChatReport {
  id: string;
  messageId: string;
  channelId: string;
  reporterId: string;
  reporterName: string;
  reportedUserId: string;
  reportedUsername: string;
  reason: string;
  details: string;
  createdAt: number;
  status: 'open' | 'resolved' | 'dismissed';
  resolvedBy?: string | null;
  resolvedAt?: number | null;
  resolution?: string | null;
  resolutionTag?: SupportResolutionTag | null;
  resolutionNote?: string | null;
  messages?: SupportThreadMessage[];
}

export type StaffDisputeCardSource =
  | 'match_disputed'
  | 'score_conflict'
  | 'duplicate_score'
  | 'call_admin'
  | 'bracket_dispute';

/** Internal staff-only dispute card shown in Private Match Chat + Support & Live Chat. */
export interface StaffDisputeCard {
  id: string;
  caseId: string;
  roomKey: string;
  matchId: string | null;
  source: StaffDisputeCardSource;
  conflictReason: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatAdminFlag {
  id: string;
  roomKey: string;
  requestedBy: string;
  requestedByName: string;
  note: string;
  createdAt: number;
  resolvedAt?: number | null;
  resolvedBy?: string | null;
  resolvedByRole?: StaffRole | null;
  disputeCaseId?: string | null;
  source?: StaffDisputeCardSource;
  resolutionTag?: SupportResolutionTag | null;
  resolutionNote?: string | null;
}

export interface ChatState {
  publicMessages: PublicChatMessage[];
  /** Keyed by roomKey: `h2h:<matchId>` or `tournament:<tournamentId>:<bracketMatchId>`. */
  privateMessages: Record<string, PrivateChatMessage[]>;
  mutes: ChatMute[];
  bans: ChatBan[];
  reports: ChatReport[];
  adminFlags: ChatAdminFlag[];
  /** Base "players online" numbers for each public game channel. */
  onlineBaseByGame: Record<string, number>;
}

/* ------------------------------------------------------------------ */
/* Per-state mode permissions & automatic geolocation / anti-VPN      */
/* ------------------------------------------------------------------ */

export type StateModeKey =
  | 'paidH2H'
  | 'dynamicPaidTournaments'
  | 'guaranteedPaidTournaments'
  | 'freeTournaments';

export interface StateModePermission {
  code: string;
  name: string;
  /** Master site switch: OFF blocks the entire site in this state (all modes locked). */
  siteAccess: boolean;
  /** Paid H2H Matches (Quick Match, open challenges, custom posted matches). */
  paidH2H: boolean;
  /** Dynamic Prize Pool Tournaments (pool = entrants × entry fee × (1 − fee)). */
  dynamicPaidTournaments: boolean;
  /** Guaranteed Fixed-Prize Tournaments (free entry, $X guaranteed regardless of entrants). */
  guaranteedPaidTournaments: boolean;
  /** Free ($0) Tournaments. Default ON for every state. */
  freeTournaments: boolean;
}

export interface StateComplianceSettings {
  states: StateModePermission[];
  updatedAt: number | null;
  updatedBy: string | null;
}

/** Sandbox switches inside the Demo View Switcher. */
export type GeoSimulationMode = 'auto' | 'AL' | 'FL' | 'VPN';

export type GeoActionKind =
  | 'login'
  | 'deposit'
  | 'withdraw'
  | 'withdrawal'
  | 'create_h2h'
  | 'accept_h2h'
  | 'enter_tournament'
  | 'free_tournament'
  | 'demo_simulation'
  | 'gps_verification'
  | 'withdrawal_approval';

/** Result of one server-side IP geolocation + VPN/proxy check. */
export interface GeolocationCheck {
  userId: string;
  /** Two-letter state detected by the check (IP state, else device GPS state). */
  detectedState: string | null;
  stateName: string | null;
  vpnFlag: boolean;
  vpnReason: string | null;
  ipState: string | null;
  gpsState: string | null;
  gpsChecked: boolean;
  simulation: GeoSimulationMode;
  source: 'demo_ip' | 'ip_gps';
  checkedAt: number;
  /** Set by the sandbox low-accuracy Geo & VPN Demo scenario. */
  lowAccuracy?: boolean;
}

/** One row of the append-only geolocation_logs table. */
export interface GeolocationLog {
  id: string;
  userId: string;
  username: string;
  detectedState: string | null;
  vpnFlag: boolean;
  allowed: boolean;
  action: GeoActionKind | string;
  poolMode?: PrizePoolMode | null;
  reason?: string | null;
  timestamp: number;
}

export interface GeolocationState {
  simulation: GeoSimulationMode;
  current: GeolocationCheck | null;
  logs: GeolocationLog[];
}

export interface QuickMatchConfig {
  game: GameId;
  platform: PlatformId;
  format: MatchFormat;
  entryFee: number;
  mode: MatchmakingMode;
  /** Banned teams when Restricted Teams is checked (e.g. NBA 2K Regular teams). */
  restrictedTeams?: string[];
}

export interface CreateMatchInput {
  game: GameId;
  platforms: PlatformId[];
  format: MatchFormat;
  entryFee: number;
  skillRestriction: SkillRestriction;
  /** Challenge tab: when true the creator approves the joining opponent before entry fees lock. */
  approvalRequired?: boolean;
  restrictedTeams?: string[];
}

/** Match Creation Modal payload for a 2v2 team match (Total Prize Pool math). */
export interface CreateTeamMatchInput {
  game: GameId;
  platforms: PlatformId[];
  platform: PlatformId;
  format: MatchFormat;
  /** Selected Match Tier = Total Prize Pool. */
  totalPot: number;
  paymentMode: TeamPaymentMode;
  /** Mode B only: 0–50% of Net Team Prize. Ignored in Split Entry, which always splits 50/50 after the platform fee. */
  teammateSharePct: number;
  teammateId: string;
  teammateUsername: string;
  intent: 'matchmaking' | 'challenge';
  skillRestriction: SkillRestriction;
  approvalRequired?: boolean;
  restrictedTeams?: string[];
}

export interface ToastMessage {
  id: string;
  message: string;
  tone: 'success' | 'info' | 'warn' | 'error';
}

export interface DisputeInput {
  reason: string;
  details: string;
  vodUrl: string;
  vodTimestamp: string;
  evidenceFiles: EvidenceFile[];
}

/* ------------------------------------------------------------------ */
/* Dynamic platform configuration                                      */
/* ------------------------------------------------------------------ */

export interface GameConfig {
  id: string;
  name: string;
  shortName: string;
  slug: string;
  genre: string;
  icon: string;
  accent: string;
  /** Built-in cover asset or admin-supplied banner URL. Empty = generated cover. */
  art: string;
  platforms: PlatformId[];
  gamertagType: AccountKey;
  twitchCategoryId: string;
  status: 'active' | 'maintenance';
  queueBase: number;
  /** Owner-editable banned teams list (shown when Restricted Teams is checked). */
  restrictedTeams: string[];
  /** Whether the optional Restricted Teams checkbox is available for this title. */
  restrictedTeamsEnabled: boolean;
  /** Catalog category (Call of Duty Franchise, Sports & Combat Titles, ...). */
  category?: string;
  /** 1 = Standard-Risk, 2 = Moderate-Risk (Tier 2) with publisher disclaimer. */
  riskTier?: GameRiskTier;
  /** Non-affiliation disclaimer shown on Moderate-Risk (Tier 2) titles. */
  disclaimer?: string;
  createdAt: number;
  updatedAt: number;
}

export type FormatScoreType = 'kill-race' | 'direct';

export interface H2hFormat {
  id: string;
  gameId: string;
  name: string;
  /** Default team size (players per side) for the format card. */
  teamSize: number;
  /** All team sizes the format supports (1–6 players per side); defaults to [teamSize]. */
  teamSizes?: number[];
  scoreType: FormatScoreType;
  description: string;
  /** Short pill badge shown on the format card (e.g. BR, TDM, GUNFIGHT). */
  badge: string;
  /** Rule pills: win condition, mode, quarters/halves/innings, difficulty, defending, Park sizes. */
  rulePills: string[];
  /** Enables the Additional Rules → Restricted Teams checkbox for this format. */
  supportsRestrictedTeams: boolean;
  /** Display order inside the game's format card grid. */
  sortOrder: number;
  entryFeeTiers: number[];
  matchTimerMins: number;
  confirmTimerMins: number;
  disputeWindowMins: number;
  tiebreakers: Tiebreaker[];
  defaultTiebreaker: Tiebreaker;
  partyUpInstructions: string;
  isActive: boolean;
  updatedAt: number;
}

/* ------------------------------------------------------------------ */
/* Master Game Rulebooks (Owner-edited, live in Match Rooms)           */
/* ------------------------------------------------------------------ */

export type RulebookQuickKey = 'how_to_play' | 'tiebreaker' | 'interference' | 'disconnections';

export interface RulebookSection {
  id: string;
  title: string;
  /** Markdown-lite body: paragraphs, "- " bullets, "  - " sub-bullets, **bold**, *italic*. */
  content: string;
  /** Stable quick-pill key that survives Owner section-title edits. */
  key?: RulebookQuickKey;
}

export interface GameRulebook {
  /** Scope key: `${gameId}::all` for the game master rulebook or `${gameId}::${formatName}`. */
  id: string;
  gameId: string;
  /** null = applies to every format for this game; otherwise a format-specific override. */
  formatName: string | null;
  sections: RulebookSection[];
  version: number;
  publishedAt: number | null;
  publishedBy: string | null;
  /** Where the original content came from (preloaded catalog, template or owner edit). */
  source: 'preloaded' | 'template' | 'custom';
}

export interface RulebookTemplate {
  sections: RulebookSection[];
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
}

export type TournamentPrizeStructure = 'dynamic' | 'guaranteed';

/** Win-and-Advance Single-Elimination bracket tournament template (all games). */
export interface BracketTournamentTemplate {
  id: string;
  gameId: string;
  name: string;
  /** 1v1 Solo Bracket or 2v2 Duo Team Bracket (2v2 is for BR kill-race titles only). */
  bracketMode: BracketMode;
  bracketSize: number;
  formatCard: string;
  prizeStructure: TournamentPrizeStructure;
  /** Prize split in percentages for 1–10 paid places (sums to 100). */
  payoutSplit: number[];
  isActive: boolean;
  updatedAt: number;
  updatedBy?: string;
}

/** Owner-only independent emergency circuit breakers (Platform Settings). */
export interface EmergencyControls {
  pauseEntries: boolean;
  pauseDeposits: boolean;
  pauseWithdrawals: boolean;
  /** Custom status message shown on player and staff maintenance notices. */
  message: string;
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface PlatformSettings {
  h2hFeePct: number;
  tournamentFeePct: number;
  achFeePct: number;
  achFeeCap: number;
  minDeposit: number;
  minWithdrawal: number;
  freeMonthlyWithdrawals: number;
  extraWithdrawalFee: number;
  maxDeposit: number;
  highDollarPayoutThreshold: number;
  /** IRS W-9 / 1099 reporting threshold per calendar year (platform_settings.irs_w9_threshold). */
  irsW9Threshold: number;
  /** Owner-controlled Terms of Service / Skill-Gaming Rules versioning. */
  termsVersion: string;
  termsContent: string;
  termsUpdatedAt: number | null;
  /** Owner-only emergency circuit breakers. Independent from the fee controls. */
  emergency: EmergencyControls;
  updatedAt: number | null;
  updatedBy: string | null;
}

/* ------------------------------------------------------------------ */
/* VIP subscription, cashback & affiliate program                      */
/* ------------------------------------------------------------------ */

export interface VipPerk {
  id: string;
  icon: string;
  label: string;
  detail: string;
  enabled: boolean;
}

export interface MonetizationSettings {
  tierName: string;
  priceMonthly: number;
  /** When paused, new subscriptions are blocked; existing VIPs keep their perks. */
  vipActive: boolean;
  cashbackPct: number;
  cashbackBucket: PayoutBucket;
  vipFreeWithdrawalsUnlimited: boolean;
  vipFreeWithdrawals: number;
  vipAffiliateBucket: PayoutBucket;
  standardAffiliateBucket: PayoutBucket;
  affiliateUnlockH2h: number;
  affiliateUnlockTournaments: number;
  affiliateCommissionPct: number;
  perks: VipPerk[];
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface VipMembership {
  active: boolean;
  plan: string;
  priceMonthly: number;
  startedAt: number | null;
  renewsAt: number | null;
  canceledAt: number | null;
  cashbackEarned: number;
}

export interface ReferralFriend {
  id: string;
  username: string;
  joinedAt: number;
  /** Same-IP / duplicate-device signal: commissions for this friend are blocked. */
  ipFlagged: boolean;
  paidH2h: number;
  paidTournaments: number;
  commissionEarned: number;
}

export interface AffiliateCommission {
  id: string;
  friendId: string;
  friendName: string;
  source: 'h2h' | 'tournament';
  reference: string;
  /** Entry fee (tournament) or prize pool (H2H) the 2% is calculated on. */
  base: number;
  amount: number;
  bucket: PayoutBucket;
  status: 'Credited' | 'Blocked';
  reason?: string;
  createdAt: number;
  /** Unique paid-event key so automatic settlement never credits the same event twice. */
  eventKey?: string;
}

export interface AffiliateState {
  referralCode: string;
  friends: ReferralFriend[];
  commissions: AffiliateCommission[];
  totalEarned: number;
}

/* ------------------------------------------------------------------ */
/* Content Creator Affiliate Partner Program (separate from referrals) */
/* ------------------------------------------------------------------ */

export interface CreatorSocialHandles {
  twitch: string;
  youtube: string;
  tiktok: string;
  kick: string;
}

export type CreatorApplicationStatus = 'Pending' | 'Approved' | 'Rejected';

export interface CreatorPartnerApplication {
  id: string;
  applicantUserId: string;
  username: string;
  handles: CreatorSocialHandles;
  primaryLink: string;
  followerCount: number;
  requestedCode: string;
  status: CreatorApplicationStatus;
  submittedAt: number;
  reviewedAt?: number | null;
  reviewedBy?: string | null;
  reviewNote?: string | null;
  assignedCode?: string | null;
}

export interface CreatorCodeHistoryEntry {
  /** The code that was replaced. */
  code: string;
  retiredAt: number;
  changedBy: string;
  reason: string;
  /** When set, old-code signups redirect to the current partner code. Otherwise the old code is released. */
  redirectedTo?: string | null;
}

export type CreatorPartnerStatus = 'active' | 'paused';

export interface CreatorPartner {
  /** Stable underlying identity: referrals stay bound here even after a code change. */
  userId: string;
  username: string;
  code: string;
  status: CreatorPartnerStatus;
  handles: CreatorSocialHandles;
  primaryLink: string;
  followerCount: number;
  approvedAt: number;
  approvedBy: string;
  codeHistory: CreatorCodeHistoryEntry[];
  /** Agreed creator commission rate (0.5–10.0%, step 0.5). Funded out of VANTA's 10% platform fee. Default 2.0%. */
  payoutPct?: number;
  /** Complimentary Creator VIP grant ($0.00 subscription). Revoked when the creator toggle is OFF. */
  complimentaryVip?: boolean;
}

export interface CreatorReferredPlayer {
  id: string;
  /** Permanent attribution key — never the mutable promo code. */
  creatorUserId: string;
  referredUserId: string;
  username: string;
  joinedAt: number;
  codeAtSignup: string;
  signupIp?: string | null;
  deviceFingerprint?: string | null;
  ipFlagged: boolean;
  deviceFlagged: boolean;
  selfReferralFlagged?: boolean;
  paidH2h: number;
  paidTournaments: number;
  commissionEarned: number;
  lastSettledAt?: number | null;
}

export interface CreatorCommission {
  id: string;
  creatorUserId: string;
  creatorCodeAtSettlement: string;
  referredUserId: string;
  referredUsername: string;
  source: 'h2h' | 'tournament';
  game: string;
  matchId: string;
  reference: string;
  /** The referred player's paid entry (the commission base). */
  base: number;
  amount: number;
  /** Exact creator payout rate applied at settlement (0.5–10.0%). */
  commissionPct?: number;
  bucket: 'available_cash';
  playThrough: 0;
  status: 'Credited' | 'Blocked';
  reason?: string;
  label: string;
  createdAt: number;
  eventKey: string;
}

export interface CreatorProgramState {
  partners: CreatorPartner[];
  applications: CreatorPartnerApplication[];
  referrals: CreatorReferredPlayer[];
  commissions: CreatorCommission[];
}

/* ------------------------------------------------------------------ */
/* Match rules, automated timers & financial penalty ladder            */
/* ------------------------------------------------------------------ */

export type PenaltyFineType = 'fixed' | 'percent';
export type StrikeAction = 'warning' | 'suspend_24h' | 'suspend_3d' | 'suspend_7d' | 'ban';

export interface StrikeTier {
  id: string;
  /** Fixed dollar fine or % of the offending player's wallet balance. */
  fineType: PenaltyFineType;
  fineValue: number;
  /** Positive number of Skill Rating points removed (displayed as -25, -50, -100). */
  srDeduction: number;
  action: StrikeAction;
}

export interface MatchRulesSettings {
  /** H2H Match Expiration Timer: 2-hour (120 min) countdown from acceptance. */
  matchExpirationMins: number;
  /** Score Auto-Confirm Fallback Timer: silent-opponent window for H2H and bracket rounds. */
  scoreConfirmMins: number;
  disputeEvidenceMins: number;
  /** Winners advance immediately once both feeder matches finish (no global round stall). */
  asyncBracketAdvancement: boolean;
  strikeTiers: StrikeTier[];
  updatedAt: number | null;
  updatedBy: string | null;
}

export type StrikeKind = 'false_report';

export interface StrikeRecord {
  id: string;
  playerId: string;
  username: string;
  kind: StrikeKind;
  tierIndex: number | null;
  tierLabel: string | null;
  fineType: PenaltyFineType | null;
  fineValue: number | null;
  fineCharged: number;
  forfeited: number;
  srDeduction: number;
  action: StrikeAction;
  suspensionDays: number | null;
  suspendedUntil: number | null;
  banned: boolean;
  blacklist: PlayerBlacklist | null;
  matchId?: string | null;
  disputeId?: string | null;
  tournamentId?: string | null;
  reference?: string | null;
  reason: string;
  issuedBy: string;
  issuedByRole: StaffRole;
  createdAt: number;
}

/** Mutable penalty state for sandbox opponents (the demo user lives on profile). */
export interface PlayerSanction {
  playerId: string;
  username: string;
  srDelta: number;
  state: AccountStatus;
  suspendedUntil: number | null;
  bannedAt: number | null;
  falseReportStrikes: number;
  blacklist: PlayerBlacklist | null;
  /** Sandbox wallet balance tracked for fines and ban forfeitures. */
  walletBalance: number;
  /** Sandbox compliance hold: restricted jurisdiction detected on the player record. */
  geoState?: string | null;
  geoVpnFlag?: boolean;
  geoCheckedAt?: number | null;
  updatedAt: number;
}

/* ------------------------------------------------------------------ */
/* Staff operations                                                    */
/* ------------------------------------------------------------------ */

export type StaffStatus = 'active' | 'invited' | 'suspended';

export interface StaffMember {
  id: string;
  name: string;
  email: string;
  role: Exclude<StaffRole, 'player'>;
  status: StaffStatus;
  shift: string;
  ticketsResolved: number;
  avgResolutionMins: number;
  invitedAt: number;
  lastActiveAt: number;
}

export interface AuditLogEntry {
  id: string;
  actorId: string;
  actorName: string;
  actorRole: StaffRole;
  actionType: string;
  targetTable: string;
  targetId: string;
  summary: string;
  reason: string;
  beforeState: unknown;
  afterState: unknown;
  createdAt: number;
}

export interface DisputeParty {
  id: string;
  username: string;
  sr: number;
  score: number | null;
  vodUrl: string;
  accountAgeDays?: number;
  /** Linked Twitch handle for the "Open Live Stream ↗" button. Falls back to username. */
  twitchHandle?: string | null;
}

export interface DisputeMessage {
  id: string;
  sender: 'player_a' | 'player_b' | 'system' | 'support';
  senderName: string;
  body: string;
  at: number;
}

export type DisputeStatus = 'open' | 'escalated' | 'resolved' | 'voided';
export type DisputeResolution =
  | 'award_a'
  | 'award_b'
  | 'void_refund'
  | 'award_a_penalize_b'
  | 'award_b_penalize_a'
  | 'confirm_cheater';
/** Actions available from the staff Dispute Resolution Drawer. */
export type DisputeDrawerAction = 'award_a_penalize_b' | 'award_b_penalize_a' | 'void_refund';

export interface DisputeCase {
  id: string;
  matchId: string | null;
  game: string;
  format: string;
  entryFee: number;
  pot: number;
  playerA: DisputeParty;
  playerB: DisputeParty;
  reason: string;
  details: string;
  vodUrl: string;
  vodTimestamp: string;
  evidenceFiles: EvidenceFile[];
  status: DisputeStatus;
  flags: string[];
  messages: DisputeMessage[];
  openedAt: number;
  escalatedAt?: number | null;
  escalatedBy?: string | null;
  resolution?: DisputeResolution | null;
  resolutionNote?: string | null;
  resolvedBy?: string | null;
  resolvedByRole?: StaffRole | null;
  resolvedAt?: number | null;
  /** Plain-language ledger adjustment shown in the resolution banner. */
  ledgerSummary?: string | null;
  /** Cheater ban & forfeit resolution details. */
  cheaterId?: string | null;
  cheaterUsername?: string | null;
  forfeitedAmount?: number | null;
  isUserMatch?: boolean;
  /** Set when the dispute is tied to a tournament (bracket score dispute). */
  tournamentId?: string | null;
  bracketMatchId?: string | null;
  /** Internal staff-only dispute card (never exposed to players in the match room). */
  staffCard?: StaffDisputeCard | null;
  /** Sandbox auto-claim lock when staff jump to this case from a staff-only card. */
  claimedBy?: string | null;
  claimedByName?: string | null;
  claimedAt?: number | null;
}

export type AntiCheatFlagType =
  | 'stream_offline'
  | 'deleted_vod'
  | 'new_account'
  | 'clip_created'
  | 'clip_missing'
  | 'duplicate_device';

export interface AntiCheatFlag {
  id: string;
  type: AntiCheatFlagType;
  playerId: string;
  username: string;
  matchId?: string | null;
  disputeId?: string | null;
  detail: string;
  source: 'twitch_eventsub' | 'helix_api' | 'system';
  url?: string | null;
  resolved: boolean;
  createdAt: number;
}

export interface KycRecord {
  id: string;
  playerId?: string | null;
  username: string;
  legalName: string;
  stateCode: string;
  age: number;
  docType: string;
  status: 'pending' | 'approved' | 'rejected';
  submittedAt: number;
  reviewedBy?: string | null;
  reviewedAt?: number | null;
  note?: string | null;
}

export type SupportResolutionTag =
  | 'Deposit / Wallet Resolved'
  | 'Gamertag / Twitch Linked'
  | 'Chat Warning / Mute Issued'
  | 'Escalated to AI Dispute'
  | 'Other';

export type SupportQueueKind = 'live_chat' | 'ticket' | 'match_flag' | 'public_report';

export interface SupportThreadMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderRole: 'player' | 'staff' | 'system';
  body: string;
  createdAt: number;
  /** Internal staff-only note — never sent to the player. */
  internal?: boolean;
}

export interface SupportTicket {
  id: string;
  subject: string;
  player: string;
  channel: 'Live Chat' | 'Email' | 'Discord';
  priority: 'Low' | 'Normal' | 'High';
  status: 'open' | 'resolved';
  openedAt: number;
  resolvedAt?: number | null;
  assigneeId?: string | null;
  assigneeName?: string | null;
  /** Linked player account when known (used for dedupe and two-way threads). */
  playerId?: string | null;
  /** Match-linked tickets are deduplicated into one active case/thread. */
  matchId?: string | null;
  roomKey?: string | null;
  disputeCaseId?: string | null;
  dedupeKey?: string | null;
  resolutionTag?: SupportResolutionTag | null;
  resolutionNote?: string | null;
  resolvedBy?: string | null;
  lastReplyAt?: number | null;
  messages?: SupportThreadMessage[];
}

export interface GeoBlock {
  stateCode: string;
  stateName: string;
  attempts: number;
  lastAt: number;
}

export interface Enforcement {
  id: string;
  playerId: string;
  username: string;
  type: 'ban' | 'suspend' | 'warn';
  reason: string;
  expiresAt: number | null;
  active: boolean;
  issuedBy: string;
  issuedByRole: StaffRole;
  createdAt: number;
}

export type StaffActionResult = { ok: boolean; error?: string; id?: string };

export interface TermsEsignStaffRecord {
  onboarding_completed: boolean;
  accepted_terms_version: string | null;
  accepted_terms_at: string | null;
  terms_esign_signature: string | null;
  terms_esign_ip: string | null;
  signed_legal_name: string | null;
  signature_history: Array<{
    version?: string;
    signature?: string;
    signed_at?: string;
    signedAt?: string;
    ip?: string;
    legal_name?: string;
    legalName?: string;
  }>;
}

/* ------------------------------------------------------------------ */
/* Treasury & CPA Tax (Owner only)                                    */
/* ------------------------------------------------------------------ */

/** One logged Owner sweep from the Player Custody account to the Operating account. */
export interface OwnerTransfer {
  id: string;
  /** Calendar month the profit belongs to, `YYYY-MM`. */
  monthKey: string;
  amount: number;
  transferredAt: number;
  transferredBy: string;
  reference: string;
  note: string;
  /** Optional bank wire / ACH confirmation or trace ID that matches the internal sweep. */
  bankReference?: string;
}

export type W9VerificationStatus = 'verified' | 'pending_tin' | 'b_notice';

/** Digital Form W-9 on file. Only the last 4 digits of the SSN/EIN are stored. */
export interface W9Record {
  id: string;
  userId: string;
  username: string;
  legalName: string;
  address: string;
  tinLast4: string;
  entityType: 'individual' | 'business';
  taxYear: number;
  submittedAt: number;
  submittedBy: string;
  /** E-signature audit proof. */
  signerIp?: string;
  signedAt?: number;
  businessName?: string;
  taxClassification?: string;
  signature?: string;
  esignConsent?: boolean;
  verificationStatus?: W9VerificationStatus;
}

/** Monthly operating expense entry used for the tax-shield deduction view. */
export interface MonthlyOperatingExpense {
  /** Payment processor percent fee applied to completed deposits + VIP billings. */
  processorPct: number;
  /** Payment processor flat fee per deposit / VIP billing. */
  processorFlatFee: number;
  /** Actual pass-through processor fees logged separately from wallet credits. */
  processorFeeDeductions?: number;
  runpodGpu: number;
  cloudHosting: number;
  note?: string;
  updatedAt?: number;
  updatedBy?: string;
}

/** Owner-logged month-to-date chargebacks and deposit reversals (informational). */
export interface TreasuryChargebackEntry {
  amount: number;
  count: number;
  note?: string;
  updatedAt?: number;
  updatedBy?: string;
}

/** Itemised platform statement for a completed month (sandbox history baseline). */
export interface TreasuryMonthHistory {
  h2hFees: number;
  tournamentFees: number;
  vipSubscriptions: number;
  penaltiesAndFees: number;
  affiliateCommissions: number;
  cashbackRedeemed: number;
  payoutApiFees: number;
  custodyReserve: number;
}

/** Current-year baseline 1099 figures for sandbox players (the demo player is live). */
export interface TaxProfileBaseline {
  userId: string;
  username: string;
  cashPayouts: number;
  cashEntryFees: number;
  affiliateCommissions: number;
}

export interface TreasuryState {
  /** Calendar-year reportable threshold that triggers W-9 Required (default $2,000.00). */
  w9Threshold: number;
  /** Withdrawal API fee charged per withdrawal (default $0.25). */
  payoutApiFee: number;
  /** Aggregate sandbox count of paying VIP subscribers. */
  vipSubscribers: number;
  /** Recorded platform statements for completed months, keyed `YYYY-MM`. */
  monthlyHistory: Record<string, TreasuryMonthHistory>;
  transfers: OwnerTransfer[];
  w9Records: W9Record[];
  taxProfiles: TaxProfileBaseline[];
  /** Owner-logged operating expenses by month (`YYYY-MM`). */
  operatingExpenses: Record<string, MonthlyOperatingExpense>;
  /** Owner-logged chargebacks / deposit reversals by month (`YYYY-MM`). */
  chargebacksByMonth: Record<string, TreasuryChargebackEntry>;
  /** Last verified custody bank statement balance (locked read-only), or null when not verified yet. */
  custodyBankBalance: number | null;
  custodyBankCheckedAt: number | null;
  custodyBankCheckedBy: string | null;
  /** Bank statement date (`YYYY-MM-DD`) supplied by the Owner for the verified balance. */
  custodyBankStatementDate: string | null;
  /** Optional statement / account reference note supplied by the Owner. */
  custodyBankNote: string | null;
  updatedAt: number | null;
  updatedBy: string | null;
}
