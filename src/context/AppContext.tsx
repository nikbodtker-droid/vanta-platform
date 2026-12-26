import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AccountKey,
  AppDatabase,
  AuditLogEntry,
  BracketMatch,
  BracketTournamentTemplate,
  Challenge,
  ChatAdminFlag,
  CreateMatchInput,
  CreateTeamMatchInput,
  CreatorPartnerStatus,
  CreatorSocialHandles,
  DepositMethod,
  DuoInvite,
  DuoPaymentMode,
  DisputeCase,
  DisputeInput,
  DisputeResolution,
  Enforcement,
  FormResult,
  GameConfig,
  GameId,
  GeoActionKind,
  GeoSimulationMode,
  H2hFormat,
  JoinRequest,
  KycRecord,
  LfgKind,
  LfgPost,
  MatchFormat,
  MatchRulesSettings,
  MonetizationSettings,
  PlatformId,
  PlatformSettings,
  Player,
  PrivateChatMessage,
  PrizePoolMode,
  PublicChatMessage,
  QuickMatchConfig,
  RulebookSection,
  SkillRestriction,
  SpendSplit,
  StaffActionResult,
  StateComplianceSettings,
  SupportQueueKind,
  SupportResolutionTag,
  StaffMember,
  StaffRole,
  StaffStatus,
  TeamMatchDetails,
  ToastMessage,
  Tournament,
  Transaction,
  TournamentDivision,
  UserMatch,
  W9VerificationStatus,
} from '../types';
import {
  ACCOUNT_META,
  SIMILAR_SKILL_RANGE,
  isEligibleForDivision,
  platformsCompatible,
} from '../data/games';
import {
  MOCK_PLAYERS,
  SEED_VERSION,
  USER_ID,
  createSeedDatabase,
  findPlayer,
  getPrizeBreakdown,
} from '../data/seed';
import { h2hFeeAmount, h2hNetPayout, h2hPot, pctLabel } from '../lib/fees';
import {
  applySpend,
  bucketLabel,
  creditBucket,
  effectiveWithdrawalFee,
  h2hVipCashback,
  refundSplit,
  spendPreview,
  splitSentence,
} from '../lib/monetization';
import type { AffiliateCreditNotice } from '../lib/affiliate';
import {
  applyTestLoginPersona,
  emptyCreatorProgram,
  normalizeCreatorProgram,
  opApplyCreatorPartner,
  opReviewCreatorApplication,
  opSaveCreatorPartnerTerms,
  opSetCreatorPartnerStatus,
  opUpdateMyCreatorCode,
  opUpsertCreatorPartner,
  type CreatorApplicationInput,
  type CreatorCreditNotice,
  type CreatorPartnerTermsInput,
  type TestLoginPersona,
} from '../lib/creatorProgram';
import { isTiebreakPending, settleH2hMatch, tournamentEntryCashback, type H2hSettlementMethod } from '../lib/settlement';
import { isSportsGame, refreshLegacyDefaultRulebookTemplate, seedMasterRulebooks } from '../lib/rulebooks';
import {
  DEFAULT_MATCH_RULES,
  accountBlockReason,
  expireUnplayedMatch,
} from '../lib/penalties';
import {
  confirmBracketScore as confirmBracketScoreOp,
  createBracket,
  disputeBracketScore as disputeBracketScoreOp,
  reportBracketScore as reportBracketScoreOp,
  simulateOpponentBracketConfirm as simulateOpponentBracketConfirmOp,
  simulateOpponentBracketReport as simulateOpponentBracketReportOp,
  tickTournaments,
  isUserBracketMatch,
  type BracketActionResult,
  type TournamentEvent,
} from '../lib/tournamentEngine';
import {
  LFG_INPUT_OPTIONS,
  LFG_WAGER_OPTIONS,
  MAX_PRIVATE_CHAT_LENGTH,
  activeAdminFlagFor,
  channelLabel,
  extractProofLink,
  h2hRoomKey,
  isChatLocked,
  platformForLfgInput,
  publicChatRestriction,
  publicSlowModeLeft,
  resolveLfgFormat,
  tournamentRoomKey,
  validateProofLink,
  validatePublicChatText,
  withPrivateSystemMessage,
  type ChatActionResult,
  type MatchChatStatus,
} from '../lib/chat';
import {
  formatBadge,
  formatByName,
  formatRulePills,
  formatsForGame,
  gameById,
  officialTiebreaker,
  slugify,
} from '../lib/platform';
import {
  MAX_GEOLOCATION_LOGS,
  buildGeolocationCheck,
  buildGeolocationLog,
  buildPaidActionCheck,
  evaluateGeoAccess,
  requestDeviceGps,
  stateFromCoordinates,
  type GeoAccessResult,
  type GeoBlockReason,
  type PaidAccessKind,
} from '../lib/geolocation';
import { appendGeoAttempt, GEO_HOLD_LABEL } from '../lib/geoCompliance';
import { getGeoDemoConfig } from '../lib/geoDemo';
import {
  completeProfileOnboarding as completeProfileOnboardingLive,
  requestDeposit as requestDepositRpc,
  requestWithdrawal as requestWithdrawalRpc,
  savePlatformTerms as savePlatformTermsLive,
  syncTournamentWakeSchedule,
} from '../lib/backend';
import {
  activeTermsVersion,
  demoEsignIp,
  fullLegalName,
  getLivePrePlayProfile,
  getLiveTerms,
  needsPrePlayOnboarding,
  publishLivePrePlayProfile,
  publishLiveTerms,
  validatePrePlayOnboarding,
  type PrePlayOnboardingInput,
  type PrePlayOnboardingMode,
} from '../lib/prePlayOnboarding';
import { createTournamentScheduleMirror, type TournamentScheduleSource } from '../lib/tournamentScheduleMirror';
import {
  isLiveGeoActive,
  liveAccessFor,
  requestGeoVerification,
  subscribeLiveGeo,
} from '../lib/liveGeo';
import {
  STATE_RESTRICTED_BADGE,
  VPN_BLOCK_MESSAGE,
  defaultStateCompliance,
  normalizeStateCompliance,
  paidModesFor,
  prizePoolModeOf,
  stateAllowsPaidPlay,
  stateBlockedMessage,
  stateNameFor,
  statePermissionFor,
  stateSiteBlocked,
} from '../lib/stateCompliance';
import { notifyAiWorkerAwake } from '../lib/aiWorker';
import { depositPausedNotice, emergencyControlsOf, entryPausedNotice } from '../lib/emergency';
import { normalizeLaunchChecklist } from '../lib/launchChecklist';
import { normalizeOperatingExpenseEntry, normalizeTreasury, w9PayoutBlockReason } from '../lib/treasury';
import { addDepositTotals, syncWalletLedger } from '../lib/walletLedger';
import { can, roleLabel, type Permission } from '../lib/rbac';
import {
  addBusinessDays,
  formatDate,
  makeRoomCode,
  money,
  monthKey,
  round2,
  uid,
} from '../lib/format';
import { normalizeLegacyDatabaseCopy } from '../lib/terminology';
import { PENDING_METHOD, pendingKindOf, pendingTxDetails } from '../lib/walletPending';
import { gamertagBlockReason, gamertagRequirement } from '../lib/gamertags';
import {
  TEAM_INVITE_MINS,
  TEAM_INVITE_MS,
  applyTeammateWalletDelta,
  cancelPendingTeamInvite,
  captainEscrowAmount,
  captainSpendOf,
  clampTeammateSharePct,
  h2hFeeTiers,
  isTeamFormat,
  lockedTeammateSharePct,
  normalizeTeamMatchSplit,
  pickOpponentDuo,
  restoreTeammateEntry,
  teamEntryDue,
  teamPotMath,
  teamSplitForTeam,
  teammateWalletInfo,
  validateTeammate,
} from '../lib/teamMatch';
import { bracketMatchLabel, bracketModeForGame } from '../lib/tournamentRules';
import {
  buildLockedDuoRow,
  duoCaptainDue,
  duoCaptainEligibility,
  duoInviteExpiry,
  duoLockedMessage,
  duoPartnerDue,
  duoPartnerEligibility,
  duoPartnerShareStatus,
  pushDuoNotification,
  reconcileDuoInvites,
  releasePendingDuoInvite,
  twitchVerifiedFor,
  validateDuoPartner,
  type DuoInviteCloseStatus,
} from '../lib/tournamentDuo';

const STORAGE_KEY = 'vanta-arena-db-v1';

import {
  ensureStaffDisputeCaseForRoom,
  findDisputeForRoom,
  isActiveDispute,
  staffCardsForRoom,
} from '../lib/supportHub';
import {
  opClaimLocalDispute,
  opResolveSupportItem,
  opSendSupportReply,
  opSubmitSupportTicket,
  type SubmitSupportTicketInput,
} from '../lib/supportOps';
import {
  staffActor,
  opCreateTournament,
  opDeleteFormat,
  opDeleteGameRulebook,
  opConfirmCheater,
  opInviteStaff,
  opIssueEnforcement,
  opLogWithdrawalGeoHold,
  opResolveDispute,
  opPublishGameRulebook,
  opResolveTicket,
  opReviewFlag,
  opLogChargebackMtd,
  opLogCustodyBankBalance,
  opRecordOwnerTransfer,
  opReviewKyc,
  opReviewWithdrawal,
  opSaveMatchRules,
  opSaveMonetization,
  opSaveOperatingExpense,
  opPublishPlatformTerms,
  opSaveRulebookTemplate,
  opSaveSettings,
  opSaveStateCompliance,
  opSaveTreasurySettings,
  opSetCircuitBreaker,
  opSetStaffStatus,
  opSetTournamentStatus,
  opSetW9VerificationStatus,
  opSubmitW9,
  opUpdateEmergencyMessage,
  opUpdateStaffRole,
  opUpsertFormat,
  opUpsertGame,
  opUpsertTournamentTemplate,
  type ChargebackMtdInput,
  type CustodyBankReconciliationInput,
  type CreateTournamentInput,
  type OperatingExpenseInput,
  type OpResult,
  type OwnerTransferInput,
  type PublishPlatformTermsInput,
  type PublishRulebookInput,
  type TreasurySettingsInput,
  type W9SubmitInput,
  type WithdrawalReleaseInput,
} from '../lib/staffOps';

export type { CreateTournamentInput } from '../lib/staffOps';
export type { SubmitSupportTicketInput } from '../lib/supportOps';

export interface EntryResult {
  ok: boolean;
  reason?:
    | 'insufficient'
    | 'skill'
    | 'unavailable'
    | 'own'
    | 'registered'
    | 'division'
    | 'started'
    | 'invalid'
    | 'blocked'
    | 'geo'
    | 'gamertag'
    | 'conflict'
    | 'teammate'
    | 'terms'
    | 'onboarding'
    | 'maintenance';
  /** Player-facing explanation when the account is suspended, banned, on cooldown or geo-blocked. */
  blocked?: string;
  /** Validation message for 2v2 teammate invite errors. */
  message?: string;
  matchId?: string;
  /** H2H: the submitted score matched the opponent's report and settled immediately. */
  instant?: boolean;
  result?: 'win' | 'loss';
  spot?: number;
  /** Exact wallet split used for the entry (Play Credits first, then Available Cash). */
  split?: SpendSplit;
  /** VIP cashback credited by this entry (tournament entries), if any. */
  cashback?: number;
  /** Approval-required open challenge: join request id; entry fee is not locked yet. */
  requestId?: string;
  /** 2v2 duo tournament invite id (pending hold or locked team). */
  inviteId?: string;
  pending?: boolean;
  /** Sports game: the tied score was recorded. The match stays open for the redo; no winner yet. */
  tie?: boolean;
  /** Highest Damage tie: the tied score is accepted and the damage prompt is active. */
  tiebreak?: boolean;
}


interface GeoNoticeState {
  reason: GeoBlockReason;
  title: string;
  message: string;
  stateCode?: string | null;
}

interface UiState {
  depositOpen: boolean;
  depositNote: string | null;
  depositPreset: number | null;
  withdrawOpen: boolean;
  profileOpen: boolean;
  vipOpen: boolean;
  /** VPN / state / verification modal shown when a paid action is blocked. */
  geoNotice: GeoNoticeState | null;
  /** Mandatory 2-Step Pre-Play Onboarding Gate / returning-player Terms re-sign modal. */
  prePlayOpen: boolean;
  prePlayMode: PrePlayOnboardingMode | null;
}

export interface DepositResult {
  ok: boolean;
  ledgerId?: string;
  reference?: string;
  fee?: number;
  total?: number;
  createdAt?: number;
  clearsAt?: number;
  message?: string;
}

export interface WithdrawalResult {
  ok: boolean;
  id?: string;
  fee?: number;
  net?: number;
  amount?: number;
  createdAt?: number;
  reason?: string;
}

interface AppContextValue {
  db: AppDatabase;
  profile: AppDatabase['profile'];
  toasts: ToastMessage[];
  ui: UiState;
  actionCount: number;
  viewRole: StaffRole;
  setViewRole: (role: StaffRole) => void;
  /** RBAC check for the active demo view role. */
  allowed: (permission: Permission) => boolean;
  gameOf: (id: string) => GameConfig;
  formatsOf: (gameId: string, includeInactive?: boolean) => H2hFormat[];
  formatOf: (gameId: string, name: string) => H2hFormat;
  savePlatformSettings: (next: PlatformSettings, reason: string) => StaffActionResult;
  /** Owner-only: toggle one emergency circuit breaker (ON/OFF audit logged). */
  setCircuitBreaker: (key: import('../lib/emergency').CircuitBreakerKey, on: boolean, message: string, reason: string) => StaffActionResult;
  /** Owner-only: save the custom emergency status message (audit logged). */
  updateEmergencyMessage: (message: string, reason: string) => StaffActionResult;
  upsertGame: (game: GameConfig, reason: string) => StaffActionResult;
  upsertFormat: (format: H2hFormat, reason: string) => StaffActionResult;
  deleteFormat: (id: string, reason: string) => StaffActionResult;
  upsertTournamentTemplate: (template: BracketTournamentTemplate, reason: string) => StaffActionResult;
  createTournament: (input: CreateTournamentInput, reason: string) => StaffActionResult;
  setTournamentStatus: (id: string, action: 'launch' | 'cancel', reason: string) => StaffActionResult;
  reviewWithdrawal: (
    id: string,
    action: 'approve' | 'send_to_owner' | 'reject' | 'mark_paid',
    reason: string,
    payout?: WithdrawalReleaseInput,
  ) => StaffActionResult;
  resolveDispute: (
    id: string,
    action: DisputeResolution | 'escalate',
    reason: string,
  ) => StaffActionResult;
  confirmCheater: (disputeId: string, side: 'A' | 'B', reason: string) => StaffActionResult;
  logWithdrawalGeoHold: (withdrawalId: string) => StaffActionResult;
  issueEnforcement: (
    input: { playerId?: string; username: string; type: Enforcement['type']; reason: string; days?: number },
    note: string,
  ) => StaffActionResult;
  reviewFlag: (flagId: string, resolved: boolean) => void;
  inviteStaff: (input: { name: string; email: string; role: StaffMember['role'] }, reason: string) => StaffActionResult;
  updateStaffRole: (id: string, role: StaffMember['role'], reason: string) => StaffActionResult;
  setStaffStatus: (id: string, status: StaffStatus, reason: string) => StaffActionResult;
  reviewKyc: (id: string, decision: 'approved' | 'rejected', note: string) => StaffActionResult;
  resolveTicket: (id: string, reason: string) => StaffActionResult;
  /** Unified Support & Live Chat: send a two-way reply (ticket, [ADMIN] match chat, public report thread). */
  sendSupportReply: (kind: SupportQueueKind, id: string, body: string) => StaffActionResult;
  /** Unified support queue: resolve with a structured resolution tag + optional internal note. */
  resolveSupportItem: (
    kind: SupportQueueKind,
    id: string,
    tag: SupportResolutionTag,
    note?: string,
  ) => StaffActionResult;
  /** Create a support ticket, deduping repeated match_id / room submissions into one open thread. */
  submitSupportTicket: (input: SubmitSupportTicketInput) => StaffActionResult;
  /** Sandbox: auto-claim/lock a dispute case when staff jump to it from a staff-only card. */
  claimLocalDispute: (id: string) => StaffActionResult;
  toast: (message: string, tone?: ToastMessage['tone']) => void;
  dismissToast: (id: string) => void;
  completeOnboarding: (stateCode: string) => void;
  /** Demo/sandbox: mark Step 3 of the Launch Checklist as passed after a verified stream self-test. */
  completeStreamCheck: (label: string) => void;
  /** Demo/sandbox: dismiss the 4-Step Launch Checklist. */
  dismissLaunchChecklist: () => void;
  resetDemo: () => void;
  setLinkedAccount: (key: AccountKey, value: string | null) => void;
  openDeposit: (note?: string | null, preset?: number | null) => void;
  closeDeposit: () => void;
  /** Intercept deposit / H2H creation / acceptance / tournament entry until onboarded on active Terms. */
  ensurePrePlayOnboarding: () => boolean;
  closePrePlayOnboarding: () => void;
  completePrePlayOnboarding: (
    input: PrePlayOnboardingInput,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Owner-only: publish Terms & Skill-Gaming Rules version/content with immutable audit log entry. */
  publishPlatformTerms: (
    input: PublishPlatformTermsInput,
    reason: string,
  ) => Promise<StaffActionResult>;
  openWithdraw: () => void;
  closeWithdraw: () => void;
  openProfile: () => void;
  closeProfile: () => void;
  openVip: () => void;
  closeVip: () => void;
  saveMonetizationSettings: (next: MonetizationSettings, reason: string) => StaffActionResult;
  saveMatchRules: (next: MatchRulesSettings, reason: string) => StaffActionResult;
  saveStateCompliance: (next: StateComplianceSettings, reason: string) => StaffActionResult;
  /** Owner-only: log a transfer from the Player Custody account to the Operating account. */
  recordOwnerTransfer: (input: OwnerTransferInput, reason: string) => StaffActionResult;
  /** Owner-only: edit the W-9 reporting threshold and withdrawal API fee. */
  saveTreasurySettings: (input: TreasurySettingsInput, reason: string) => StaffActionResult;
  /** Owner-only: add/edit monthly operating expenses (tax-shield view). */
  saveOperatingExpense: (input: OperatingExpenseInput, reason?: string) => StaffActionResult;
  /** Owner-only: verify and lock the custody bank statement balance, date and reference note. */
  logCustodyBankBalance: (input: CustodyBankReconciliationInput, reason?: string) => StaffActionResult;
  /** Owner-only: log month-to-date chargebacks and deposit reversals. */
  logChargebackMtd: (input: ChargebackMtdInput, reason?: string) => StaffActionResult;
  /** Owner-only: toggle a W-9 verification status badge. */
  setW9VerificationStatus: (userId: string, status: W9VerificationStatus, reason?: string) => StaffActionResult;
  /** Submit a digital Form W-9 (own account) or record one for a player (Owner only). */
  submitW9: (input: W9SubmitInput) => StaffActionResult;
  /** Owner-only: publish a Master Game Rulebook for a game or a single format. */
  publishGameRulebook: (input: PublishRulebookInput, reason: string) => StaffActionResult;
  /** Owner-only: delete a published rulebook scope (falls back to game master / template). */
  deleteGameRulebook: (gameId: string, formatName: string | null, reason: string) => StaffActionResult;
  /** Owner-only: publish the Master Default Rulebook Template live. */
  saveRulebookTemplate: (sections: RulebookSection[], reason: string) => StaffActionResult;
  /** Pure evaluation of the current geolocation + state permissions (no logging). */
  geoAccess: (kind: PaidAccessKind, opts?: { poolMode?: PrizePoolMode | null }) => GeoAccessResult;
  /**
   * Fresh server-side IP geolocation + VPN check (logged to geolocation_logs).
   * Returns the access result; blocked actions also open the geo notice modal.
   */
  checkPaidAccess: (
    kind: PaidAccessKind,
    opts?: { poolMode?: PrizePoolMode | null; action?: GeoActionKind },
  ) => GeoAccessResult;
  closeGeoNotice: () => void;
  showGeoNotice: (notice: GeoNoticeState) => void;
  /** Demo View Switcher — simulate a state / VPN result and log the check. */
  setGeoSimulation: (mode: GeoSimulationMode) => void;
  /** HTML5 device GPS cross-check used when the IP lookup cannot resolve a state. */
  verifyWithDeviceGps: () => Promise<void>;
  subscribeVip: () => StaffActionResult;
  cancelVip: () => StaffActionResult;
  /** Content Creator Partner Program: player application + self-service code update. */
  applyCreatorPartner: (input: CreatorApplicationInput) => StaffActionResult;
  updateCreatorCode: (newCode: string, opts?: { redirectOldCode?: boolean }) => StaffActionResult;
  /** Player Inspector: Owner/Manager save Creator Partner toggle + agreed payout rate (audit logged). */
  saveCreatorPartnerTerms: (input: CreatorPartnerTermsInput) => StaffActionResult;
  /** Sandbox 1-Click Test Login Selector: switch the demo account between Owner, Creator, VIP and Free tiers. */
  setTestLoginPersona: (persona: TestLoginPersona) => void;
  /** Staff Console → Creator Affiliates (Owner/Manager via payouts.review). */
  reviewCreatorApplication: (
    applicationId: string,
    decision: 'Approved' | 'Rejected',
    opts: { code?: string; reason: string },
  ) => StaffActionResult;
  upsertCreatorPartner: (
    input: {
      userId: string;
      username?: string;
      code: string;
      redirectOldCode?: boolean;
      handles?: CreatorSocialHandles;
      primaryLink?: string;
      followerCount?: number;
    },
    reason: string,
  ) => StaffActionResult;
  setCreatorPartnerStatus: (userId: string, status: CreatorPartnerStatus, reason: string) => StaffActionResult;
  acceptQuickMatch: (config: QuickMatchConfig, opponent: Player) => EntryResult;
  acceptChallenge: (challengeId: string) => EntryResult;
  /** Open challenge with creator approval: request to join without locking the entry fee. */
  requestChallengeJoin: (challengeId: string) => EntryResult;
  createCustomMatch: (input: CreateMatchInput) => EntryResult;
  /** 2v2 Match Creation Modal: Total Prize Pool escrow + teammate invite in PENDING_TEAMMATE. */
  createTeamMatch: (input: CreateTeamMatchInput) => EntryResult;
  /**
   * Teammate invite card: accept, deduct Split Entry share (if any), lock split and open/activate match.
   * Single Payer (captain covers) requires the teammate to accept the prize split terms first.
   */
  acceptTeammateInvite: (matchId: string, options?: { acceptPayoutTerms?: boolean }) => EntryResult;
  /** Teammate invite card: decline, cancel match and refund the Captain 100% instantly. */
  declineTeammateInvite: (matchId: string) => EntryResult;
  /** Captain cancels a pending invite and gets a 100% instant refund. */
  cancelTeamInvite: (matchId: string) => EntryResult;
  /** Sandbox tool: jump the 15-minute teammate invite timer to 00:00 (expires + 100% refund). */
  expireTeammateInviteNow: (matchId: string) => EntryResult;
  cancelOpenMatch: (matchId: string) => void;
  simulateOpponentAccept: (matchId: string) => void;
  /** Approval-required open challenge (creator side): sandbox opponent sends a join request. */
  simulateOpponentJoinRequest: (matchId: string) => void;
  approveJoinRequest: (requestId: string) => void;
  declineJoinRequest: (requestId: string) => void;
  submitScore: (matchId: string, myScore: number, oppScore: number) => EntryResult;
  submitTiebreakDamage: (matchId: string, myDamage: number, oppDamage: number) => EntryResult;
  confirmScore: (matchId: string) => { ok: boolean; result?: 'win' | 'loss' };
  simulateOpponentConfirm: (matchId: string) => { ok: boolean; result?: 'win' | 'loss' };
  /** Sandbox simulator: jump the 2-hour H2H countdown to 00:00 and expire an unplayed match (100% refund). */
  fastForwardMatchTimer: (matchId: string) => { ok: boolean; refund?: number; reason?: string };
  requestMutualCancel: (matchId: string) => { ok: boolean; reason?: string };
  withdrawMutualCancel: (matchId: string) => void;
  simulateOpponentMutualCancel: (matchId: string) => { ok: boolean; cancelled?: boolean; reason?: string };
  approveMutualCancel: (matchId: string) => { ok: boolean; cancelled?: boolean; reason?: string };
  declineMutualCancel: (matchId: string) => void;
  submitDispute: (matchId: string, input: DisputeInput) => void;
  toggleStreamReady: (matchId: string) => void;
  enterTournament: (tournamentId: string) => EntryResult;
  /** 2v2 Duo Team Bracket: send a duo partner invite and hold the captain's share in pending escrow. */
  sendDuoTournamentInvite: (
    tournamentId: string,
    input: { teammateUsername: string; paymentMode: DuoPaymentMode; teammateSharePct?: number },
  ) => EntryResult;
  /**
   * Invited partner accepts: race-check the slot, collect any split share, then lock the bracket spot.
   * Single Payer (captain covers) requires the partner to accept the prize split terms first.
   */
  acceptDuoTournamentInvite: (
    inviteId: string,
    options?: { acceptPayoutTerms?: boolean },
  ) => EntryResult;
  declineDuoTournamentInvite: (inviteId: string) => EntryResult;
  cancelDuoTournamentInvite: (inviteId: string) => EntryResult;
  /** Sandbox helper: top up an invited partner's wallet so a split-entry invite can be accepted. */
  fundDuoPartnerWallet: (inviteId: string) => EntryResult;
  /** Demo partner view: render the dashboard, tournament page and HUD as the invited teammate. */
  viewingAsPartnerId: string | null;
  setViewingAsPartnerId: (playerId: string | null) => void;
  /** Mark every unread in-app notification for a recipient as read. */
  markNotificationsRead: (recipientId: string) => void;
  reportBracketScore: (tournamentId: string, matchId: string, myScore: number, oppScore: number) => BracketActionResult;
  simulateOpponentBracketReport: (tournamentId: string, matchId: string) => BracketActionResult;
  confirmBracketScore: (tournamentId: string, matchId: string) => BracketActionResult;
  simulateOpponentBracketConfirm: (tournamentId: string, matchId: string) => BracketActionResult;
  /** Submit a bracket score dispute with full evidence from the Dispute Evidence Modal. */
  submitBracketDispute: (tournamentId: string, matchId: string, input: DisputeInput) => BracketActionResult;
  /** Sandbox helper: clear one pending deposit (ACH or card hold) into Available Cash. */
  clearPendingTransaction: (txId: string) => { ok: boolean; reason?: string };
  recordDeposit: (amount: number, fee: number, reference: string, method?: DepositMethod) => Promise<DepositResult>;
  submitWithdrawal: (input: {
    method: 'paypal' | 'venmo';
    destination: string;
    amount: number;
  }) => Promise<WithdrawalResult>;
  /* Dual-layer chat */
  sendPublicChatMessage: (channelId: string, body: string) => ChatActionResult;
  postLfgCard: (
    channelId: string,
    input: { kind: LfgKind; format: string; input: string; wagerLabel: string; entryFee: number; targetName?: string | null },
  ) => ChatActionResult;
  acceptLfgChallenge: (messageId: string) => ChatActionResult;
  joinLfgSquad: (messageId: string) => ChatActionResult;
  reportChatMessage: (input: { messageId: string; reason: string; details: string }) => ChatActionResult;
  moderateChatUser: (input: {
    userId: string;
    username: string;
    action: 'mute' | 'ban' | 'unmute' | 'unban' | 'resolve_report' | 'dismiss_report';
    durationMins?: number;
    reason?: string;
    reportId?: string;
  }) => StaffActionResult;
  sendPrivateChatMessage: (
    roomKey: string,
    input: {
      body: string;
      proofUrl?: string | null;
      proofType?: 'twitch' | 'youtube' | 'image' | null;
      proofImage?: string | null;
    },
  ) => ChatActionResult;
  flagPrivateChatForAdmin: (roomKey: string, note?: string) => ChatActionResult;
  resolvePrivateChatFlag: (flagId: string) => StaffActionResult;
  ensurePrivateChatIntro: (roomKey: string, body: string) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

/** Turn tournament engine events into player-facing toasts (merged to avoid duplicates). */
function notifyTournamentEvents(
  events: TournamentEvent[],
  toast: (message: string, tone?: ToastMessage['tone']) => void,
  seenAutoStarted?: Set<string>,
) {
  if (events.length === 0) return;
  const ready = new Map<string, Extract<TournamentEvent, { type: 'user_match_ready' }>>();
  const advanced = new Map<string, Extract<TournamentEvent, { type: 'user_advanced' }>>();
  const autoUser = new Set<string>();
  const released = new Set<string>();
  const autoStarted = new Set<string>();
  for (const ev of events) {
    if (ev.type === 'user_match_ready') ready.set(ev.tournamentId, ev);
    if (ev.type === 'user_advanced') advanced.set(ev.tournamentId, ev);
    if (ev.type === 'bracket_auto_confirmed' && ev.winnerIsUser) autoUser.add(ev.tournamentId);
    if (ev.type === 'rewards_released') released.add(ev.tournamentId);
    if (ev.type === 'tournament_auto_started') autoStarted.add(ev.tournamentId);
  }
  for (const ev of events) {
    switch (ev.type) {
      case 'tournament_auto_started': {
        const key = `${ev.tournamentId}:${ev.title}:${ev.entrants}`;
        if (seenAutoStarted?.has(key)) break;
        seenAutoStarted?.add(key);
        toast(
          `"${ev.title}" started automatically at its scheduled date and time with ${ev.entrants} registered ${ev.entrants === 1 ? 'entrant' : 'entrants'}. The bracket is live now.`,
          'info',
        );
        break;
      }
      case 'tournament_auto_cancelled': {
        const key = `cancel:${ev.tournamentId}:${ev.entrants}:${ev.refund}`;
        if (seenAutoStarted?.has(key)) break;
        seenAutoStarted?.add(key);
        toast(
          ev.entrants === 0
            ? `"${ev.title}" did not start — no teams registered by the scheduled start time. The event was cancelled automatically.`
            : `"${ev.title}" did not start — only ${ev.entrants} team registered by the scheduled start time (minimum 2). The event was cancelled automatically${ev.refund > 0 ? ` and ${money(ev.refund)} was refunded` : ''}.`,
          'warn',
        );
        break;
      }
      case 'affiliate_credit': {
        const key = `credit:${ev.eventKey}`;
        if (seenAutoStarted?.has(key)) break;
        seenAutoStarted?.add(key);
        toast(
          `Automatic affiliate commission: ${money(ev.amount)} from ${ev.friendName}'s paid tournament finish credited to ${bucketLabel(ev.bucket)}.`,
          'success',
        );
        break;
      }
      case 'creator_credit': {
        if (!ev.isOwnCreator) break;
        const key = `creator-credit:${ev.eventKey}`;
        if (seenAutoStarted?.has(key)) break;
        seenAutoStarted?.add(key);
        toast(
          `Creator 2% Match Commission • 0x Play-Through: +${money(ev.amount)} from ${ev.referredUsername}'s ${money(ev.base)} tournament entry in "${ev.title}" credited to Available Cash.`,
          'success',
        );
        break;
      }
      case 'bracket_auto_confirmed':
        if (ev.winnerIsUser) break; // merged into the advancement / rewards toast
        toast(
          `Confirmation timer hit 00:00 with no response. Score auto-confirmed: ${ev.winner} wins ${ev.label} (${ev.round}).`,
          'info',
        );
        break;
      case 'user_advanced': {
        if (ready.has(ev.tournamentId) || released.has(ev.tournamentId)) break; // merged
        const prefix = autoUser.has(ev.tournamentId) ? 'Score auto-confirmed at 00:00 — you win! ' : 'You win! ';
        toast(
          `${prefix}You advanced to the ${ev.nextRound} (${ev.nextLabel}). Waiting on the other feeder match to lock in your next opponent.`,
          'success',
        );
        break;
      }
      case 'user_match_ready': {
        const prefix = autoUser.has(ev.tournamentId)
          ? 'Score auto-confirmed at 00:00 — you advance! '
          : advanced.has(ev.tournamentId)
            ? 'You advance! '
            : 'Next opponent locked in! ';
        toast(
          `${prefix}${ev.opponent} is your opponent in ${ev.round} (${ev.label}). Your match room is ready now — countdown started.`,
          'success',
        );
        break;
      }
      case 'rewards_released': {
        const prefix = autoUser.has(ev.tournamentId) ? 'Score auto-confirmed at 00:00 — you win the final! ' : '';
        toast(
          ev.userPlace
            ? `${prefix}"${ev.title}" finalized — you finished #${ev.userPlace}. ${ev.note}`.trim()
            : `"${ev.title}" finalized — ${ev.champion ?? 'the champion'} takes the title.`,
          'success',
        );
        break;
      }
    }
  }
}

function loadDatabase(): AppDatabase {
  if (typeof window === 'undefined') return createSeedDatabase();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createSeedDatabase();
    const parsed = JSON.parse(raw) as AppDatabase;
    if (
      !parsed ||
      parsed.version !== SEED_VERSION ||
      !parsed.profile ||
      !Array.isArray(parsed.tournaments) ||
      !Array.isArray(parsed.matches) ||
      !Array.isArray(parsed.transactions) ||
      !Array.isArray(parsed.games) ||
      !Array.isArray(parsed.h2hFormats) ||
      !Array.isArray(parsed.tournamentTemplates) ||
      !Array.isArray(parsed.auditLogs) ||
      !Array.isArray(parsed.disputes) ||
      !parsed.settings ||
      !parsed.wallet ||
      typeof parsed.wallet.playCredits !== 'number' ||
      !parsed.monetization ||
      !Array.isArray(parsed.monetization.perks) ||
      !parsed.membership ||
      !parsed.affiliate ||
      !Array.isArray(parsed.affiliate.friends) ||
      !Array.isArray(parsed.affiliate.commissions) ||
      !parsed.rules ||
      !Array.isArray(parsed.rules.strikeTiers) ||
      !Array.isArray(parsed.strikes) ||
      !Array.isArray(parsed.playerSanctions)
    ) {
      return createSeedDatabase();
    }
    // One-time cleanup for saved demo DBs: drop the removed seeded demo dispute cases,
    // anti-cheat flags, audit row and the m_disputed demo match. Everything else is kept.
    const removedDemoDisputes = new Set(['dsp_1001', 'dsp_1002', 'dsp_1003', 'dsp_1004']);
    const removedDemoFlags = new Set(['acf_1001', 'acf_1002', 'acf_1003', 'acf_1004', 'acf_1005', 'acf_1006', 'acf_1007', 'acf_1008']);
    parsed.disputes = parsed.disputes.filter((item) => !removedDemoDisputes.has(item?.id));
    parsed.antiCheatFlags = (Array.isArray(parsed.antiCheatFlags) ? parsed.antiCheatFlags : []).filter(
      (item) => !removedDemoFlags.has(item?.id),
    );
    parsed.matches = parsed.matches.filter((item) => item?.id !== 'm_disputed');
    parsed.auditLogs = parsed.auditLogs.filter((item) => item?.id !== 'aud_5006');
    // Backfill launch-readiness fields for saved demo databases.
    parsed.launchChecklist = normalizeLaunchChecklist(parsed.launchChecklist);
    parsed.settings = {
      ...parsed.settings,
      termsVersion: parsed.settings.termsVersion?.trim() || '1.0',
      termsContent: parsed.settings.termsContent ?? '',
      termsUpdatedAt: parsed.settings.termsUpdatedAt ?? null,
      emergency: emergencyControlsOf(parsed.settings),
    };
    parsed.matches = parsed.matches.map((match) => {
      if (match.status !== 'completed' || (match.result !== 'win' && match.result !== 'loss')) return match;
      return {
        ...match,
        settledAt: match.settledAt ?? match.confirmationDeadline ?? match.matchDeadline ?? match.createdAt,
        aiConfidence:
          match.aiConfidence ?? (match.result === 'win' ? 0.986 : 0.974),
        settledBy: match.settledBy ?? 'auto',
      };
    });
    if (!['player', 'support', 'hr', 'manager', 'owner'].includes(parsed.viewRole)) {
      parsed.viewRole = 'player';
    }
    // Backfill new Owner rule fields and strip legacy timer fields.
    parsed.rules = {
      ...DEFAULT_MATCH_RULES,
      ...parsed.rules,
      strikeTiers: Array.isArray(parsed.rules.strikeTiers) ? parsed.rules.strikeTiers : DEFAULT_MATCH_RULES.strikeTiers,
    };
    parsed.rules.asyncBracketAdvancement = true;
    const legacyRules = parsed.rules as unknown as Record<string, unknown>;
    delete legacyRules.tournamentPlayWindowMins;
    delete legacyRules.tournamentGraceMins;
    delete legacyRules.tournamentAuditMins;
    // Strip legacy fields and normalize every tournament to a Win-and-Advance bracket.
    const legacyDb = parsed as unknown as Record<string, unknown>;
    delete legacyDb.pointSystems;
    delete legacyDb.tournamentSubmissions;
    parsed.games = parsed.games.map((game) => {
      const { tournamentEngine: _legacyEngine, ...clean } = game as GameConfig & { tournamentEngine?: unknown };
      return clean;
    });
    parsed.tournaments = parsed.tournaments.map((tournament) => {
      const legacy = tournament as Tournament & Record<string, unknown>;
      const {
        leaderboard: _leaderboard,
        clock: _clock,
        pointSystemId: _pointSystemId,
        playWindowMins: _playWindowMins,
        graceMins: _graceMins,
        auditMins: _auditMins,
        teamSize: _teamSize,
        ...rest
      } = legacy;
      const bracketMode = bracketModeForGame(rest.game, rest.bracketMode);
      const existingBracket = Array.isArray(rest.bracket) ? rest.bracket : [];
      const bracket =
        existingBracket.length > 0
          ? existingBracket.map((match) => ({
              ...match,
              formatLabel: bracketMatchLabel(rest.game, bracketMode),
              bracket: 'winners' as const,
            }))
          : rest.status === 'live' || rest.status === 'completed'
            ? []
            : createBracket('Single Elimination', rest.registeredPlayers ?? [], {
                bracketSize: rest.capacity,
                formatCard: rest.formatCard,
                formatLabel: bracketMatchLabel(rest.game, bracketMode),
                gameId: rest.game,
                bracketMode,
              });
      return {
        ...rest,
        format: 'Single Elimination' as const,
        bracketMode,
        bracket,
      } satisfies Tournament;
    });
    // Backfill Master Game Rulebooks for databases saved before they existed.
    const seededRulebooks = seedMasterRulebooks();
    if (!parsed.rulebookTemplate || !Array.isArray(parsed.rulebookTemplate.sections)) {
      parsed.rulebookTemplate = seededRulebooks.rulebookTemplate;
    }
    if (!Array.isArray(parsed.gameRulebooks)) {
      parsed.gameRulebooks = seededRulebooks.gameRulebooks;
    } else {
      // Preloaded rulebooks refresh to the current seeded section list while untouched (source
      // 'preloaded'): sports no-tie / redo rules and the Highest Damage tied-score / submit-damage
      // wording. Owner-published copies (source 'custom') stay as edited. Missing sports books seed
      // once on older saves; the marker keeps an Owner delete deleted.
      const seededById = new Map(seededRulebooks.gameRulebooks.map((book) => [book.id, book]));
      const sectionKey = (sections: { title: string; content: string }[]) =>
        JSON.stringify(sections.map((section) => [section.title, section.content]));
      parsed.gameRulebooks = parsed.gameRulebooks.map((book) => {
        const seededBook = seededById.get(book.id);
        if (!seededBook || book.source !== 'preloaded') return book;
        if (sectionKey(book.sections) === sectionKey(seededBook.sections)) return book;
        return { ...book, sections: seededBook.sections, version: (book.version ?? 1) + 1, publishedAt: seededBook.publishedAt };
      });
      if (parsed.sportsRulebooksSeededAt == null) {
        const seededSports = seededRulebooks.gameRulebooks.filter(
          (book) => isSportsGame(book.gameId) && book.formatName === null,
        );
        const knownBooks = new Set(parsed.gameRulebooks.map((book) => book.id));
        const addedBooks = seededSports.filter((book) => !knownBooks.has(book.id));
        if (addedBooks.length > 0) parsed.gameRulebooks = [...parsed.gameRulebooks, ...addedBooks];
      }
    }
    if (parsed.rulebookTemplate && seededRulebooks.rulebookTemplate) {
      parsed.rulebookTemplate = refreshLegacyDefaultRulebookTemplate(
        parsed.rulebookTemplate,
        seededRulebooks.rulebookTemplate,
      );
    }
    if (parsed.sportsRulebooksSeededAt == null) parsed.sportsRulebooksSeededAt = Date.now();
    // Backfill 2v2 duo invites and the in-app notification feed for older saves.
    // Heal saved 2v2 splits so every Split Entry match is 50/50 of Net Team Prize after the fee.
    parsed.matches = parsed.matches.map((match) => normalizeTeamMatchSplit(match));
    if (!Array.isArray(parsed.duoInvites)) parsed.duoInvites = [];
    if (!Array.isArray(parsed.notifications)) parsed.notifications = [];
    if (typeof parsed.profile.rp !== 'number') parsed.profile.rp = 0;
    if (!Array.isArray(parsed.profile.badges)) parsed.profile.badges = [];
    // Backfill join requests and the newer linked gamertag keys.
    if (!Array.isArray(parsed.joinRequests)) parsed.joinRequests = [];
    if (parsed.profile.linkedAccounts) {
      const accounts = parsed.profile.linkedAccounts as Record<string, string | null>;
      for (const key of Object.keys(ACCOUNT_META)) {
        if (!(key in accounts)) accounts[key] = null;
      }
    }
    // Backfill per-state mode permissions and the geolocation audit state.
    parsed.stateCompliance = parsed.stateCompliance?.states?.length
      ? normalizeStateCompliance(parsed.stateCompliance)
      : defaultStateCompliance();
    const geo = parsed.geolocation as Partial<AppDatabase['geolocation']> | undefined;
    const sim = geo?.simulation;
    parsed.geolocation = {
      simulation: sim === 'AL' || sim === 'FL' || sim === 'VPN' ? sim : 'auto',
      current: geo?.current && typeof geo.current === 'object' ? geo.current : null,
      logs: Array.isArray(geo?.logs) ? geo.logs.slice(0, MAX_GEOLOCATION_LOGS) : [],
    };
    // Backfill Owner Treasury & CPA Tax records (sweeps, W-9s, 1099 baselines).
    parsed.treasury = normalizeTreasury(parsed.treasury, Date.now());
    // platform_settings.irs_w9_threshold is the source of truth; default $2,000.00.
    const savedIrsThreshold = Number(parsed.settings?.irsW9Threshold);
    parsed.settings = {
      ...parsed.settings,
      irsW9Threshold:
        Number.isFinite(savedIrsThreshold) && savedIrsThreshold >= 0 ? round2(savedIrsThreshold) : 2000,
    };
    parsed.treasury.w9Threshold = parsed.settings.irsW9Threshold;
    const key = monthKey();
    if (parsed.wallet.withdrawalMonthKey !== key) {
      parsed.wallet.withdrawalsThisMonth = 0;
      parsed.wallet.withdrawalMonthKey = key;
    }
    // Saved records from before the skill-competition copy update keep their ids,
    // keys and balances; only their free-text wording is refreshed.
    normalizeLegacyDatabaseCopy(parsed);
    // Support & Live Chat hub: backfill optional thread fields on saved demo data.
    parsed.supportTickets = (Array.isArray(parsed.supportTickets) ? parsed.supportTickets : []).map(
      (ticket) => ({
        ...ticket,
        messages: Array.isArray(ticket.messages) ? ticket.messages : [],
      }),
    );
    if (parsed.chat) {
      parsed.chat.reports = (Array.isArray(parsed.chat.reports) ? parsed.chat.reports : []).map(
        (report) => ({
          ...report,
          messages: Array.isArray(report.messages) ? report.messages : [],
        }),
      );
      parsed.chat.adminFlags = Array.isArray(parsed.chat.adminFlags) ? parsed.chat.adminFlags : [];
      parsed.chat.mutes = Array.isArray(parsed.chat.mutes) ? parsed.chat.mutes : [];
      parsed.chat.bans = Array.isArray(parsed.chat.bans) ? parsed.chat.bans : [];
    }
    if (
      !parsed.creatorProgram ||
      !Array.isArray(parsed.creatorProgram.partners) ||
      !Array.isArray(parsed.creatorProgram.applications) ||
      !Array.isArray(parsed.creatorProgram.referrals) ||
      !Array.isArray(parsed.creatorProgram.commissions)
    ) {
      parsed.creatorProgram = emptyCreatorProgram();
    }
    return normalizeCreatorProgram(parsed, Date.now());
  } catch {
    return createSeedDatabase();
  }
}

function buildMatch(params: {
  id: string;
  opponentId: string | null;
  isCustomOpen: boolean;
  challengeId?: string;
  game: GameId;
  platform: PlatformId;
  platforms: PlatformId[];
  format: MatchFormat;
  entryFee: number;
  status: UserMatch['status'];
  roomCode: string;
  settings: PlatformSettings;
  formatConfig: H2hFormat;
  rules: MatchRulesSettings;
  spend?: SpendSplit | null;
  restrictedTeams?: string[];
  approvalRequired?: boolean;
  /** 2v2 team details: the pot field holds the Total Prize Pool (selected entry tier), not 2 × entryFee. */
  team?: TeamMatchDetails | null;
}): UserMatch {
  const now = Date.now();
  const pot = params.team ? params.team.totalPot : h2hPot(params.entryFee);
  const fee = h2hFeeAmount(pot, params.settings);
  const netPayout = h2hNetPayout(pot, params.settings);
  return {
    id: params.id,
    opponentId: params.opponentId,
    isCustomOpen: params.isCustomOpen,
    challengeId: params.challengeId,
    game: params.game,
    platform: params.platform,
    platforms: params.platforms,
    format: params.format,
    formatBadge: formatBadge(params.formatConfig),
    formatRules: formatRulePills(params.formatConfig),
    ...(params.restrictedTeams && params.restrictedTeams.length > 0
      ? { restrictedTeams: [...params.restrictedTeams] }
      : {}),
    approvalRequired: Boolean(params.approvalRequired),
    entryFee: params.entryFee,
    pot,
    fee,
    netPayout,
    // Official game-level rulebook tiebreaker — derived here so no caller can customize it.
    tiebreaker: officialTiebreaker(params.formatConfig),
    roomCode: params.roomCode,
    status: params.status,
    createdAt: now,
    matchDeadline: now + params.rules.matchExpirationMins * 60_000,
    mutualCancel: null,
    myScore: null,
    oppScore: null,
    reportSubmittedBy: null,
    reportSubmittedAt: null,
    confirmationDeadline: null,
    dispute: null,
    result: null,
    streamReady: false,
    spend: params.spend ?? null,
    ...(params.team ? { team: params.team } : {}),
  };
}

/** Deduct an entry fee from Play Credits first, then Available Cash. */
function payEntry(
  wallet: AppDatabase['wallet'],
  split: SpendSplit,
): AppDatabase['wallet'] {
  return applySpend(wallet, split);
}

/** Restricted Teams only applies when the format supports it and the Owner enabled it for the game. */
function sanitizeRestrictedTeams(
  gameConfig: GameConfig,
  formatConfig: H2hFormat,
  requested?: string[],
): string[] {
  if (!gameConfig.restrictedTeamsEnabled || !formatConfig.supportsRestrictedTeams) return [];
  const allowed = gameConfig.restrictedTeams ?? [];
  if (!Array.isArray(requested) || requested.length === 0) return [];
  return allowed.filter((team) => requested.includes(team));
}

function resolveChatRoomMeta(
  db: AppDatabase,
  roomKey: string,
): { status: MatchChatStatus; participant: boolean; kind: 'h2h' | 'tournament' } | null {
  if (roomKey.startsWith('h2h:')) {
    const match = db.matches.find((item) => item.id === roomKey.slice(4));
    if (!match) return null;
    let status: MatchChatStatus = 'scheduled';
    if (match.status === 'in_progress' || match.status === 'awaiting_confirmation') status = 'in_progress';
    else if (match.status === 'disputed') status = 'disputed';
    else if (match.status === 'completed') status = 'completed';
    else if (match.status === 'cancelled' || match.status === 'voided' || match.status === 'expired') status = 'canceled';
    return { status, participant: true, kind: 'h2h' };
  }
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, matchId] = roomKey.split(':');
    const tournament = db.tournaments.find((item) => item.id === tournamentId);
    const match = tournament?.bracket.find((item) => item.id === matchId);
    if (!tournament || !match) return null;
    let status: MatchChatStatus = 'scheduled';
    if (tournament.status === 'cancelled') status = 'canceled';
    else if (tournament.status === 'live' || tournament.status === 'completed') {
      if (match.status === 'ready' || match.status === 'awaiting_confirmation') status = 'in_progress';
      else if (match.status === 'disputed') status = 'disputed';
      else if (match.status === 'completed') status = 'completed';
    }
    return { status, participant: isUserBracketMatch(match), kind: 'tournament' };
  }
  return null;
}

function makeEntryTx(
  title: string,
  detail: string,
  amount: number,
  split?: SpendSplit | null,
): AppDatabase['transactions'][number] {
  const suffix = amount > 0 ? ` · ${splitSentence(split, amount)}` : '';
  return {
    id: uid('tx'),
    type: 'entry',
    eventType: 'match_entry',
    title,
    detail: `${detail}${suffix}`,
    amount: -round2(amount),
    status: 'Completed',
    createdAt: Date.now(),
    split: split ?? undefined,
  };
}

function finalizeMatch(
  db: AppDatabase,
  matchId: string,
  result: 'win' | 'loss',
  settledBy?: H2hSettlementMethod,
): ReturnType<typeof settleH2hMatch> {
  return settleH2hMatch(db, matchId, result, settledBy);
}

/**
 * VIP cashback preview for a match. Uses the existing cashback formula on the
 * Captain's escrowed entry fee (same value as match.entryFee for 1v1 matches).
 */
function matchCashback(current: AppDatabase, match: UserMatch): number {
  const base = captainEscrowAmount(match);
  return current.membership.active && base > 0
    ? h2hVipCashback(base, current.settings, current.monetization)
    : 0;
}

/** Win toast prize note: 2v2 splits go to Captain + Teammate wallets automatically. */
function winPayoutNote(match: UserMatch): string {
  if (match.team) {
    const { captainPayout, teammatePayout, teammateUsername } = match.team;
    return `${money(captainPayout)} Captain share added to Available Cash${teammatePayout > 0 ? ` + ${money(teammatePayout)} Teammate share paid to ${teammateUsername}'s wallet` : ''}`;
  }
  return `${money(match.netPayout)} added to Available Cash`;
}

/** Both players agreed to cancel before play: instant 100% refund, $0 fee. */
function completeMutualCancel(db: AppDatabase, matchId: string, now: number): AppDatabase {
  const match = db.matches.find((item) => item.id === matchId);
  if (!match || match.status !== 'in_progress') return db;
  const game = gameById(db.games, match.game);
  const opponent = findPlayer(match.opponentId);
  const refund = round2(captainEscrowAmount(match));
  const spend = captainSpendOf(match);
  const restored = restoreTeammateEntry(db, match, now);
  const teammateRefund = restored.amount;
  const tx: Transaction = {
    id: uid('tx'),
    type: 'refund',
    title: 'Mutual cancel · 100% refund ($0 fee)',
    detail: `${game.shortName} · ${match.roomCode} · vs ${opponent?.username ?? 'opponent'} · both players agreed before play${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''}${match.team && teammateRefund > 0 ? ` · teammate ${match.team.teammateUsername} Split Entry share ${money(teammateRefund)} returned to their wallet` : ''}`,
    amount: refund,
    status: 'Completed',
    createdAt: now,
    split: spend ?? undefined,
  };
  return withPrivateSystemMessage(
    {
      ...restored.db,
      wallet: refundSplit(restored.db.wallet, refund, spend),
      transactions: [tx, ...restored.db.transactions],
      matches: restored.db.matches.map((item) =>
        item.id === matchId
          ? {
              ...item,
              status: 'cancelled' as const,
              mutualCancel: { requestedByMe: true, requestedByOpponent: true, cancelledAt: now },
              ...(item.team
                ? {
                    team: {
                      ...item.team,
                      refundedAmount: round2(refund + teammateRefund),
                      refundedAt: now,
                    },
                  }
                : {}),
            }
          : item,
      ),
    },
    h2hRoomKey(matchId),
    'Match canceled by mutual agreement — chat is now read-only.',
    now,
  );
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [db, setDb] = useState<AppDatabase>(() => loadDatabase());
  const dbRef = useRef(db);
  dbRef.current = db;

  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [liveGeoTick, setLiveGeoTick] = useState(0);
  useEffect(() => subscribeLiveGeo(() => setLiveGeoTick((n) => n + 1)), []);
  const [viewingAsPartnerId, setViewingAsPartnerId] = useState<string | null>(null);
  const [ui, setUi] = useState<UiState>({
    depositOpen: false,
    depositNote: null,
    depositPreset: null,
    withdrawOpen: false,
    profileOpen: false,
    vipOpen: false,
    geoNotice: null,
    prePlayOpen: false,
    prePlayMode: null,
  });
  const geoBootRef = useRef(false);
  const autoStartNotifiedRef = useRef<Set<string>>(new Set());
  const tournamentWakePingsRef = useRef<Map<string, number>>(new Map());
  const tournamentScheduleMirrorRef = useRef<ReturnType<typeof createTournamentScheduleMirror> | null>(null);
  const affiliateToastKeysRef = useRef<Set<string>>(new Set());
  const creatorToastKeysRef = useRef<Set<string>>(new Set());
  /** Dedupe duo-invite closure toasts (StrictMode re-runs the mount tick twice). */
  const duoClosedNotifiedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
    } catch {
      // Storage can be unavailable in private windows. The demo still works in memory.
    }
  }, [db]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, tone: ToastMessage['tone'] = 'info') => {
      const id = uid('toast');
      setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 4800);
    },
    [],
  );

  const ensurePrePlayOnboarding = useCallback((): boolean => {
    const current = dbRef.current;
    const live = isLiveGeoActive();
    const termsVersion = live ? getLiveTerms().version : activeTermsVersion(current.settings);
    const status = live
      ? getLivePrePlayProfile()
      : {
          onboarding_completed: current.profile.onboarding_completed,
          accepted_terms_version: current.profile.accepted_terms_version,
        };
    const mode = needsPrePlayOnboarding(status, termsVersion);
    if (!mode) return true;
    setUi((prev) => ({ ...prev, prePlayOpen: true, prePlayMode: mode }));
    return false;
  }, []);

  const closePrePlayOnboarding = useCallback(() => {
    setUi((prev) => ({ ...prev, prePlayOpen: false, prePlayMode: null }));
  }, []);

  const toastAffiliateCredits = useCallback(
    (credits: AffiliateCreditNotice[]) => {
      for (const credit of credits) {
        if (affiliateToastKeysRef.current.has(credit.eventKey)) continue;
        affiliateToastKeysRef.current.add(credit.eventKey);
        toast(
          `Automatic affiliate commission: ${money(credit.amount)} from ${credit.friendName}'s ${credit.source === 'h2h' ? 'paid H2H match' : 'paid tournament finish'} credited to ${bucketLabel(credit.bucket)}.`,
          'success',
        );
      }
    },
    [toast],
  );

  const toastCreatorCredits = useCallback(
    (credits: CreatorCreditNotice[]) => {
      for (const credit of credits) {
        if (creatorToastKeysRef.current.has(credit.eventKey)) continue;
        creatorToastKeysRef.current.add(credit.eventKey);
        toast(
          `Creator 2% Match Commission • 0x Play-Through: +${money(credit.amount)} from ${credit.referredUsername}'s ${money(credit.base)} ${credit.source === 'h2h' ? 'H2H match' : 'tournament'} entry credited to your Available Cash.`,
          'success',
        );
      }
    },
    [toast],
  );

  /**
   * Geolocation gate for paid actions. Runs a fresh (simulated) server-side IP
   * lookup + VPN / proxy detection, logs it to geolocation_logs, evaluates the
   * live per-state mode permissions and opens the notice modal when blocked.
   * Free ($0) tournaments never run a VPN check; only the Free toggle applies.
   */
  const guardPaidAction = useCallback(
    (
      kind: PaidAccessKind,
      poolMode: PrizePoolMode | null = null,
      action: GeoActionKind = 'accept_h2h',
    ): GeoAccessResult => {
      // Live Supabase session: evaluate the signed 24h receipt + live permission rows.
      const live = liveAccessFor(kind, poolMode);
      if (live) {
        if (!live.allowed) {
          if (live.reason === 'unverified') {
            // No active 24h receipt: open the mandatory location consent modal
            // directly, before any geolocation or timezone read happens.
            void requestGeoVerification({ kind, poolMode, action });
          } else {
            setUi((prev) => ({
              ...prev,
              geoNotice: {
                reason: live.reason ?? 'unverified',
                title: live.title,
                message: live.message,
                stateCode: live.stateCode,
              },
            }));
          }
        }
        return live;
      }
      const current = dbRef.current;
      if (kind === 'free_tournament') {
        const access = evaluateGeoAccess(current, kind, poolMode);
        if (!access.allowed) {
          const check = current.geolocation.current ?? buildGeolocationCheck(current, {});
          const log = buildGeolocationLog(current, check, action, false, {
            poolMode,
            reason: access.reason,
            now: check.checkedAt,
          });
          setDb((prev) =>
            appendGeoAttempt(prev, log, {
              title: access.title,
              message: access.message,
              targetTable: 'geolocation_logs',
              targetId: log.id,
            }),
          );
          setUi((prev) => ({
            ...prev,
            geoNotice: {
              reason: access.reason ?? 'state',
              title: access.title,
              message: access.message,
              stateCode: access.stateCode,
            },
          }));
        }
        return access;
      }
      const demoActive = getGeoDemoConfig().enabled;
      const check = buildPaidActionCheck(current);
      const probeDb: AppDatabase = {
        ...current,
        geolocation: { ...current.geolocation, current: check },
      };
      const access = evaluateGeoAccess(probeDb, kind, poolMode);
      const log = buildGeolocationLog(current, check, action, access.allowed, {
        poolMode,
        reason: access.reason,
        now: check.checkedAt,
      });
      setDb((prev) =>
        appendGeoAttempt(
          {
            ...prev,
            // Geo & VPN Demo scenario checks are per-action: keep the persistent site location
            // unchanged so the hold notice shows and free / Play-Credit practice stays reachable.
            geolocation: { ...prev.geolocation, ...(demoActive ? {} : { current: check }) },
          },
          log,
          {
            title: access.title,
            message: access.message,
            targetTable: 'geolocation_logs',
            targetId: log.id,
            actorRole: 'player',
          },
        ),
      );
      if (!access.allowed) {
        setUi((prev) => ({
          ...prev,
          geoNotice: {
            reason: access.reason ?? 'unverified',
            title: `${GEO_HOLD_LABEL} — ${access.title}`,
            message: access.message,
            stateCode: access.stateCode,
          },
        }));
      }
      return access;
    },
    [],
  );

  const closeGeoNotice = useCallback(() => {
    setUi((prev) => ({ ...prev, geoNotice: null }));
  }, []);

  const showGeoNotice = useCallback((notice: GeoNoticeState) => {
    setUi((prev) => ({ ...prev, geoNotice: notice }));
  }, []);

  const checkPaidAccess = useCallback(
    (
      kind: PaidAccessKind,
      opts: { poolMode?: PrizePoolMode | null; action?: GeoActionKind } = {},
    ): GeoAccessResult => {
      const defaultAction: Record<PaidAccessKind, GeoActionKind> = {
        deposit: 'deposit',
        withdrawal: 'withdraw',
        paid_h2h: 'accept_h2h',
        paid_tournament: 'enter_tournament',
        free_tournament: 'free_tournament',
      };
      return guardPaidAction(kind, opts.poolMode ?? null, opts.action ?? defaultAction[kind]);
    },
    [guardPaidAction],
  );

  const setGeoSimulation = useCallback(
    (mode: GeoSimulationMode) => {
      const current = dbRef.current;
      const check = buildGeolocationCheck(current, { simulationOverride: mode });
      const probeDb: AppDatabase = {
        ...current,
        geolocation: { ...current.geolocation, simulation: mode, current: check },
      };
      const access = evaluateGeoAccess(probeDb, 'deposit', null);
      const log = buildGeolocationLog(current, check, 'demo_simulation', access.allowed, {
        reason: mode === 'VPN' ? 'vpn' : access.reason,
        now: check.checkedAt,
      });
      setDb((prev) => ({
        ...prev,
        geolocation: {
          simulation: mode,
          current: check,
          logs: [log, ...prev.geolocation.logs].slice(0, MAX_GEOLOCATION_LOGS),
        },
      }));
      setUi((prev) => ({ ...prev, geoNotice: null }));
      if (mode === 'VPN') {
        toast(
          'Demo geolocation: VPN / proxy detected — the entire site is blocked behind the Region Restricted notice.',
          'warn',
        );
        return;
      }
      if (mode === 'auto' && !check.detectedState) {
        toast('Demo geolocation: Auto — select a state in onboarding to detect eligibility.', 'info');
        return;
      }
      const name = check.stateName ?? stateNameFor(check.detectedState);
      if (access.siteBlocked) {
        toast(
          `Demo geolocation: ${name} — Region Restricted. The full site is blocked until the Owner enables ${name}.`,
          'warn',
        );
        return;
      }
      if (access.allowed) {
        const perm = statePermissionFor(current.stateCompliance, check.detectedState);
        toast(
          `Demo geolocation: ${name} — ${
            paidModesFor(perm).length === 3 && perm.freeTournaments ? 'all modes open.' : 'paid play allowed.'
          }`,
          'info',
        );
      } else {
        toast(`Demo geolocation: ${name} — Paid cash play restricted; Free ($0) Tournaments only.`, 'info');
      }
    },
    [toast],
  );

  const verifyWithDeviceGps = useCallback(async () => {
    if (isLiveGeoActive()) {
      // Explicit re-verify from the notice modal always runs the live consent +
      // native GPS flow, even while an Owner Demo Mode scenario is active.
      const outcome = await requestGeoVerification({
        force: true,
        liveOnly: true,
        action: 'gps_verification',
        action_type: 'gps_verification',
        kind: 'login',
      });
      if (outcome.allowed) {
        setUi((prev) => ({ ...prev, geoNotice: null }));
        toast(outcome.message || 'Location verified.', 'success');
        return;
      }
      if (outcome.declined) return;
      const reason: GeoBlockReason =
        outcome.reason === 'accuracy'
          ? 'accuracy'
          : outcome.reason === 'vpn'
            ? 'vpn'
            : outcome.reason === 'state' || outcome.reason === 'mode' || outcome.site_blocked
              ? 'state'
              : 'unverified';
      setUi((prev) => ({
        ...prev,
        geoNotice: {
          reason,
          title: outcome.title ?? 'Location check failed',
          message: outcome.message,
          stateCode: outcome.state ?? null,
        },
      }));
      toast(outcome.message || 'Location verification did not pass.', 'warn');
      return;
    }
    const gps = await requestDeviceGps();
    if (!gps.ok || !gps.coords) {
      toast(
        gps.message ||
          'Device location is unavailable. Allow location access in your browser and try again.',
        'warn',
      );
      return;
    }
    const coords = gps.coords;
    const gpsState = stateFromCoordinates(coords.lat, coords.lng);
    const current = dbRef.current;
    const check = buildGeolocationCheck(current, { gpsState, gpsChecked: true });
    const probeDb: AppDatabase = {
      ...current,
      geolocation: { ...current.geolocation, current: check },
    };
    const access = evaluateGeoAccess(probeDb, 'deposit', null);
    const log = buildGeolocationLog(current, check, 'gps_verification', access.allowed, {
      reason: access.reason,
      now: check.checkedAt,
    });
    setDb((prev) => ({
      ...prev,
      geolocation: {
        ...prev.geolocation,
        current: check,
        logs: [log, ...prev.geolocation.logs].slice(0, MAX_GEOLOCATION_LOGS),
      },
    }));
    if (access.allowed) {
      setUi((prev) => ({ ...prev, geoNotice: null }));
      toast(`Device GPS verified: ${check.stateName ?? gpsState ?? 'location confirmed'}.`, 'success');
    } else {
      setUi((prev) => ({
        ...prev,
        geoNotice: {
          reason: access.reason ?? 'unverified',
          title: access.title,
          message: access.message,
          stateCode: access.stateCode,
        },
      }));
      toast(access.message, 'warn');
    }
  }, [toast]);

  const completeOnboarding = useCallback(
    (stateCode: string) => {
      const current = dbRef.current;
      // Hard site-wide block: registration is closed in restricted states and behind a VPN.
      const requestedPerm = statePermissionFor(current.stateCompliance, stateCode);
      if (stateSiteBlocked(requestedPerm)) {
        toast(stateBlockedMessage(stateNameFor(stateCode) || 'your state'), 'error');
        return;
      }
      if (current.geolocation.simulation === 'VPN') {
        toast(VPN_BLOCK_MESSAGE, 'error');
        return;
      }
      const check = buildGeolocationCheck(current, {
        simulationOverride: 'auto',
        stateOverride: stateCode,
      });
      const probeDb: AppDatabase = {
        ...current,
        onboarding: { ...current.onboarding, completed: true, stateCode },
        profile: { ...current.profile, stateCode },
        geolocation: { ...current.geolocation, simulation: 'auto', current: check },
      };
      const access = evaluateGeoAccess(probeDb, 'deposit', null);
      const log = buildGeolocationLog(current, check, 'login', access.allowed, {
        reason: access.reason,
        now: check.checkedAt,
      });
      const perm = statePermissionFor(current.stateCompliance, stateCode);
      setDb((prev) => ({
        ...prev,
        onboarding: {
          completed: true,
          ageConfirmed: true,
          stateCode,
          eligible: stateAllowsPaidPlay(perm),
          confirmedAt: Date.now(),
        },
        profile: { ...prev.profile, stateCode },
        geolocation: {
          simulation: 'auto',
          current: check,
          logs: [log, ...prev.geolocation.logs].slice(0, MAX_GEOLOCATION_LOGS),
        },
      }));
      toast(
        access.allowed
          ? 'Compliance check complete. Welcome to the arena.'
          : `Compliance check complete. ${STATE_RESTRICTED_BADGE}`,
        access.allowed ? 'success' : 'info',
      );
    },
    [toast],
  );

  const completePrePlayOnboarding = useCallback(
    async (input: PrePlayOnboardingInput): Promise<{ ok: boolean; error?: string }> => {
      if (isLiveGeoActive()) {
        try {
          const updated = await completeProfileOnboardingLive(input);
          if (updated) {
            publishLivePrePlayProfile(updated);
          }
          window.dispatchEvent(new Event('vanta:onboarding-updated'));
          setUi((prev) => ({ ...prev, prePlayOpen: false, prePlayMode: null }));
          toast('Pre-Play Onboarding complete. Electronic signature recorded.', 'success');
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Could not save your onboarding record. Try again.',
          };
        }
      }
      const current = dbRef.current;
      const version = activeTermsVersion(current.settings);
      const isReturning = current.profile.onboarding_completed === true;
      const stateCode = (input.state.trim() || current.profile.residential_state || current.profile.stateCode || '').toUpperCase();
      const fallbackName =
        current.profile.verified_legal_name ||
        current.profile.legalName ||
        fullLegalName(input) ||
        current.profile.username;
      if (isReturning) {
        if (!input.termsAgreed) {
          return { ok: false, error: 'Review and agree to the Terms & Skill-Gaming Rules before continuing.' };
        }
        const signatureClean = input.signature.trim().replace(/\s+/g, ' ').toLowerCase();
        if (!signatureClean || signatureClean !== fallbackName.trim().replace(/\s+/g, ' ').toLowerCase()) {
          return {
            ok: false,
            error: 'Your Electronic Signature must match your verified legal first and last name.',
          };
        }
      } else {
        const validation = validatePrePlayOnboarding(input, version);
        if (validation) return { ok: false, error: validation };
      }
      const requestedPerm = statePermissionFor(current.stateCompliance, stateCode);
      if (stateCode && stateSiteBlocked(requestedPerm)) {
        return {
          ok: false,
          error: stateBlockedMessage(stateNameFor(stateCode) || 'your state'),
        };
      }
      if (current.geolocation.simulation === 'VPN') {
        return { ok: false, error: VPN_BLOCK_MESSAGE };
      }
      const now = Date.now();
      const legalName = isReturning ? fallbackName : fullLegalName(input);
      const signature = input.signature.trim();
      const ip = demoEsignIp(`${current.profile.id}:${legalName}:${now}`);
      const record = {
        version,
        signature,
        signedAt: now,
        ip,
        legalName,
      };
      const check = buildGeolocationCheck(current, {
        simulationOverride: 'auto',
        stateOverride: stateCode,
      });
      const probeDb: AppDatabase = {
        ...current,
        onboarding: { ...current.onboarding, completed: true, stateCode },
        profile: { ...current.profile, stateCode },
        geolocation: { ...current.geolocation, simulation: 'auto', current: check },
      };
      const access = evaluateGeoAccess(probeDb, 'deposit', null);
      const log = buildGeolocationLog(current, check, 'login', access.allowed, {
        reason: access.reason,
        now: check.checkedAt,
      });
      const perm = statePermissionFor(current.stateCompliance, stateCode);
      setDb((prev) => {
        const history = [
          ...(prev.profile.terms_signature_history ?? []).filter((item) => item.version !== version),
          record,
        ];
        return {
          ...prev,
          onboarding: {
            completed: true,
            ageConfirmed: true,
            stateCode,
            eligible: stateAllowsPaidPlay(perm),
            confirmedAt: now,
          },
          profile: {
            ...prev.profile,
            displayName: input.displayName.trim() || prev.profile.displayName || prev.profile.username,
            legalName,
            legal_first_name: input.legalFirstName.trim() || prev.profile.legal_first_name || legalName.split(' ')[0] || '',
            legal_last_name:
              input.legalLastName.trim() ||
              prev.profile.legal_last_name ||
              legalName.split(' ').slice(1).join(' '),
            verified_legal_name: legalName,
            date_of_birth: input.dateOfBirth.trim() || prev.profile.date_of_birth || null,
            phone: input.phone.trim() || prev.profile.phone || null,
            residential_address: input.street.trim() || prev.profile.residential_address || null,
            residential_city: input.city.trim() || prev.profile.residential_city || null,
            residential_state: stateCode || prev.profile.residential_state || null,
            residential_zip: input.zip.trim() || prev.profile.residential_zip || null,
            stateCode: stateCode || prev.profile.stateCode,
            onboarding_completed: true,
            accepted_terms_version: version,
            accepted_terms_at: now,
            terms_esign_signature: signature,
            terms_esign_ip: ip,
            terms_signature_history: history,
          },
          geolocation: {
            simulation: 'auto',
            current: check,
            logs: [log, ...prev.geolocation.logs].slice(0, MAX_GEOLOCATION_LOGS),
          },
        };
      });
      setUi((prev) => ({ ...prev, prePlayOpen: false, prePlayMode: null }));
      toast(`Pre-Play Onboarding complete. Terms & Skill-Gaming Rules v${version} signed.`, 'success');
      return { ok: true };
    },
    [toast],
  );

  const completeStreamCheck = useCallback((label: string) => {
    setDb((prev) => {
      const state = normalizeLaunchChecklist(prev.launchChecklist);
      if (state.streamTestPassedAt !== null) return prev;
      return {
        ...prev,
        launchChecklist: {
          ...state,
          streamTestPassedAt: Date.now(),
          streamTestLabel: label.slice(0, 80),
        },
      };
    });
  }, []);

  const dismissLaunchChecklist = useCallback(() => {
    setDb((prev) => {
      const state = normalizeLaunchChecklist(prev.launchChecklist);
      if (state.dismissedAt !== null) return prev;
      return { ...prev, launchChecklist: { ...state, dismissedAt: Date.now() } };
    });
  }, []);

  const resetDemo = useCallback(() => {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage failures.
    }
    setDb(createSeedDatabase());
    setUi({
      depositOpen: false,
      depositNote: null,
      depositPreset: null,
      withdrawOpen: false,
      profileOpen: false,
      vipOpen: false,
      geoNotice: null,
      prePlayOpen: false,
      prePlayMode: null,
    });
    setToasts([]);
    setViewingAsPartnerId(null);
  }, []);

  const setLinkedAccount = useCallback(
    (key: AccountKey, value: string | null) => {
      const clean = value?.trim() || null;
      setDb((prev) => ({
        ...prev,
        profile: {
          ...prev.profile,
          linkedAccounts: { ...prev.profile.linkedAccounts, [key]: clean },
        },
      }));
      toast(
        clean
          ? `${ACCOUNT_META[key].label} linked.`
          : `${ACCOUNT_META[key].label} unlinked.`,
        clean ? 'success' : 'info',
      );
    },
    [toast],
  );

  const openDeposit = useCallback(
    (note: string | null = null, preset: number | null = null) => {
      const live = liveAccessFor('deposit', null);
      if (live) {
        if (live.allowed || live.reason === 'unverified') {
          if (!ensurePrePlayOnboarding()) return;
          // Opening the form does not move money. Submit Deposit runs a fresh
          // geo-check right before request_deposit.
          setUi((prev) => ({
            ...prev,
            geoNotice: null,
            depositOpen: true,
            depositNote: note,
            depositPreset: preset,
          }));
          return;
        }
        const reason: GeoBlockReason = live.reason === 'vpn' ? 'vpn' : 'state';
        setUi((prev) => ({
          ...prev,
          geoNotice: {
            reason,
            title: live.title,
            message: live.message,
            stateCode: live.stateCode,
          },
        }));
        return;
      }
      // Before a paid deposit: fresh IP + VPN check, then state paid-mode check.
      if (!guardPaidAction('deposit', null, 'deposit').allowed) return;
      if (!ensurePrePlayOnboarding()) return;
      setUi((prev) => ({
        ...prev,
        depositOpen: true,
        depositNote: note,
        depositPreset: preset,
      }));
    },
    [guardPaidAction, ensurePrePlayOnboarding],
  );
  const closeDeposit = useCallback(() => {
    setUi((prev) => ({ ...prev, depositOpen: false, depositNote: null, depositPreset: null }));
  }, []);
  const openWithdraw = useCallback(() => {
    const live = liveAccessFor('withdrawal', null);
    if (live) {
      if (live.allowed || live.reason === 'unverified') {
        // Submit withdrawal request runs a fresh geo-check before request_withdrawal.
        setUi((prev) => ({ ...prev, geoNotice: null, withdrawOpen: true }));
        return;
      }
      const reason: GeoBlockReason = live.reason === 'vpn' ? 'vpn' : 'state';
      setUi((prev) => ({
        ...prev,
        geoNotice: {
          reason,
          title: live.title,
          message: live.message,
          stateCode: live.stateCode,
        },
      }));
      return;
    }
    if (!guardPaidAction('withdrawal', null, 'withdraw').allowed) return;
    setUi((prev) => ({ ...prev, withdrawOpen: true }));
  }, [guardPaidAction]);
  const closeWithdraw = useCallback(() => {
    setUi((prev) => ({ ...prev, withdrawOpen: false }));
  }, []);
  const openProfile = useCallback(() => {
    setUi((prev) => ({ ...prev, profileOpen: true }));
  }, []);
  const closeProfile = useCallback(() => {
    setUi((prev) => ({ ...prev, profileOpen: false }));
  }, []);
  const openVip = useCallback(() => {
    setUi((prev) => ({ ...prev, vipOpen: true }));
  }, []);
  const closeVip = useCallback(() => {
    setUi((prev) => ({ ...prev, vipOpen: false }));
  }, []);

  const acceptQuickMatch = useCallback(
    (config: QuickMatchConfig, opponent: Player): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      // Owner emergency circuit breaker: paid H2H entries pause; free/Play-Credit entries stay open.
      const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), config.entryFee, current.wallet);
      if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
      // Before accepting a paid H2H match: IP + VPN check and state Paid H2H permission.
      if (!guardPaidAction('paid_h2h', null, 'accept_h2h').allowed) return { ok: false, reason: 'geo' };
      const gameConfig = current.games.find((item) => item.id === config.game);
      if (!gameConfig || gameConfig.status !== 'active') return { ok: false, reason: 'unavailable' };
      const gamertagBlock = gamertagBlockReason(current.profile, gameConfig);
      if (gamertagBlock) return { ok: false, reason: 'blocked', blocked: gamertagBlock };
      const formatConfig = formatByName(current.h2hFormats, config.game, config.format);
      if (!formatConfig.isActive) return { ok: false, reason: 'unavailable' };
      const preview = spendPreview(current.wallet, config.entryFee);
      if (!preview.ok) {
        return { ok: false, reason: 'insufficient' };
      }
      const split: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
      const matchId = uid('m');
      const roomCode = makeRoomCode();
      const restrictedTeams = sanitizeRestrictedTeams(gameConfig, formatConfig, config.restrictedTeams);
      const match = buildMatch({
        id: matchId,
        opponentId: opponent.id,
        isCustomOpen: false,
        game: config.game,
        platform: config.platform,
        platforms: [config.platform],
        format: config.format,
        entryFee: config.entryFee,
        status: 'in_progress',
        roomCode,
        settings: current.settings,
        formatConfig,
        rules: current.rules,
        spend: split,
        restrictedTeams,
      });
      const game = gameById(current.games, config.game);
      const tx = makeEntryTx(
        `Match entry · ${game.shortName}`,
        `vs ${opponent.username} · ${roomCode}`,
        config.entryFee,
        split,
      );
      setDb((prev) => ({
        ...prev,
        matches: [match, ...prev.matches],
        wallet: payEntry(prev.wallet, split),
        transactions: [tx, ...prev.transactions],
      }));
      return { ok: true, matchId, split };
    },
    [guardPaidAction],
  );

  const acceptChallenge = useCallback((challengeId: string): EntryResult => {
    const current = dbRef.current;
    const blocked = accountBlockReason(current);
    if (blocked) return { ok: false, reason: 'blocked', blocked };
    if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
    if (!guardPaidAction('paid_h2h', null, 'accept_h2h').allowed) return { ok: false, reason: 'geo' };
    const challenge = current.challenges.find(
      (item) => item.id === challengeId && item.status === 'open',
    );
    if (!challenge) return { ok: false, reason: 'unavailable' };
    if (challenge.creatorId === USER_ID) return { ok: false, reason: 'own' };
    if (challenge.approvalRequired) return { ok: false, reason: 'invalid' };
    const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), challenge.entryFee, current.wallet);
    if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
    // 2v2 team challenges are joined through the teammate invite + opposing duo flow.
    if (challenge.teamTotalPot != null) return { ok: false, reason: 'unavailable' };
    const challengeGame = current.games.find((item) => item.id === challenge.game);
    if (!challengeGame) return { ok: false, reason: 'unavailable' };
    const gamertagBlock = gamertagBlockReason(current.profile, challengeGame);
    if (gamertagBlock) return { ok: false, reason: 'blocked', blocked: gamertagBlock };
    const creator = findPlayer(challenge.creatorId);
    if (!creator) return { ok: false, reason: 'unavailable' };
    if (
      challenge.skillRestriction === 'similar' &&
      Math.abs(creator.sr - current.profile.sr) > SIMILAR_SKILL_RANGE
    ) {
      return { ok: false, reason: 'skill' };
    }
    const preview = spendPreview(current.wallet, challenge.entryFee);
    if (!preview.ok) {
      return { ok: false, reason: 'insufficient' };
    }
    const split: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };

    const matchId = uid('m');
    const roomCode = makeRoomCode();
    const platform: PlatformId = challenge.platforms.includes('Crossplay')
      ? 'Crossplay'
      : (challenge.platforms.find((item) => platformsCompatible(item, current.profile.platform)) ??
        challenge.platforms[0] ??
        creator.platform);
    const formatConfig = formatByName(current.h2hFormats, challenge.game, challenge.format);
    const restrictedTeams = sanitizeRestrictedTeams(
      challengeGame,
      formatConfig,
      challenge.restrictedTeams,
    );
    const match = buildMatch({
      id: matchId,
      opponentId: creator.id,
      isCustomOpen: false,
      challengeId: challenge.id,
      game: challenge.game,
      platform,
      platforms: challenge.platforms,
      format: challenge.format,
      entryFee: challenge.entryFee,
      status: 'in_progress',
      roomCode,
      settings: current.settings,
      formatConfig,
      rules: current.rules,
      spend: split,
      restrictedTeams,
      approvalRequired: challenge.approvalRequired,
    });
    const game = gameById(current.games, challenge.game);
    const tx = makeEntryTx(
      `Match entry · ${game.shortName} · ${challenge.format}`,
      `vs ${creator.username} · ${roomCode}`,
      challenge.entryFee,
      split,
    );

    setDb((prev) => ({
      ...prev,
      challenges: prev.challenges.map((item) =>
        item.id === challengeId ? { ...item, status: 'accepted' } : item,
      ),
      matches: [match, ...prev.matches],
      wallet: payEntry(prev.wallet, split),
      transactions: [tx, ...prev.transactions],
    }));
    return { ok: true, matchId, split };
  }, [guardPaidAction]);

  const createCustomMatch = useCallback((input: CreateMatchInput): EntryResult => {
    const current = dbRef.current;
    const blocked = accountBlockReason(current);
    if (blocked) return { ok: false, reason: 'blocked', blocked };
    if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
    // Before creating a paid H2H match: IP + VPN check and state Paid H2H permission.
    if (!guardPaidAction('paid_h2h', null, 'create_h2h').allowed) return { ok: false, reason: 'geo' };
    if (
      input.platforms.length === 0 ||
      !input.game ||
      !input.format ||
      input.entryFee <= 0
    ) {
      return { ok: false, reason: 'invalid' };
    }
    const gameConfig = current.games.find((item) => item.id === input.game);
    if (!gameConfig || gameConfig.status !== 'active') return { ok: false, reason: 'unavailable' };
    const gamertagBlock = gamertagBlockReason(current.profile, gameConfig);
    if (gamertagBlock) return { ok: false, reason: 'blocked', blocked: gamertagBlock };
    const formatConfig = formatByName(current.h2hFormats, input.game, input.format);
    if (!formatConfig.isActive) return { ok: false, reason: 'invalid' };
    const allowedTiers = h2hFeeTiers(formatConfig.entryFeeTiers, formatConfig);
    if (allowedTiers.length > 0 && !allowedTiers.includes(input.entryFee)) {
      return { ok: false, reason: 'invalid' };
    }
    const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), input.entryFee, current.wallet);
    if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
    const preview = spendPreview(current.wallet, input.entryFee);
    if (!preview.ok) {
      return { ok: false, reason: 'insufficient' };
    }
    const split: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
    const matchId = uid('m');
    const roomCode = makeRoomCode();
    const platform: PlatformId = input.platforms.includes('Crossplay')
      ? 'Crossplay'
      : (input.platforms.find((item) => platformsCompatible(item, current.profile.platform)) ??
        input.platforms[0] ??
        gameConfig.platforms[0] ??
        'Crossplay');
    const restrictedTeams = sanitizeRestrictedTeams(gameConfig, formatConfig, input.restrictedTeams);
    const approvalRequired = Boolean(input.approvalRequired);
    const match = buildMatch({
      id: matchId,
      opponentId: null,
      isCustomOpen: true,
      game: input.game,
      platform,
      platforms: input.platforms,
      format: input.format,
      entryFee: input.entryFee,
      status: 'open',
      roomCode,
      settings: current.settings,
      formatConfig,
      rules: current.rules,
      spend: split,
      restrictedTeams,
      approvalRequired,
    });
    const challenge: Challenge = {
      id: `c_user_${matchId}`,
      creatorId: USER_ID,
      game: input.game,
      platforms: input.platforms,
      format: input.format,
      formatBadge: formatBadge(formatConfig),
      formatRules: formatRulePills(formatConfig),
      ...(restrictedTeams.length > 0 ? { restrictedTeams } : {}),
      approvalRequired,
      entryFee: input.entryFee,
      skillRestriction: input.skillRestriction as SkillRestriction,
      tiebreaker: officialTiebreaker(formatConfig),
      createdAt: Date.now(),
      status: 'open',
    };
    const game = gameById(current.games, input.game);
    const tx = makeEntryTx(
      `Custom match posted · ${game.shortName}`,
      `${input.format} · ${roomCode}`,
      input.entryFee,
      split,
    );

    setDb((prev) => ({
      ...prev,
      matches: [match, ...prev.matches],
      challenges: [challenge, ...prev.challenges],
      wallet: payEntry(prev.wallet, split),
      transactions: [tx, ...prev.transactions],
    }));
    return { ok: true, matchId, split };
  }, [guardPaidAction]);

  /**
   * 2v2 Match Creation Modal: creates the match in PENDING_TEAMMATE, deducts the
   * Captain's share (25% Split Entry or 50% Team Entry when covering), starts the
   * 15-minute invite timer and stores the locked prize split on the match record.
   */
  const createTeamMatch = useCallback(
    (input: CreateTeamMatchInput): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      if (
        !guardPaidAction('paid_h2h', null, input.intent === 'challenge' ? 'create_h2h' : 'accept_h2h')
          .allowed
      ) {
        return { ok: false, reason: 'geo' };
      }
      if (
        input.platforms.length === 0 ||
        !input.game ||
        !input.format ||
        !Number.isFinite(input.totalPot) ||
        input.totalPot <= 0
      ) {
        return { ok: false, reason: 'invalid', message: 'Choose a valid Total Prize Pool.' };
      }
      const gameConfig = current.games.find((item) => item.id === input.game);
      if (!gameConfig || gameConfig.status !== 'active') return { ok: false, reason: 'unavailable' };
      const gamertagBlock = gamertagBlockReason(current.profile, gameConfig);
      if (gamertagBlock) return { ok: false, reason: 'blocked', blocked: gamertagBlock };
      const formatConfig = formatByName(current.h2hFormats, input.game, input.format);
      if (!formatConfig.isActive || !isTeamFormat(formatConfig)) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This format is not an active 2v2 team format.',
        };
      }
      const tiers = h2hFeeTiers(formatConfig.entryFeeTiers, formatConfig);
      if (tiers.length > 0 && !tiers.includes(input.totalPot)) {
        return { ok: false, reason: 'invalid', message: 'Choose a Total Prize Pool from the available tiers.' };
      }
      const paymentMode =
        input.paymentMode === 'split_entry' || input.paymentMode === 'captain_covers'
          ? input.paymentMode
          : null;
      if (!paymentMode) {
        return { ok: false, reason: 'invalid', message: 'Choose a payment and prize split mode.' };
      }
      if (
        paymentMode === 'captain_covers' &&
        (!Number.isFinite(input.teammateSharePct) ||
          input.teammateSharePct < 0 ||
          input.teammateSharePct > 50)
      ) {
        return {
          ok: false,
          reason: 'invalid',
          message: 'Teammate Prize Share must be between 0% and 50%.',
        };
      }
      const math = teamPotMath(input.totalPot, current.settings);
      const payoutSplit = teamSplitForTeam(
        { paymentMode, teammateSharePct: input.teammateSharePct },
        math.netTeamWinnings,
      );
      const validation = validateTeammate(current, input.teammateUsername || input.teammateId, {
        game: input.game,
        paymentMode,
        playerShare: math.playerShare,
      });
      if (!validation.ok || !validation.player) {
        return {
          ok: false,
          reason: 'teammate',
          message: validation.message ?? 'Select an eligible teammate.',
        };
      }
      const teammate = validation.player;
      const captainDue = teamEntryDue(math, paymentMode);
      const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), captainDue, current.wallet);
      if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
      const preview = spendPreview(current.wallet, captainDue);
      if (!preview.ok) {
        return {
          ok: false,
          reason: 'insufficient',
          message: `Creating this 2v2 match needs ${money(captainDue)} from your wallet today.`,
        };
      }
      const captainSpend: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
      const now = Date.now();
      const matchId = uid('m');
      const roomCode = makeRoomCode();
      const platform: PlatformId = input.platforms.includes(input.platform)
        ? input.platform
        : input.platforms.includes('Crossplay')
          ? 'Crossplay'
          : (input.platforms[0] ?? 'Crossplay');
      const restrictedTeams = sanitizeRestrictedTeams(gameConfig, formatConfig, input.restrictedTeams);
      const intent = input.intent === 'challenge' ? 'challenge' : 'matchmaking';
      const team: TeamMatchDetails = {
        totalPot: math.totalPot,
        teamEntry: math.teamEntry,
        playerShare: math.playerShare,
        paymentMode,
        captainId: USER_ID,
        captainUsername: current.profile.username,
        teammateId: teammate.id,
        teammateUsername: teammate.username,
        teammateGamertag: validation.gamertag,
        teammateSharePct: payoutSplit.teammateSharePct,
        captainSharePct: payoutSplit.captainSharePct,
        teammateEntryCost: paymentMode === 'split_entry' ? math.playerShare : 0,
        captainEntryPaid: captainDue,
        captainSpend,
        teammateEntryPaid: 0,
        inviteStatus: 'pending',
        inviteSentAt: now,
        inviteExpiresAt: now + TEAM_INVITE_MS,
        acceptedAt: null,
        declinedAt: null,
        expiredAt: null,
        captainPayout: payoutSplit.captainPayout,
        teammatePayout: payoutSplit.teammatePayout,
        intent,
        skillRestriction: input.skillRestriction,
        opponentTeammateId: null,
        opponentTeammateUsername: null,
      };
      const match = buildMatch({
        id: matchId,
        opponentId: null,
        isCustomOpen: intent === 'challenge',
        game: input.game,
        platform,
        platforms: input.platforms,
        format: input.format,
        // Per-player entry share (25% of prize pool). The match prize pool is the Total Prize Pool.
        entryFee: math.playerShare,
        status: 'pending_teammate',
        roomCode,
        settings: current.settings,
        formatConfig,
        rules: current.rules,
        spend: captainSpend,
        restrictedTeams,
        approvalRequired: intent === 'challenge' ? Boolean(input.approvalRequired) : false,
        team,
      });
      const game = gameById(current.games, input.game);
      const payDescription =
        paymentMode === 'split_entry'
          ? `Split Entry — Captain paid ${money(captainDue)} (25% per-player share)`
          : `Captain Covers Team Entry — Captain paid ${money(captainDue)} (50% Team Entry)`;
      const tx = makeEntryTx(
        `2v2 team created · ${game.shortName}`,
        `${input.format} · Total Prize Pool ${money(math.totalPot)} · ${payDescription} · teammate ${teammate.username} invited (${TEAM_INVITE_MINS}-min timer) · ${roomCode}`,
        captainDue,
        captainSpend,
      );
      setDb((prev) => ({
        ...prev,
        matches: [match, ...prev.matches],
        wallet: payEntry(prev.wallet, captainSpend),
        transactions: [tx, ...prev.transactions],
      }));
      return { ok: true, matchId, split: captainSpend };
    },
    [guardPaidAction],
  );

  /** Teammate invite card: accept, verify gamertag + wallet, lock split, move to OPEN or ACTIVE. */
  const acceptTeammateInvite = useCallback(
    (matchId: string, options?: { acceptPayoutTerms?: boolean }): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked, message: blocked };
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      // Accepting activates a paid 2v2 match: same IP/VPN + state Paid H2H gate as 1v1 acceptance.
      const geoAccess = guardPaidAction('paid_h2h', null, 'accept_h2h');
      if (!geoAccess.allowed) {
        return {
          ok: false,
          reason: 'geo',
          message:
            geoAccess.message ||
            geoAccess.title ||
            'Location verification is required before accepting this paid 2v2 invite.',
        };
      }
      const match = current.matches.find((item) => item.id === matchId);
      if (
        !match ||
        match.status !== 'pending_teammate' ||
        !match.team ||
        match.team.inviteStatus !== 'pending'
      ) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This teammate invite is no longer pending.',
        };
      }
      const team = match.team;
      const now = Date.now();
      if (team.inviteExpiresAt <= now) {
        const outcome = cancelPendingTeamInvite(current, matchId, 'expired', now);
        if (outcome) {
          setDb(
            withPrivateSystemMessage(
              outcome.db,
              h2hRoomKey(matchId),
              `Teammate invite expired after ${TEAM_INVITE_MINS} minutes — match cancelled and Captain refunded ${money(outcome.refund)} (100%, $0 fee).`,
              now,
            ),
          );
          toast(
            `Teammate invite expired after ${TEAM_INVITE_MINS} minutes. Match cancelled — ${money(outcome.refund)} refunded 100% to the Captain's wallet.`,
            'info',
          );
        }
        return {
          ok: false,
          reason: 'unavailable',
          message: `This invite expired after ${TEAM_INVITE_MINS} minutes. The match was cancelled and the Captain was refunded 100%.`,
        };
      }
      if (team.paymentMode === 'captain_covers' && options?.acceptPayoutTerms !== true) {
        return {
          ok: false,
          reason: 'terms',
          message: `${team.teammateUsername} must review and accept the prize split terms before the invite can be accepted.`,
        };
      }
      const gameConfig = current.games.find((item) => item.id === match.game);
      if (!gameConfig || gameConfig.status !== 'active') {
        return { ok: false, reason: 'unavailable', message: 'This game is no longer available.' };
      }
      const teammate = findPlayer(team.teammateId);
      if (!teammate) {
        return { ok: false, reason: 'teammate', message: 'The invited teammate account no longer exists.' };
      }
      const validation = validateTeammate(current, teammate.username, {
        game: match.game,
        paymentMode: team.paymentMode,
        playerShare: team.playerShare,
        now,
      });
      if (!validation.ok) {
        return {
          ok: false,
          reason: 'teammate',
          message: validation.message ?? 'This teammate is not eligible to accept the invite.',
        };
      }
      if (!validation.gamertag) {
        const requirement = gamertagRequirement(gameConfig);
        return {
          ok: false,
          reason: 'gamertag',
          message: `${teammate.username} has not linked a ${requirement.label} for ${gameConfig.name}. The Accept button stays disabled until they link their gamer tag.`,
        };
      }
      let nextDb = current;
      let teammateEntryPaid = 0;
      if (team.paymentMode === 'split_entry') {
        const cost = round2(team.playerShare);
        // Owner emergency kill-switch: the accepting teammate pays the split share now.
        const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), cost, {
          playCredits: 0,
        });
        if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
        const wallet = teammateWalletInfo(current, teammate);
        if (wallet.balance < cost) {
          return {
            ok: false,
            reason: 'insufficient',
            message: `${teammate.username}'s wallet balance (${money(wallet.balance)}) cannot cover the ${money(cost)} Split Entry share.`,
          };
        }
        nextDb = applyTeammateWalletDelta(nextDb, teammate, -cost, now);
        teammateEntryPaid = cost;
      }
      // Lock the prize split percentages and exact dollar amounts on the match record.
      // Split Entry is always 50/50 of Net Team Prize after the platform fee.
      const payoutSplit = teamSplitForTeam(team, match.netPayout);
      const lockedTeam: TeamMatchDetails = {
        ...team,
        teammateGamertag: validation.gamertag,
        inviteStatus: 'accepted',
        acceptedAt: now,
        teammateEntryPaid,
        captainSharePct: payoutSplit.captainSharePct,
        teammateSharePct: payoutSplit.teammateSharePct,
        captainPayout: payoutSplit.captainPayout,
        teammatePayout: payoutSplit.teammatePayout,
        payoutTermsAcceptedAt: team.paymentMode === 'captain_covers' ? now : null,
      };
      const deadline = now + nextDb.rules.matchExpirationMins * 60_000;
      let updatedTeam: TeamMatchDetails = lockedTeam;
      let updatedMatch: UserMatch;
      let challengeRow: Challenge | null = null;
      if (team.intent === 'matchmaking') {
        const duo = pickOpponentDuo(nextDb, match, null, now);
        if (!duo) {
          return {
            ok: false,
            reason: 'unavailable',
            message: 'No opposing 2v2 duo is available right now. Try again shortly.',
          };
        }
        updatedTeam = {
          ...lockedTeam,
          opponentTeammateId: duo.mate.id,
          opponentTeammateUsername: duo.mate.username,
        };
        updatedMatch = {
          ...match,
          opponentId: duo.captain.id,
          status: 'in_progress',
          isCustomOpen: false,
          createdAt: now,
          matchDeadline: deadline,
          mutualCancel: null,
          team: updatedTeam,
        };
      } else {
        updatedMatch = {
          ...match,
          status: 'open',
          isCustomOpen: true,
          createdAt: now,
          matchDeadline: deadline,
          team: updatedTeam,
        };
        challengeRow = {
          id: `c_user_${matchId}`,
          creatorId: USER_ID,
          game: match.game,
          platforms: match.platforms,
          format: match.format,
          formatBadge: match.formatBadge ?? '',
          formatRules: match.formatRules ?? [],
          ...(match.restrictedTeams && match.restrictedTeams.length > 0
            ? { restrictedTeams: match.restrictedTeams }
            : {}),
          approvalRequired: Boolean(match.approvalRequired),
          // Display entry = per-player share; prize-pool math uses the Total Prize Pool.
          entryFee: team.playerShare,
          skillRestriction: (team.skillRestriction ?? 'all') as SkillRestriction,
          tiebreaker: match.tiebreaker,
          createdAt: now,
          status: 'open',
          teamTotalPot: team.totalPot,
          teamPlayerShare: team.playerShare,
          teammateId: team.teammateId,
          teammateUsername: team.teammateUsername,
          teamPaymentMode: team.paymentMode,
        };
      }
      nextDb = {
        ...nextDb,
        matches: nextDb.matches.map((item) => (item.id === matchId ? updatedMatch : item)),
        challenges: challengeRow ? [challengeRow, ...nextDb.challenges] : nextDb.challenges,
      };
      const entryNote =
        team.paymentMode === 'split_entry'
          ? `${money(teammateEntryPaid)} Split Entry share deducted from ${teammate.username}'s wallet. `
          : 'Covered by Captain — $0.00 entry cost today. ';
      const opponentName = updatedMatch.opponentId ? findPlayer(updatedMatch.opponentId)?.username : null;
      const statusNote =
        team.intent === 'matchmaking' && opponentName && updatedTeam.opponentTeammateUsername
          ? `Opposing duo ${opponentName} & ${updatedTeam.opponentTeammateUsername} matched — match is ACTIVE.`
          : 'Challenge is now OPEN in the Open Challenges feed.';
      const chatBody = `${teammate.username} accepted the 2v2 teammate invite. ${entryNote}Prize split locked: Captain ${payoutSplit.captainSharePct}% (${money(payoutSplit.captainPayout)}) / Teammate ${payoutSplit.teammateSharePct}% (${money(payoutSplit.teammatePayout)}) after the ${pctLabel(current.settings.h2hFeePct)} fee. ${statusNote}`;
      nextDb = withPrivateSystemMessage(nextDb, h2hRoomKey(matchId), chatBody, now);
      setDb(nextDb);
      toast(`${teammate.username} accepted the invite. ${entryNote}${statusNote}`, 'success');
      return { ok: true, matchId };
    },
    [toast, guardPaidAction],
  );

  /** Teammate invite card: decline → cancel match + 100% instant Captain refund. */
  const declineTeammateInvite = useCallback(
    (matchId: string): EntryResult => {
      const current = dbRef.current;
      const now = Date.now();
      const outcome = cancelPendingTeamInvite(current, matchId, 'declined', now);
      if (!outcome) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This teammate invite is no longer pending.',
        };
      }
      setDb(
        withPrivateSystemMessage(
          outcome.db,
          h2hRoomKey(matchId),
          `${outcome.team.teammateUsername} declined the 2v2 teammate invite — match cancelled and Captain refunded ${money(outcome.refund)} (100%, $0 fee).`,
          now,
        ),
      );
      toast(
        `Teammate invite declined. Match cancelled — ${money(outcome.refund)} refunded 100% to the Captain's original wallet buckets.`,
        'info',
      );
      return { ok: true, matchId };
    },
    [toast],
  );

  /** Captain cancels a pending teammate invite → cancel match + 100% instant refund. */
  const cancelTeamInvite = useCallback(
    (matchId: string): EntryResult => {
      const current = dbRef.current;
      const now = Date.now();
      const outcome = cancelPendingTeamInvite(current, matchId, 'cancelled', now);
      if (!outcome) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This teammate invite is no longer pending.',
        };
      }
      setDb(
        withPrivateSystemMessage(
          outcome.db,
          h2hRoomKey(matchId),
          `Captain cancelled the teammate invite to ${outcome.team.teammateUsername} — match cancelled and ${money(outcome.refund)} refunded 100% ($0 fee).`,
          now,
        ),
      );
      toast(
        `Invite cancelled. ${money(outcome.refund)} refunded 100% to your original wallet buckets.`,
        'info',
      );
      return { ok: true, matchId };
    },
    [toast],
  );

  /** Sandbox tool: jump the 15-minute invite timer to 00:00 → expire + 100% Captain refund. */
  const expireTeammateInviteNow = useCallback(
    (matchId: string): EntryResult => {
      const current = dbRef.current;
      const now = Date.now();
      const outcome = cancelPendingTeamInvite(current, matchId, 'expired', now);
      if (!outcome) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This teammate invite is no longer pending.',
        };
      }
      setDb(
        withPrivateSystemMessage(
          outcome.db,
          h2hRoomKey(matchId),
          `${TEAM_INVITE_MINS}-minute teammate invite timer reached 00:00 — match cancelled and Captain refunded ${money(outcome.refund)} (100%, $0 fee).`,
          now,
        ),
      );
      toast(
        `${TEAM_INVITE_MINS}-minute invite timer reached 00:00. Match cancelled — ${money(outcome.refund)} refunded 100% to the Captain's original wallet buckets.`,
        'info',
      );
      return { ok: true, matchId };
    },
    [toast],
  );

  const cancelOpenMatch = useCallback(
    (matchId: string) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'open') return;
      const game = gameById(current.games, match.game);
      const refund = round2(captainEscrowAmount(match));
      const spend = captainSpendOf(match);
      let teammateRefunded = 0;
      setDb((prev) => {
        const now = Date.now();
        const restored = match.team ? restoreTeammateEntry(prev, match, now) : { db: prev, amount: 0 };
        teammateRefunded = restored.amount;
        const detail = `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${match.team && restored.amount > 0 ? ` · teammate ${match.team.teammateUsername} share ${money(restored.amount)} returned` : ''}`;
        return {
          ...restored.db,
          matches: restored.db.matches.map((item) =>
            item.id === matchId
              ? {
                  ...item,
                  status: 'cancelled',
                  isCustomOpen: false,
                  ...(item.team
                    ? {
                        team: {
                          ...item.team,
                          refundedAmount: round2(refund + restored.amount),
                          refundedAt: now,
                        },
                      }
                    : {}),
                }
              : item,
          ),
          challenges: restored.db.challenges.map((item) =>
            item.id === `c_user_${matchId}` ? { ...item, status: 'closed' } : item,
          ),
          joinRequests: restored.db.joinRequests.map((req) =>
            req.challengeId === `c_user_${matchId}` && req.status === 'pending'
              ? { ...req, status: 'declined' as const, reason: 'Challenge cancelled by creator.', decidedAt: now }
              : req,
          ),
          // Restore the exact split: Play Credits back to Play Credits, cash back to cash.
          wallet: refundSplit(restored.db.wallet, refund, spend),
          transactions: [
            {
              id: uid('tx'),
              type: 'refund',
              title: 'Entry refund · Custom match',
              detail,
              amount: refund,
              status: 'Completed',
              createdAt: now,
              split: spend ?? undefined,
            },
            ...restored.db.transactions,
          ],
        };
      });
      toast(
        `Match cancelled. ${money(refund)} refunded to its original wallet buckets.${match.team?.teammateEntryPaid ? ` ${match.team.teammateUsername}'s ${money(match.team.teammateEntryPaid)} share was also returned.` : ''}`,
        'info',
      );
    },
    [toast],
  );

  const simulateOpponentAccept = useCallback(
    (matchId: string) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'open' || match.approvalRequired) return;
      const duo = match.team ? pickOpponentDuo(current, match) : null;
      if (match.team && !duo) {
        toast('No opposing 2v2 duo is available right now.', 'warn');
        return;
      }
      const candidates = [...MOCK_PLAYERS].sort(
        (a, b) => Math.abs(a.sr - current.profile.sr) - Math.abs(b.sr - current.profile.sr),
      );
      const opponent = duo ? duo.captain : (candidates[2] ?? candidates[0]);
      const opposingMate = duo ? duo.mate : null;
      const now = Date.now();
      setDb((prev) => ({
        ...prev,
        matches: prev.matches.map((item) =>
          item.id === matchId
            ? {
                ...item,
                opponentId: opponent.id,
                status: 'in_progress',
                isCustomOpen: false,
                createdAt: now,
                matchDeadline: now + prev.rules.matchExpirationMins * 60_000,
                mutualCancel: null,
                ...(item.team && opposingMate
                  ? {
                      team: {
                        ...item.team,
                        opponentTeammateId: opposingMate.id,
                        opponentTeammateUsername: opposingMate.username,
                      },
                    }
                  : {}),
              }
            : item,
        ),
        challenges: prev.challenges.map((item) =>
          item.id === `c_user_${matchId}` ? { ...item, status: 'accepted' } : item,
        ),
      }));
      toast(
        opposingMate
          ? `${opponent.username} & ${opposingMate.username} accepted your 2v2 challenge. Match room is live.`
          : `${opponent.username} accepted your challenge. Match room is live.`,
        'success',
      );
    },
    [toast],
  );

  /**
   * Approval-required open challenge (joiner side): send a join request.
   * The entry fee is NOT locked yet. In the sandbox the mock creator reviews
   * the Scouting Card and approves a moment later, which locks the entry fee
   * and opens the match room.
   */
  const requestChallengeJoin = useCallback(
    (challengeId: string): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      if (!guardPaidAction('paid_h2h', null, 'accept_h2h').allowed) return { ok: false, reason: 'geo' };
      const challenge = current.challenges.find(
        (item) => item.id === challengeId && item.status === 'open',
      );
      if (!challenge) return { ok: false, reason: 'unavailable' };
      if (challenge.creatorId === USER_ID) return { ok: false, reason: 'own' };
      const joinGame = current.games.find((item) => item.id === challenge.game);
      if (!joinGame) return { ok: false, reason: 'unavailable' };
      const gamertagBlock = gamertagBlockReason(current.profile, joinGame);
      if (gamertagBlock) return { ok: false, reason: 'blocked', blocked: gamertagBlock };
      const creator = findPlayer(challenge.creatorId);
      if (!creator) return { ok: false, reason: 'unavailable' };
      if (
        challenge.skillRestriction === 'similar' &&
        Math.abs(creator.sr - current.profile.sr) > SIMILAR_SKILL_RANGE
      ) {
        return { ok: false, reason: 'skill' };
      }
      const alreadyPending = current.joinRequests.some(
        (req) =>
          req.challengeId === challengeId &&
          req.requesterId === USER_ID &&
          req.status === 'pending',
      );
      if (alreadyPending) return { ok: false, reason: 'unavailable' };
      const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), challenge.entryFee, current.wallet);
      if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
      const preview = spendPreview(current.wallet, challenge.entryFee);
      if (!preview.ok) return { ok: false, reason: 'insufficient' };

      const requestId = uid('jr');
      const request: JoinRequest = {
        id: requestId,
        challengeId,
        matchId: null,
        requesterId: USER_ID,
        creatorId: creator.id,
        status: 'pending',
        createdAt: Date.now(),
      };
      setDb((prev) => ({ ...prev, joinRequests: [request, ...prev.joinRequests] }));
      toast(
        `Join request sent to ${creator.username}. Your ${money(challenge.entryFee)} entry fee stays unlocked until they approve.`,
        'info',
      );

      // Sandbox: the mock creator inspects the Scouting Card and decides in a moment.
      window.setTimeout(() => {
        const live = dbRef.current;
        const pending = live.joinRequests.find((req) => req.id === requestId);
        if (!pending || pending.status !== 'pending') return;
        const ch = live.challenges.find((item) => item.id === challengeId);
        if (!ch || ch.status !== 'open') {
          setDb((prev) => ({
            ...prev,
            joinRequests: prev.joinRequests.map((req) =>
              req.id === requestId
                ? { ...req, status: 'declined' as const, reason: 'Challenge is no longer open.', decidedAt: Date.now() }
                : req,
            ),
          }));
          return;
        }
        const creatorPlayer = findPlayer(ch.creatorId);
        if (!creatorPlayer) return;
        const walletPreview = spendPreview(live.wallet, ch.entryFee);
        if (!walletPreview.ok) {
          setDb((prev) => ({
            ...prev,
            joinRequests: prev.joinRequests.map((req) =>
              req.id === requestId
                ? {
                    ...req,
                    status: 'declined' as const,
                    reason: 'Insufficient wallet balance when the creator approved.',
                    decidedAt: Date.now(),
                  }
                : req,
            ),
          }));
          toast(
            `${creatorPlayer.username} approved your request, but your balance could not cover ${money(ch.entryFee)}. Request declined.`,
            'warn',
          );
          return;
        }
        const split: SpendSplit = {
          unplayedDeposit: walletPreview.unplayedDeposit,
          playCredits: walletPreview.playCredits,
          cash: walletPreview.cash,
        };
        const now = Date.now();
        const matchId = uid('m');
        const roomCode = makeRoomCode();
        const formatConfig = formatByName(live.h2hFormats, ch.game, ch.format);
        const gameConfig = live.games.find((item) => item.id === ch.game);
        const platform: PlatformId = ch.platforms.includes('Crossplay')
          ? 'Crossplay'
          : (ch.platforms.find((item) => platformsCompatible(item, live.profile.platform)) ??
            ch.platforms[0] ??
            creatorPlayer.platform);
        const restrictedTeams = gameConfig
          ? sanitizeRestrictedTeams(gameConfig, formatConfig, ch.restrictedTeams)
          : ch.restrictedTeams ?? [];
        const match = buildMatch({
          id: matchId,
          opponentId: creatorPlayer.id,
          isCustomOpen: false,
          challengeId: ch.id,
          game: ch.game,
          platform,
          platforms: ch.platforms,
          format: ch.format,
          entryFee: ch.entryFee,
          status: 'in_progress',
          roomCode,
          settings: live.settings,
          formatConfig,
          rules: live.rules,
          spend: split,
          restrictedTeams,
          approvalRequired: ch.approvalRequired,
        });
        const game = gameById(live.games, ch.game);
        const tx = makeEntryTx(
          `Match entry · ${game.shortName} · ${ch.format}`,
          `vs ${creatorPlayer.username} · ${roomCode}`,
          ch.entryFee,
          split,
        );
        setDb((prev) => ({
          ...prev,
          joinRequests: prev.joinRequests.map((req) =>
            req.id === requestId
              ? { ...req, status: 'approved' as const, matchId, decidedAt: now }
              : req,
          ),
          challenges: prev.challenges.map((item) =>
            item.id === ch.id ? { ...item, status: 'accepted' as const } : item,
          ),
          matches: [match, ...prev.matches],
          wallet: payEntry(prev.wallet, split),
          transactions: [tx, ...prev.transactions],
        }));
        toast(
          `${creatorPlayer.username} approved your join request. ${money(ch.entryFee)} entry locked — match room is live.`,
          'success',
        );
      }, 2200);

      return { ok: true, pending: true, requestId };
    },
    [guardPaidAction, toast],
  );

  /** Approval-required open challenge (creator side): sandbox opponent requests to join. */
  const simulateOpponentJoinRequest = useCallback(
    (matchId: string) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'open' || !match.approvalRequired) return;
      const existing = current.joinRequests.find(
        (req) => req.matchId === matchId && req.status === 'pending',
      );
      if (existing) {
        toast('A join request is already waiting for your decision.', 'info');
        return;
      }
      const bySkill = [...MOCK_PLAYERS].sort(
        (a, b) => Math.abs(a.sr - current.profile.sr) - Math.abs(b.sr - current.profile.sr),
      );
      const compatible = bySkill.filter((player) => platformsCompatible(player.platform, match.platform));
      const duo = match.team ? pickOpponentDuo(current, match) : null;
      if (match.team && !duo) {
        toast('No opposing 2v2 duo is available right now.', 'warn');
        return;
      }
      const opponent = duo ? duo.captain : (compatible[2] ?? compatible[0] ?? bySkill[2] ?? bySkill[0]);
      const request: JoinRequest = {
        id: uid('jr'),
        challengeId: `c_user_${matchId}`,
        matchId,
        requesterId: opponent.id,
        creatorId: USER_ID,
        status: 'pending',
        createdAt: Date.now(),
      };
      setDb((prev) => ({ ...prev, joinRequests: [request, ...prev.joinRequests] }));
      toast(
        duo
          ? `${opponent.username} & ${duo.mate.username} (duo) requested to join your 2v2 open challenge. Review their Scouting Card, then approve or decline.`
          : `${opponent.username} requested to join your open challenge. Review their Scouting Card, then approve or decline.`,
        'info',
      );
    },
    [toast],
  );

  /** Approval-required open challenge (creator side): approve the joiner and lock entry fees. */
  const approveJoinRequest = useCallback(
    (requestId: string) => {
      const current = dbRef.current;
      const request = current.joinRequests.find((req) => req.id === requestId);
      if (!request || request.status !== 'pending' || request.creatorId !== USER_ID || !request.matchId) return;
      const match = current.matches.find((item) => item.id === request.matchId);
      if (!match || match.status !== 'open') return;
      const matchGame = current.games.find((item) => item.id === match.game);
      if (!matchGame) return;
      const gamertagBlock = gamertagBlockReason(current.profile, matchGame);
      if (gamertagBlock) {
        toast(gamertagBlock, 'warn');
        return;
      }
      const opponent = findPlayer(request.requesterId);
      if (!opponent) return;
      const duo = match.team ? pickOpponentDuo(current, match, opponent.id) : null;
      if (match.team && !duo) {
        toast('No opposing 2v2 duo is available right now.', 'warn');
        return;
      }
      const opposingMate = duo ? duo.mate : null;
      const now = Date.now();
      setDb((prev) => ({
        ...prev,
        joinRequests: prev.joinRequests.map((req) =>
          req.id === requestId ? { ...req, status: 'approved' as const, decidedAt: now } : req,
        ),
        matches: prev.matches.map((item) =>
          item.id === match.id
            ? {
                ...item,
                opponentId: opponent.id,
                status: 'in_progress' as const,
                isCustomOpen: false,
                createdAt: now,
                matchDeadline: now + prev.rules.matchExpirationMins * 60_000,
                mutualCancel: null,
                ...(item.team && opposingMate
                  ? {
                      team: {
                        ...item.team,
                        opponentTeammateId: opposingMate.id,
                        opponentTeammateUsername: opposingMate.username,
                      },
                    }
                  : {}),
              }
            : item,
        ),
        challenges: prev.challenges.map((item) =>
          item.id === `c_user_${match.id}` ? { ...item, status: 'accepted' as const } : item,
        ),
      }));
      toast(
        opposingMate
          ? `Approved ${opponent.username} & ${opposingMate.username}. Entry fees are locked — your 2v2 match room is live.`
          : `Approved ${opponent.username}. Entry fees are locked — your match room is live.`,
        'success',
      );
    },
    [toast],
  );

  /** Approval-required open challenge (creator side): decline the joiner; challenge stays open. */
  const declineJoinRequest = useCallback(
    (requestId: string) => {
      const current = dbRef.current;
      const request = current.joinRequests.find((req) => req.id === requestId);
      if (!request || request.status !== 'pending' || request.creatorId !== USER_ID) return;
      const opponent = findPlayer(request.requesterId);
      setDb((prev) => ({
        ...prev,
        joinRequests: prev.joinRequests.map((req) =>
          req.id === requestId
            ? { ...req, status: 'declined' as const, reason: 'Declined by creator.', decidedAt: Date.now() }
            : req,
        ),
      }));
      toast(`Declined ${opponent?.username ?? 'the join request'}. Your challenge stays open.`, 'info');
    },
    [toast],
  );

  const submitScore = useCallback(
    (matchId: string, myScore: number, oppScore: number): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      const match = current.matches.find((item) => item.id === matchId);
      const awaitingOpponentReport =
        match?.status === 'awaiting_confirmation' && match.reportSubmittedBy === 'opponent';
      if (!match || (match.status !== 'in_progress' && !awaitingOpponentReport)) {
        return { ok: false, reason: 'unavailable' };
      }
      if (
        !Number.isInteger(myScore) ||
        !Number.isInteger(oppScore) ||
        myScore < 0 ||
        oppScore < 0
      ) {
        return { ok: false, reason: 'invalid' };
      }
      const now = Date.now();
      const tied = myScore === oppScore;
      const sportsTie = tied && isSportsGame(match.game);
      // Ties: sports games record the tie and redo the match; Highest Damage games record the tied
      // score and then ask both players to submit their damage. Other formats need the resolved score.
      const damageTie = tied && !sportsTie && match.tiebreaker === 'Highest Damage';
      if (tied && !sportsTie && !damageTie) return { ok: false, reason: 'invalid' };

      // Player B path: the opponent already reported. An exact same score settles
      // instantly; a different score is a conflict (the UI opens the Dispute Evidence Modal).
      if (match.status === 'awaiting_confirmation') {
        // A report whose fallback window already closed is finalizing by auto-confirm.
        if (match.confirmationDeadline !== null && match.confirmationDeadline <= now) {
          return { ok: false, reason: 'unavailable' };
        }
        const reportedMine = match.myScore ?? null;
        const reportedOpp = match.oppScore ?? null;
        if (myScore === reportedMine && oppScore === reportedOpp) {
          if (sportsTie) {
            // Sports game: both players agree on a tied score → record the tie and reopen the match for the redo.
            const tieRedo = {
              reportedBy: 'both' as const,
              myScore,
              oppScore,
              times: (match.tieRedo?.times ?? 0) + 1,
              at: now,
            };
            setDb(
              withPrivateSystemMessage(
                {
                  ...current,
                  matches: current.matches.map((item) =>
                    item.id === matchId
                      ? {
                          ...item,
                          status: 'in_progress' as const,
                          myScore: null,
                          oppScore: null,
                          reportSubmittedBy: null,
                          reportSubmittedAt: null,
                          confirmationDeadline: null,
                          disputeDeadline: null,
                          tieRedo,
                          matchDeadline: Math.max(item.matchDeadline, now + current.rules.matchExpirationMins * 60_000),
                        }
                      : item,
                  ),
                },
                h2hRoomKey(matchId),
                `Both players reported a tied score ${myScore}–${oppScore}. Games cannot end in a tie — redo the match, then submit the new final score.`,
                now,
              ),
            );
            toast(`Tied score ${myScore}–${oppScore} recorded. Redo the match, then submit the new final score.`, 'info');
            return { ok: true, tie: true };
          }
          if (damageTie) {
            // Highest Damage tie agreed by both players: record the tied score, then ask for the damage.
            const tiebreak = {
              myScore,
              oppScore,
              reportedBy: 'both' as const,
              at: now,
              myDamage: null,
              oppDamage: null,
            };
            setDb(
              withPrivateSystemMessage(
                {
                  ...current,
                  matches: current.matches.map((item) =>
                    item.id === matchId
                      ? {
                          ...item,
                          status: 'in_progress' as const,
                          myScore: null,
                          oppScore: null,
                          reportSubmittedBy: null,
                          reportSubmittedAt: null,
                          confirmationDeadline: null,
                          disputeDeadline: null,
                          tiebreak,
                          matchDeadline: Math.max(item.matchDeadline, now + current.rules.matchExpirationMins * 60_000),
                        }
                      : item,
                  ),
                },
                h2hRoomKey(matchId),
                `Both players reported a tied score ${myScore}–${oppScore}. Submit the damage for both players — highest damage wins.`,
                now,
              ),
            );
            toast(`Tied score ${myScore}–${oppScore}. Submit the damage — highest damage wins.`, 'info');
            return { ok: true, tiebreak: true };
          }
          const result: 'win' | 'loss' = myScore > oppScore ? 'win' : 'loss';
          const cashback = matchCashback(current, match);
          const settled = finalizeMatch(current, matchId, result, 'matching_score');
          setDb(
            withPrivateSystemMessage(
              settled.db,
              h2hRoomKey(matchId),
              `Matching score submitted ${myScore}–${oppScore} — match completed.`,
              now,
            ),
          );
          const opponentName = findPlayer(match.opponentId)?.username ?? 'Opponent';
          const cashbackNote =
            cashback > 0
              ? ` + ${money(cashback)} VIP cashback to ${bucketLabel(current.monetization.cashbackBucket)}.`
              : '';
          toast(
            result === 'win'
              ? match.team
                ? `Matching score submitted. Funds released instantly — ${winPayoutNote(match)}.${cashbackNote}`
                : `Matching score submitted. Funds released instantly — ${money(match.netPayout)} added to Available Cash.${cashbackNote}`
              : `Matching score submitted. ${opponentName} wins — score settled instantly. Your Skill Rating has been updated.${cashbackNote}`,
            result === 'win' ? 'success' : 'info',
          );
          toastAffiliateCredits(settled.affiliateCredits);
          toastCreatorCredits(settled.creatorCredits);
          return { ok: true, instant: true, result, cashback };
        }
        // Conflict: the second player has responded, so pause the silent-opponent
        // fallback timer while the 10-minute Dispute Evidence Modal collects evidence.
        // Conflicting / duplicate score submission: pause the fallback timer and
        // automatically open (or reuse) the internal staff-only dispute card + case.
        const roomKey = h2hRoomKey(matchId);
        const conflictReason = `Conflicting score submission: ${current.profile.username} reported ${myScore}–${oppScore} while the previously reported score was ${match.myScore ?? '—'}–${match.oppScore ?? '—'}.`;
        setDb((prev) => {
          const updated: AppDatabase = {
            ...prev,
            matches: prev.matches.map((item) =>
              item.id === matchId ? { ...item, confirmationDeadline: null } : item,
            ),
          };
          const withMessage =
            match.confirmationDeadline !== null
              ? withPrivateSystemMessage(
                  updated,
                  roomKey,
                  `${current.profile.username} reported a different score ${myScore}–${oppScore} — score conflict.`,
                  now,
                )
              : updated;
          return ensureStaffDisputeCaseForRoom(withMessage, {
            roomKey,
            source: 'score_conflict',
            conflictReason,
            actor: { id: current.profile.id, name: current.profile.username },
            now,
          }).db;
        });
        return { ok: false, reason: 'conflict' };
      }

      if (match.matchDeadline <= now) return { ok: false, reason: 'unavailable' };
      if (sportsTie) {
        // Sports game: a tied score never settles the match. Record the tie and reopen a full match window for the redo.
        const tieRedo = {
          reportedBy: 'me' as const,
          myScore,
          oppScore,
          times: (match.tieRedo?.times ?? 0) + 1,
          at: now,
        };
        setDb(
          withPrivateSystemMessage(
            {
              ...current,
              matches: current.matches.map((item) =>
                item.id === matchId
                  ? {
                      ...item,
                      tieRedo,
                      matchDeadline: Math.max(item.matchDeadline, now + current.rules.matchExpirationMins * 60_000),
                    }
                  : item,
              ),
            },
            h2hRoomKey(matchId),
            `${current.profile.username} reported a tied score ${myScore}–${oppScore}. Games cannot end in a tie — redo the match, then submit the new final score.`,
            now,
          ),
        );
        toast(`Tied score ${myScore}–${oppScore} recorded. Redo the match, then submit the new final score.`, 'info');
        return { ok: true, tie: true };
      }
      if (damageTie) {
        // Highest Damage tie: accept the tied score, then ask both players to submit their damage.
        const tiebreak = {
          myScore,
          oppScore,
          reportedBy: 'me' as const,
          at: now,
          myDamage: null,
          oppDamage: null,
        };
        setDb(
          withPrivateSystemMessage(
            {
              ...current,
              matches: current.matches.map((item) =>
                item.id === matchId
                  ? {
                      ...item,
                      tiebreak,
                      myScore: null,
                      oppScore: null,
                      tieRedo: null,
                      matchDeadline: Math.max(item.matchDeadline, now + current.rules.matchExpirationMins * 60_000),
                    }
                  : item,
              ),
            },
            h2hRoomKey(matchId),
            `Tied score ${myScore}–${oppScore} reported. Submit the damage for both players — highest damage wins.`,
            now,
          ),
        );
        toast(`Tied score ${myScore}–${oppScore}. Submit the damage — highest damage wins.`, 'info');
        return { ok: true, tiebreak: true };
      }
      setDb((prev) => {
        const updated: AppDatabase = {
          ...prev,
          matches: prev.matches.map((item) =>
            item.id === matchId
              ? {
                  ...item,
                  myScore,
                  oppScore,
                  status: 'awaiting_confirmation',
                  reportSubmittedBy: 'me',
                  reportSubmittedAt: now,
                  confirmationDeadline: now + current.rules.scoreConfirmMins * 60_000,
                  disputeDeadline: now + current.rules.disputeEvidenceMins * 60_000,
                }
              : item,
          ),
        };
        return withPrivateSystemMessage(
          updated,
          h2hRoomKey(matchId),
          `${current.profile.username} submitted score ${myScore}–${oppScore}.`,
          now,
        );
      });
      return { ok: true };
    },
    [toast, toastAffiliateCredits, toastCreatorCredits],
  );

  const submitTiebreakDamage = useCallback(
    (matchId: string, myDamage: number, oppDamage: number): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.tiebreaker !== 'Highest Damage') return { ok: false, reason: 'unavailable' };
      const now = Date.now();
      // Pending damage tiebreak: recorded on the match, or a tied report from the opponent waiting in confirmation.
      const pending =
        match.status === 'in_progress' && match.tiebreak && match.tiebreak.myDamage == null
          ? { ...match.tiebreak }
          : match.status === 'awaiting_confirmation' && (match.myScore ?? 0) === (match.oppScore ?? 0)
            ? {
                myScore: match.myScore ?? 0,
                oppScore: match.oppScore ?? 0,
                reportedBy: match.reportSubmittedBy ?? ('opponent' as const),
                at: match.reportSubmittedAt ?? now,
              }
            : null;
      if (!pending) return { ok: false, reason: 'unavailable' };
      if (match.status === 'in_progress' && match.matchDeadline <= now) return { ok: false, reason: 'unavailable' };
      if (!Number.isInteger(myDamage) || !Number.isInteger(oppDamage) || myDamage < 0 || oppDamage < 0) {
        return { ok: false, reason: 'invalid', message: 'Enter whole-number damage for both players.' };
      }
      if (myDamage === oppDamage) {
        return {
          ok: false,
          reason: 'invalid',
          message: 'Damage is also tied. A winner must be decided — check the scoreboard or open a dispute.',
        };
      }
      const result: 'win' | 'loss' = myDamage > oppDamage ? 'win' : 'loss';
      const cashback = matchCashback(current, match);
      // Store the tied score and both damage values, then settle the match with the higher damage as the winner.
      const withTiebreak: AppDatabase = {
        ...current,
        matches: current.matches.map((item) =>
          item.id === matchId
            ? {
                ...item,
                myScore: pending.myScore,
                oppScore: pending.oppScore,
                tiebreak: {
                  myScore: pending.myScore,
                  oppScore: pending.oppScore,
                  reportedBy: pending.reportedBy,
                  at: pending.at,
                  myDamage,
                  oppDamage,
                  resolvedAt: now,
                },
              }
            : item,
        ),
      };
      const settled = finalizeMatch(withTiebreak, matchId, result, 'tiebreak');
      const opponentName = findPlayer(match.opponentId)?.username ?? 'Opponent';
      const winnerName = result === 'win' ? current.profile.username : opponentName;
      setDb(
        withPrivateSystemMessage(
          settled.db,
          h2hRoomKey(matchId),
          `Tied ${pending.myScore}–${pending.oppScore}. Highest Damage tiebreaker: ${current.profile.username} ${myDamage} – ${opponentName} ${oppDamage}. ${winnerName} wins the match.`,
          now,
        ),
      );
      const cashbackNote =
        cashback > 0
          ? ` + ${money(cashback)} VIP cashback to ${bucketLabel(current.monetization.cashbackBucket)}.`
          : '';
      if (result === 'win') {
        toast(
          match.team
            ? `Tiebreaker won by Highest Damage (${myDamage}–${oppDamage}). ${winPayoutNote(match)}.${cashbackNote}`
            : `Tiebreaker won by Highest Damage (${myDamage}–${oppDamage}). ${money(match.netPayout)} added to Available Cash.${cashbackNote}`,
          'success',
        );
      } else {
        toast(
          `Highest Damage tiebreaker: ${opponentName} ${oppDamage}–${myDamage}. Your Skill Rating has been updated.${cashbackNote}`,
          'info',
        );
      }
      toastAffiliateCredits(settled.affiliateCredits);
      toastCreatorCredits(settled.creatorCredits);
      return { ok: true, result, cashback };
    },
    [toast, toastAffiliateCredits, toastCreatorCredits],
  );

  const confirmScore = useCallback(
    (matchId: string) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (
        !match ||
        match.status !== 'awaiting_confirmation' ||
        match.reportSubmittedBy !== 'opponent'
      ) {
        return { ok: false };
      }
      // A tied score is replayed, never confirmed as a result.
      if ((match.myScore ?? 0) === (match.oppScore ?? 0)) return { ok: false };
      const result: 'win' | 'loss' = (match.myScore ?? 0) > (match.oppScore ?? 0) ? 'win' : 'loss';
      const cashback = matchCashback(current, match);
      const settled = finalizeMatch(current, matchId, result, 'confirm');
      setDb(
        withPrivateSystemMessage(
          settled.db,
          h2hRoomKey(matchId),
          `${current.profile.username} confirmed the score — match completed.`,
          Date.now(),
        ),
      );
      const cashbackNote =
        cashback > 0
          ? ` + ${money(cashback)} VIP cashback to ${bucketLabel(current.monetization.cashbackBucket)}.`
          : '';
      if (result === 'win') {
        toast(
          match.team
            ? `Score confirmed. ${winPayoutNote(match)}.${cashbackNote}`
            : `Score confirmed. ${money(match.netPayout)} released instantly to Available Cash.${cashbackNote}`,
          'success',
        );
      } else {
        toast(
          `Score confirmed. Your Skill Rating has been updated.${cashbackNote}`,
          'info',
        );
      }
      toastAffiliateCredits(settled.affiliateCredits);
      toastCreatorCredits(settled.creatorCredits);
      return { ok: true, result };
    },
    [toast, toastAffiliateCredits, toastCreatorCredits],
  );

  const simulateOpponentConfirm = useCallback(
    (matchId: string) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (
        !match ||
        match.status !== 'awaiting_confirmation' ||
        match.reportSubmittedBy !== 'me'
      ) {
        return { ok: false };
      }
      // A tied score is replayed, never confirmed as a result.
      if ((match.myScore ?? 0) === (match.oppScore ?? 0)) return { ok: false };
      const result: 'win' | 'loss' = (match.myScore ?? 0) > (match.oppScore ?? 0) ? 'win' : 'loss';
      const cashback = matchCashback(current, match);
      const settled = finalizeMatch(current, matchId, result, 'sandbox');
      setDb(
        withPrivateSystemMessage(
          settled.db,
          h2hRoomKey(matchId),
          'Opponent confirmed the score — match completed.',
          Date.now(),
        ),
      );
      const cashbackNote =
        cashback > 0
          ? ` + ${money(cashback)} VIP cashback to ${bucketLabel(current.monetization.cashbackBucket)}.`
          : '';
      if (result === 'win') {
        toast(
          match.team
            ? `Opponent confirmed (instant release). ${winPayoutNote(match)}.${cashbackNote}`
            : `Opponent confirmed (instant release). ${money(match.netPayout)} added to Available Cash.${cashbackNote}`,
          'success',
        );
      } else {
        toast(
          `Opponent confirmed (instant release). Your Skill Rating has been updated.${cashbackNote}`,
          'info',
        );
      }
      toastAffiliateCredits(settled.affiliateCredits);
      toastCreatorCredits(settled.creatorCredits);
      return { ok: true, result };
    },
    [toast, toastAffiliateCredits, toastCreatorCredits],
  );

  // Deadline settlement lives at provider level. The countdown is ONLY a fallback
  // for a silent opponent: mutual confirmation / matching scores already settle in
  // the action handlers above, and reaching 00:00 here auto-confirms the report.
  useEffect(() => {
    const settleDueMatches = () => {
      const now = Date.now();
      const current = dbRef.current;
      let nextDb = current;
      const affiliateCredits: AffiliateCreditNotice[] = [];
      const creatorCredits: CreatorCreditNotice[] = [];
      const due = current.matches.filter(
        (item) =>
          item.status === 'awaiting_confirmation' &&
          (item.myScore ?? 0) !== (item.oppScore ?? 0) &&
          item.confirmationDeadline !== null &&
          item.confirmationDeadline <= now,
      );
      due.forEach((item) => {
        const result: 'win' | 'loss' =
          (item.myScore ?? 0) > (item.oppScore ?? 0) ? 'win' : 'loss';
        const cashback = matchCashback(current, item);
        const settled = finalizeMatch(nextDb, item.id, result, 'auto');
        nextDb = withPrivateSystemMessage(
          settled.db,
          h2hRoomKey(item.id),
          'Score auto-confirmed at 00:00 — match completed.',
          now,
        );
        affiliateCredits.push(...settled.affiliateCredits);
        creatorCredits.push(...settled.creatorCredits);
        const cashbackNote =
          cashback > 0
            ? ` + ${money(cashback)} VIP cashback to ${bucketLabel(current.monetization.cashbackBucket)}.`
            : '';
        toast(
          result === 'win'
            ? item.team
              ? `No response before 00:00. Score auto-confirmed and ${winPayoutNote(item)}.${cashbackNote}`
              : `No response before 00:00. Score auto-confirmed and ${money(item.netPayout)} added to Available Cash.${cashbackNote}`
            : `No response before 00:00. Score auto-confirmed and your Skill Rating updated.${cashbackNote}`,
          result === 'win' ? 'success' : 'info',
        );
      });

      // Exact expiration rule: when the countdown reaches 00:00:00 with NO
      // score submitted, mark the match `expired` and refund 100% of the entry
      // to its original wallet buckets ($0 fee, no SR penalty). Matches with a
      // score on file are awaiting confirmation and are never expired here.
      const expiredDue = current.matches.filter(
        (item) =>
          item.status === 'in_progress' &&
          item.myScore === null &&
          item.oppScore === null &&
          item.reportSubmittedBy === null &&
          item.matchDeadline <= now,
      );
      expiredDue.forEach((item) => {
        const outcome = expireUnplayedMatch(nextDb, item.id, now);
        if (!outcome.expired) return;
        nextDb = outcome.db;
        const refundNote =
          outcome.refund > 0
            ? `${money(outcome.refund)} refunded 100% to your original wallet buckets (Play Credits ${money(outcome.playCredits)} + Available Cash ${money(outcome.cash)}). $0 platform fee · no SR penalty.`
            : 'No entry fee to refund. $0 platform fee · no SR penalty.';
        const teammateNote =
          item.team && item.team.teammateEntryPaid > 0
            ? ` ${item.team.teammateUsername}'s Split Entry share ${money(item.team.teammateEntryPaid)} was also returned to their wallet.`
            : '';
        toast(
          `Match timer reached 00:00:00 with no score reported. Match expired — ${refundNote}${teammateNote}`,
          'info',
        );
      });

      // PENDING_TEAMMATE 15-minute invite timer: decline or expiry cancels the
      // match automatically and refunds 100% of the Captain's escrowed funds.
      const expiredInvites = nextDb.matches.filter(
        (item) =>
          item.status === 'pending_teammate' &&
          item.team?.inviteStatus === 'pending' &&
          item.team.inviteExpiresAt <= now,
      );
      expiredInvites.forEach((item) => {
        const outcome = cancelPendingTeamInvite(nextDb, item.id, 'expired', now);
        if (!outcome) return;
        nextDb = withPrivateSystemMessage(
          outcome.db,
          h2hRoomKey(item.id),
          `${TEAM_INVITE_MINS}-minute teammate invite to ${outcome.team.teammateUsername} expired with no response — match cancelled and Captain refunded ${money(outcome.refund)} (100%, $0 fee).`,
          now,
        );
        toast(
          `Teammate invite to ${outcome.team.teammateUsername} expired after ${TEAM_INVITE_MINS} minutes. Match cancelled — ${money(outcome.refund)} refunded 100% to your original wallet buckets.`,
          'info',
        );
      });
      if (nextDb !== current) setDb(nextDb);
      toastAffiliateCredits(affiliateCredits);
      toastCreatorCredits(creatorCredits);
    };
    settleDueMatches();
    const timer = window.setInterval(settleDueMatches, 4000);
    return () => window.clearInterval(timer);
  }, [toast, toastAffiliateCredits, toastCreatorCredits]);

  // Best-effort RunPod wake for tournament launch / Round 1. The 3-minute cooldown
  // stops the 3-second tick from repeating a prewarm ping and stops the launch ping
  // from repeating a prewarm that already fired 1-2 minutes earlier. Manual launch
  // (force) always pings so a fresh bracket gets a fresh 10-minute idle grace window.
  const pingTournamentAiWorker = useCallback((tournamentId: string, force = false) => {
    if (!tournamentId) return;
    const now = Date.now();
    const last = tournamentWakePingsRef.current.get(tournamentId) ?? 0;
    if (!force && now - last < 180_000) return;
    tournamentWakePingsRef.current.set(tournamentId, now);
    void notifyAiWorkerAwake('tournament', { tournamentId });
  }, []);

  // Mirror Staff Console-created tournament schedules to the backend prewarm cron.
  // The coordinator filters seed events, renews the 2-minute heartbeat every 30
  // seconds, syncs terminal rows once, and retries failed syncs on the next tick.
  const syncTournamentSchedule = useCallback((tournament: TournamentScheduleSource) => {
    if (!tournamentScheduleMirrorRef.current) {
      tournamentScheduleMirrorRef.current = createTournamentScheduleMirror({ sync: syncTournamentWakeSchedule });
    }
    tournamentScheduleMirrorRef.current.sync(tournament);
  }, []);

  // Tournament engine tick: instant mutual-score settlement, 10-minute silent-opponent
  // auto-confirm fallback, asynchronous bracket advancement, and automatic reward release.
  const runTournamentTick = useCallback(() => {
    const now = Date.now();
    const beforeTick = dbRef.current;
    // Round 1 prewarm: ping up to 2 minutes before a scheduled tournament starts
    // (minimum 2 entrants). A launch that follows uses the cooldown to avoid a
    // duplicate ping when prewarm already fired.
    for (const tournament of beforeTick.tournaments) {
      syncTournamentSchedule(tournament);
      if ((tournament.status ?? 'scheduled') !== 'scheduled') continue;
      if (tournament.registeredPlayers.length < 2) continue;
      const untilStart = tournament.startsAt - now;
      if (untilStart > 0 && untilStart <= 120_000) pingTournamentAiWorker(tournament.id);
    }
    const result = tickTournaments(beforeTick, now);
    for (const event of result.events) {
      if (event.type === 'tournament_auto_started') {
        const started = result.db.tournaments.find((tournament) => tournament.id === event.tournamentId);
        if (started) syncTournamentSchedule(started);
        pingTournamentAiWorker(event.tournamentId);
      } else if (event.type === 'tournament_auto_cancelled') {
        const cancelled = result.db.tournaments.find((tournament) => tournament.id === event.tournamentId);
        if (cancelled) syncTournamentSchedule(cancelled);
      }
    }
    // Close pending duo invites that can no longer lock: expiry, tournament started, or field full.
    const reconciled = reconcileDuoInvites(result.db, now);
    if (reconciled.db !== dbRef.current) setDb(reconciled.db);
    notifyTournamentEvents(result.events, toast, autoStartNotifiedRef.current);
    for (const ev of reconciled.events) {
      const key = `${ev.inviteId}:${ev.status}`;
      if (duoClosedNotifiedRef.current.has(key)) continue;
      duoClosedNotifiedRef.current.add(key);
      toast(
        `${ev.toastLabel}: @${ev.teammateUsername} did not lock a spot in ${ev.tournamentTitle}. ${money(ev.refund)} refunded to your wallet. No bracket spot was locked.`,
        'info',
      );
    }
  }, [toast, pingTournamentAiWorker, syncTournamentSchedule]);

  useEffect(() => {
    runTournamentTick();
    const timer = window.setInterval(runTournamentTick, 3000);
    return () => window.clearInterval(timer);
  }, [runTournamentTick]);

  // Geolocation check on login (app load): server-side IP lookup + VPN / proxy
  // detection, logged to geolocation_logs. Runs once per session (StrictMode-safe).
  useEffect(() => {
    if (geoBootRef.current) return;
    geoBootRef.current = true;
    const current = dbRef.current;
    if (!current.onboarding.completed) return;
    const check = buildGeolocationCheck(current, {});
    const probeDb: AppDatabase = {
      ...current,
      geolocation: { ...current.geolocation, current: check },
    };
    const access = evaluateGeoAccess(probeDb, 'deposit', null);
    const log = buildGeolocationLog(current, check, 'login', access.allowed, {
      reason: access.reason,
      now: check.checkedAt,
    });
    setDb((prev) => ({
      ...prev,
      geolocation: {
        ...prev.geolocation,
        current: check,
        logs: [log, ...prev.geolocation.logs].slice(0, MAX_GEOLOCATION_LOGS),
      },
    }));
  }, []);

  const submitDispute = useCallback(
    (matchId: string, input: DisputeInput) => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || (match.status !== 'awaiting_confirmation' && match.status !== 'in_progress')) {
        return;
      }
      const now = Date.now();
      const opponent = findPlayer(match.opponentId);
      const roomKey = h2hRoomKey(matchId);
      const actor = { id: current.profile.id, name: current.profile.username };
      const cardReason = `Dispute opened: ${input.reason} — ${input.details.trim().slice(0, 140)}`.trim();
      // Dedupe: a Call Admin flag or conflicting score already opened an active
      // case for this match — attach the submitted evidence to that same case.
      const existing = findDisputeForRoom(current, roomKey);
      const activeExisting = existing && isActiveDispute(existing) ? existing : null;
      let caseId: string;
      let nextDb: AppDatabase;

      if (activeExisting) {
        caseId = activeExisting.id;
        const updatedCase: DisputeCase = {
          ...activeExisting,
          playerA: {
            ...activeExisting.playerA,
            score: match.myScore,
            vodUrl: input.vodUrl || activeExisting.playerA.vodUrl,
          },
          reason: input.reason,
          details: input.details,
          vodUrl: input.vodUrl,
          vodTimestamp: input.vodTimestamp,
          evidenceFiles: input.evidenceFiles,
          messages: [
            ...activeExisting.messages,
            {
              id: uid('dm'),
              sender: 'player_a' as const,
              senderName: current.profile.username,
              body: `${input.reason}. ${input.details}`.trim(),
              at: now,
            },
            {
              id: uid('dm'),
              sender: 'system' as const,
              senderName: 'VANTA',
              body: `Evidence added to deduplicated case ${caseId}. Reported score ${match.myScore ?? '—'}–${match.oppScore ?? '—'}.`,
              at: now,
            },
          ],
          staffCard: activeExisting.staffCard
            ? { ...activeExisting.staffCard, updatedAt: now }
            : {
                id: uid('sdc'),
                caseId,
                roomKey,
                matchId,
                source: 'match_disputed' as const,
                conflictReason: cardReason,
                createdAt: now,
                updatedAt: now,
              },
        };
        nextDb = {
          ...current,
          disputes: current.disputes.map((item) => (item.id === caseId ? updatedCase : item)),
        };
      } else {
        caseId = `dsp_${uid('d').slice(2, 8)}`;
        const newCase: DisputeCase = {
          id: caseId,
          matchId,
          game: match.game,
          format: match.format,
          entryFee: match.entryFee,
          pot: match.pot,
          playerA: {
            id: current.profile.id,
            username: current.profile.username,
            sr: current.profile.sr,
            score: match.myScore,
            vodUrl: input.vodUrl,
            accountAgeDays: current.profile.createdAt
              ? Math.max(1, Math.round((now - current.profile.createdAt) / 86_400_000))
              : 186,
            twitchHandle: current.profile.twitchHandle ?? current.profile.username,
          },
          playerB: {
            id: opponent?.id ?? 'unknown',
            username: opponent?.username ?? 'Opponent',
            sr: opponent?.sr ?? 1000,
            score: match.oppScore,
            vodUrl: '',
            twitchHandle: opponent?.twitchHandle ?? opponent?.username ?? null,
          },
          reason: input.reason,
          details: input.details,
          vodUrl: input.vodUrl,
          vodTimestamp: input.vodTimestamp,
          evidenceFiles: input.evidenceFiles,
          status: 'open',
          flags: [],
          messages: [
            {
              id: uid('dm'),
              sender: 'system',
              senderName: 'VANTA',
              body: `Dispute opened by ${current.profile.username}. Reported score ${match.myScore ?? '—'}–${match.oppScore ?? '—'}.`,
              at: now,
            },
            {
              id: uid('dm'),
              sender: 'player_a',
              senderName: current.profile.username,
              body: `${input.reason}. ${input.details}`.trim(),
              at: now,
            },
          ],
          openedAt: now,
          isUserMatch: true,
          staffCard: {
            id: uid('sdc'),
            caseId,
            roomKey,
            matchId,
            source: 'match_disputed',
            conflictReason: cardReason,
            createdAt: now,
            updatedAt: now,
          },
        };
        nextDb = { ...current, disputes: [newCase, ...current.disputes] };
      }

      nextDb = {
        ...nextDb,
        matches: nextDb.matches.map((item) =>
          item.id === matchId
            ? {
                ...item,
                status: 'disputed' as const,
                // Freeze the fallback confirmation timer while the dispute is reviewed.
                confirmationDeadline: null,
                dispute: {
                  ...input,
                  submittedAt: now,
                  submittedBy: 'me' as const,
                },
              }
            : item,
        ),
      };
      nextDb = withPrivateSystemMessage(
        nextDb,
        roomKey,
        'Dispute opened — Admin notified. Chat stays open as evidence.',
        now,
      );
      nextDb = ensureStaffDisputeCaseForRoom(nextDb, {
        roomKey,
        source: 'match_disputed',
        conflictReason: cardReason,
        actor,
        now,
        flagId: activeAdminFlagFor(nextDb, roomKey)?.id,
      }).db;
      setDb(nextDb);
      toast('Dispute submitted. Evidence is locked for review within 24 hours.', 'warn');
    },
    [toast],
  );

  const toggleStreamReady = useCallback((matchId: string) => {
    setDb((prev) => ({
      ...prev,
      matches: prev.matches.map((item) =>
        item.id === matchId ? { ...item, streamReady: !item.streamReady } : item,
      ),
    }));
  }, []);

  const enterTournament = useCallback((tournamentId: string): EntryResult => {
    const current = dbRef.current;
    const blocked = accountBlockReason(current);
    if (blocked) return { ok: false, reason: 'blocked', blocked };
    if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
    const tournament = current.tournaments.find((item) => item.id === tournamentId);
    if (!tournament) return { ok: false, reason: 'unavailable' };
    const pauseNotice = entryPausedNotice(
      emergencyControlsOf(current.settings),
      tournament.entryFee,
      current.wallet,
    );
    if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
    // 2v2 Duo Team Bracket: a team enters only through a partner invite, never as a placeholder team.
    if (tournament.bracketMode === '2v2') {
      return {
        ok: false,
        reason: 'invalid',
        message: '2v2 Duo tournaments require a duo partner invite. Search and select your partner to send an invite.',
      };
    }
    // Guaranteed-prize events are free to enter ($0) but pay a cash prize, so the
    // Guaranteed mode permission applies. Free reward events only check Free.
    const isFreeReward = tournament.entryFee <= 0 && prizePoolModeOf(tournament) !== 'guaranteed';
    const entryAccess = guardPaidAction(
      isFreeReward ? 'free_tournament' : 'paid_tournament',
      prizePoolModeOf(tournament),
      isFreeReward ? 'free_tournament' : 'enter_tournament',
    );
    if (!entryAccess.allowed) return { ok: false, reason: 'geo', blocked: entryAccess.message };
    if (
      tournament.status === 'cancelled' ||
      tournament.status === 'completed' ||
      tournament.status === 'live'
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    if (tournament.registeredPlayers.some((player) => player.isUser)) {
      return { ok: false, reason: 'registered' };
    }
    if (tournament.startsAt <= Date.now()) return { ok: false, reason: 'started' };
    if (!isEligibleForDivision(current.profile.sr, tournament.division)) {
      return { ok: false, reason: 'division' };
    }
    if (tournament.registeredPlayers.length >= tournament.capacity) {
      return { ok: false, reason: 'unavailable' };
    }
    // Every tournament is a Win-and-Advance bracket: linked gamertag is required for that game.
    const tournamentGame = current.games.find((item) => item.id === tournament.game);
    if (tournamentGame) {
      const gamertagBlock = gamertagBlockReason(current.profile, tournamentGame);
      if (gamertagBlock) return { ok: false, reason: 'gamertag', blocked: gamertagBlock };
    }
    const preview = spendPreview(current.wallet, tournament.entryFee);
    if (!preview.ok) {
      return { ok: false, reason: 'insufficient' };
    }
    const split: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
    // VIP cashback is computed on the entry fee (free-entry events never earn cashback).
    const cashbackCredit = tournamentEntryCashback(current, tournament.entryFee);

    const now = Date.now();
    const spot = tournament.registeredPlayers.length + 1;
    const entryName = current.profile.username;
    const updated: Tournament = {
      ...tournament,
      registeredPlayers: [
        ...tournament.registeredPlayers,
        {
          playerId: current.profile.id,
          username: entryName,
          sr: current.profile.sr,
          wins: current.profile.wins,
          losses: current.profile.losses,
          isUser: true,
          joinedAt: now,
          spend: tournament.entryFee > 0 ? split : null,
          cashback: cashbackCredit.amount,
          cashbackBucket: cashbackCredit.bucket,
        },
      ].sort((a, b) => b.sr - a.sr),
      bracket: tournament.bracket,
    };

    const tx = makeEntryTx(
      `Tournament entry · ${tournament.title}`,
      `${tournament.division} · Win-and-Advance Bracket`,
      tournament.entryFee,
      split,
    );

    setDb((prev) => {
      const afterEntry = payEntry(prev.wallet, split);
      const wallet = cashbackCredit.bucket
        ? creditBucket(afterEntry, cashbackCredit.bucket, cashbackCredit.amount)
        : afterEntry;
      return {
        ...prev,
        tournaments: prev.tournaments.map((item) => (item.id === tournamentId ? updated : item)),
        wallet,
        membership: cashbackCredit.transaction
          ? {
              ...prev.membership,
              cashbackEarned: cashbackCredit.membership.cashbackEarned,
            }
          : prev.membership,
        transactions: [
          ...(cashbackCredit.transaction ? [cashbackCredit.transaction] : []),
          tx,
          ...prev.transactions,
        ],
      };
    });
    return { ok: true, spot, split, cashback: cashbackCredit.amount };
  }, [guardPaidAction]);

  /* ------------------------------------------------------------------ */
  /* 2v2 Duo Team Bracket: partner invite, escrow hold, accept & lock    */
  /* ------------------------------------------------------------------ */

  /**
   * Captain sends a Tournament Duo Invite. The captain's entry hold (full team
   * entry or their split share) moves into pending escrow and the partner gets
   * an in-app notification. No bracket spot is assigned and the bracket is not
   * touched until the partner accepts.
   */
  const sendDuoTournamentInvite = useCallback(
    (
      tournamentId: string,
      input: { teammateUsername: string; paymentMode: DuoPaymentMode; teammateSharePct?: number },
    ): EntryResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, reason: 'blocked', blocked };
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      const tournament = current.tournaments.find((item) => item.id === tournamentId);
      if (!tournament) return { ok: false, reason: 'unavailable' };
      if (tournament.bracketMode !== '2v2') {
        return { ok: false, reason: 'invalid', message: 'Duo invites are only used for 2v2 Duo Team Bracket tournaments.' };
      }
      const game = current.games.find((item) => item.id === tournament.game);
      if (!game) return { ok: false, reason: 'unavailable' };
      const isFreeReward = tournament.entryFee <= 0 && prizePoolModeOf(tournament) !== 'guaranteed';
      const entryAccess = guardPaidAction(
        isFreeReward ? 'free_tournament' : 'paid_tournament',
        prizePoolModeOf(tournament),
        isFreeReward ? 'free_tournament' : 'enter_tournament',
      );
      if (!entryAccess.allowed) return { ok: false, reason: 'geo', blocked: entryAccess.message };
      const now = Date.now();
      if (
        tournament.status === 'cancelled' ||
        tournament.status === 'completed' ||
        tournament.status === 'live' ||
        tournament.startsAt <= now
      ) {
        return { ok: false, reason: 'started', message: 'Registration is closed — this event has started.' };
      }
      if (tournament.registeredPlayers.some((player) => player.isUser)) {
        return { ok: false, reason: 'registered' };
      }
      const myPending = current.duoInvites.find(
        (invite) =>
          invite.tournamentId === tournamentId &&
          invite.captainId === current.profile.id &&
          invite.status === 'pending',
      );
      if (myPending) {
        return {
          ok: false,
          reason: 'registered',
          inviteId: myPending.id,
          message: `You already have a pending duo invite to @${myPending.teammateUsername}.`,
        };
      }
      // Open slots must cover both locked teams and other captains' pending holds.
      const pendingCount = current.duoInvites.filter(
        (invite) => invite.tournamentId === tournamentId && invite.status === 'pending',
      ).length;
      if (tournament.registeredPlayers.length + pendingCount >= tournament.capacity) {
        return {
          ok: false,
          reason: 'unavailable',
          message: 'No team slot is open for a new invite — this tournament is full or every open slot has a pending invite.',
        };
      }
      const captainCheck = duoCaptainEligibility(current, tournament, game, now);
      if (!captainCheck.ok) {
        const messages = captainCheck.failures.join(' ');
        if (captainCheck.checks.some((check) => check.key === 'gamertag' && !check.ok)) {
          return { ok: false, reason: 'gamertag', blocked: messages, message: messages };
        }
        if (captainCheck.checks.some((check) => check.key === 'division' && !check.ok)) {
          return { ok: false, reason: 'division', message: messages };
        }
        return { ok: false, reason: 'invalid', message: messages };
      }
      const paymentMode: DuoPaymentMode = input.paymentMode === 'split_entry' ? 'split_entry' : 'captain_covers';
      if (
        paymentMode === 'captain_covers' &&
        input.teammateSharePct != null &&
        (!Number.isFinite(input.teammateSharePct) ||
          input.teammateSharePct < 0 ||
          input.teammateSharePct > 50)
      ) {
        return {
          ok: false,
          reason: 'invalid',
          message: 'Teammate Prize Share must be between 0% and 50%.',
        };
      }
      // Split Entry is locked at 50/50; Single Payer (captain covers) keeps the captain's 0–50% choice.
      const teammateSharePct = lockedTeammateSharePct(paymentMode, clampTeammateSharePct(input.teammateSharePct ?? 0));
      const partnerCheck = validateDuoPartner(current, tournament, game, input.teammateUsername, now);
      if (!partnerCheck.ok || !partnerCheck.player) {
        return { ok: false, reason: 'teammate', message: partnerCheck.message ?? 'Select a valid duo partner.' };
      }
      const partner = partnerCheck.player;
      const teamEntryFee = round2(tournament.entryFee);
      const captainDue = duoCaptainDue(teamEntryFee, paymentMode);
      const teammateDue = duoPartnerDue(teamEntryFee, paymentMode);
      // Owner emergency kill-switch: the captain's cash hold is blocked while entries are paused.
      const pauseNotice = entryPausedNotice(
        emergencyControlsOf(current.settings),
        captainDue,
        current.wallet,
      );
      if (pauseNotice) return { ok: false, reason: 'maintenance', message: pauseNotice };
      const preview = spendPreview(current.wallet, captainDue);
      if (!preview.ok) {
        return {
          ok: false,
          reason: 'insufficient',
          message: `Your wallet cannot cover the ${money(captainDue)} ${paymentMode === 'split_entry' ? 'captain share' : 'team entry'} hold. Add funds to send the invite.`,
        };
      }
      const split: SpendSplit = { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash };
      const expiresAt = duoInviteExpiry(tournament.startsAt, now);
      const inviteId = uid('duo');
      const holdTxId = uid('tx');
      const holdTx: Transaction = {
        id: holdTxId,
        type: 'entry',
        title: `Duo entry hold (pending partner) · ${tournament.title}`,
        detail: `${tournament.division} · 2v2 Duo Team Bracket · ${
          paymentMode === 'split_entry'
            ? `Split Entry (50/50) — captain share ${money(captainDue)} held; @${partner.username} pays ${money(teammateDue)} on accept`
            : `Single Payer — captain covers the full team entry ${money(teamEntryFee)} for @${partner.username}; teammate prize share ${teammateSharePct}% of net prize (terms acceptance required)`
        }${captainDue > 0 ? ` · ${splitSentence(split, captainDue)}` : ''} · held in pending escrow (not locked)`,
        amount: -captainDue,
        status: 'Processing',
        createdAt: now,
        split: captainDue > 0 ? split : undefined,
      };
      const invite: DuoInvite = {
        id: inviteId,
        tournamentId,
        captainId: current.profile.id,
        captainUsername: current.profile.username,
        captainSr: current.profile.sr,
        captainTwitch: twitchVerifiedFor(current.profile),
        teammateId: partner.id,
        teammateUsername: partner.username,
        teammateSr: partner.sr,
        teammateTwitch: twitchVerifiedFor(partner),
        paymentMode,
        teamEntryFee,
        captainDue,
        captainSpend: captainDue > 0 ? split : null,
        teammateDue,
        teammateSpend: null,
        teammateSharePct,
        payoutTermsAcceptedAt: null,
        status: 'pending',
        createdAt: now,
        expiresAt,
        respondedAt: null,
        spot: null,
        refunded: null,
        holdTxId: captainDue > 0 ? holdTxId : null,
      };
      const holdLabel =
        captainDue > 0
          ? `${money(captainDue)} held in pending escrow (${paymentMode === 'split_entry' ? 'your half of the split entry' : 'full team entry'})`
          : 'Free entry hold';
      const partnerBody = `@${current.profile.username} invited you to team up for ${tournament.title} (${game.name} · ${tournament.division}). ${
        paymentMode === 'split_entry'
          ? `Your Entry Share: ${money(teammateDue)} — pay when you accept.`
          : `Covered by @${current.profile.username} — you will receive ${teammateSharePct}% of the team's net prize if you win; review and accept the prize split terms when you accept.`
      } Accept & Lock Spot before the invite expires (${new Date(expiresAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}).`;
      let nextDb: AppDatabase = {
        ...current,
        wallet: captainDue > 0 ? applySpend(current.wallet, split) : current.wallet,
        duoInvites: [invite, ...current.duoInvites],
        transactions: captainDue > 0 ? [holdTx, ...current.transactions] : current.transactions,
      };
      nextDb = pushDuoNotification(nextDb, {
        recipientId: partner.id,
        recipientUsername: partner.username,
        kind: 'duo_invite',
        title: `Tournament Duo Invite — ${tournament.title}`,
        body: partnerBody,
        tournamentId,
        inviteId,
        createdAt: now,
        actionable: true,
      });
      nextDb = pushDuoNotification(nextDb, {
        recipientId: current.profile.id,
        recipientUsername: current.profile.username,
        kind: 'duo_invite',
        title: `Invite sent to @${partner.username} — awaiting acceptance`,
        body: `Invite Sent to @${partner.username} for ${tournament.title}. ${holdLabel}. ${paymentMode === 'captain_covers' ? `Prize split: teammate ${teammateSharePct}% / captain ${round2(100 - teammateSharePct)}% of net prize — @${partner.username} must accept the prize split terms. ` : ''}No bracket spot is locked yet — the hold is refunded 100% if @${partner.username} declines, the invite expires, or the tournament fills or starts first.`,
        tournamentId,
        inviteId,
        createdAt: now,
        actionable: false,
      });
      // Keep the geolocation current check + audit log written by guardPaidAction().
      setDb((prev) => ({ ...nextDb, geolocation: prev.geolocation }));
      return { ok: true, inviteId, split, pending: true, cashback: 0 };
    },
    [guardPaidAction],
  );

  /** Partner accepts the invite: race-check slot + start, collect split share, lock the spot. */
  const acceptDuoTournamentInvite = useCallback(
    (inviteId: string, options?: { acceptPayoutTerms?: boolean }): EntryResult => {
      const current = dbRef.current;
      if (!ensurePrePlayOnboarding()) return { ok: false, reason: 'onboarding' };
      const invite = current.duoInvites.find((item) => item.id === inviteId);
      if (!invite) return { ok: false, reason: 'invalid', message: 'This duo invite no longer exists.' };
      if (invite.status === 'accepted') {
        return { ok: false, reason: 'registered', inviteId: invite.id, message: 'This duo invite is already accepted.' };
      }
      if (invite.status !== 'pending') {
        return {
          ok: false,
          reason: 'unavailable',
          inviteId: invite.id,
          message: `This duo invite is ${invite.status} and can no longer be accepted.`,
        };
      }
      const now = Date.now();
      const tournament = current.tournaments.find((item) => item.id === invite.tournamentId);
      const game = tournament ? current.games.find((item) => item.id === tournament.game) : undefined;
      // Race-condition & capacity check on acceptance.
      let closeStatus: DuoInviteCloseStatus | null = null;
      if (!tournament) closeStatus = 'started';
      else if (
        tournament.status === 'live' ||
        tournament.status === 'completed' ||
        tournament.status === 'cancelled' ||
        tournament.startsAt <= now
      ) {
        closeStatus = 'started';
      } else if (tournament.registeredPlayers.length >= tournament.capacity) {
        closeStatus = 'full';
      } else if (invite.expiresAt <= now) {
        closeStatus = 'expired';
      }
      if (closeStatus) {
        const outcome = releasePendingDuoInvite(current, invite.id, closeStatus, now, {
          reasonText: tournament ? undefined : 'closed',
        });
        if (outcome) {
          setDb(outcome.db);
          toast(outcome.partnerMessage, 'warn');
        }
        return {
          ok: false,
          reason: closeStatus === 'started' ? 'started' : 'unavailable',
          inviteId: invite.id,
          message: outcome?.partnerMessage ?? 'This invite can no longer be accepted.',
        };
      }
      if (!tournament || !game) {
        return { ok: false, reason: 'unavailable', inviteId: invite.id, message: 'This tournament is no longer available.' };
      }
      if (invite.paymentMode === 'captain_covers' && options?.acceptPayoutTerms !== true) {
        return {
          ok: false,
          reason: 'terms',
          inviteId: invite.id,
          message: `@${invite.teammateUsername} must review and accept the prize split terms before the bracket spot can be locked.`,
        };
      }
      const partnerPlayer = findPlayer(invite.teammateId) ?? null;
      const partner = partnerPlayer ?? { id: invite.teammateId, username: invite.teammateUsername };
      if (partnerPlayer) {
        const eligibility = duoPartnerEligibility(current, tournament, game, partnerPlayer, now);
        if (!eligibility.ok) {
          return { ok: false, reason: 'teammate', inviteId: invite.id, message: eligibility.failures.join(' ') };
        }
      }
      const partnerNames = tournament.registeredPlayers.flatMap((player) =>
        player.username.split(' & ').map((part) => part.trim().toLowerCase()),
      );
      if (partnerNames.includes(invite.teammateUsername.toLowerCase())) {
        const outcome = releasePendingDuoInvite(current, invite.id, 'cancelled', now);
        if (outcome) {
          setDb(outcome.db);
          toast(outcome.partnerMessage, 'warn');
        }
        return {
          ok: false,
          reason: 'registered',
          inviteId: invite.id,
          message: `@${invite.teammateUsername} is already registered in this tournament.`,
        };
      }
      const teammateDue = round2(invite.teammateDue);
      const needsPartnerPayment = invite.paymentMode === 'split_entry' && teammateDue > 0;
      let nextBase = current;
      let teammateSpend: SpendSplit | null = null;
      if (needsPartnerPayment) {
        // Owner emergency kill-switch: accepting a paid split share needs Available Cash.
        const pauseNotice = entryPausedNotice(emergencyControlsOf(current.settings), teammateDue, {
          playCredits: 0,
        });
        if (pauseNotice) {
          return { ok: false, reason: 'maintenance', inviteId: invite.id, message: pauseNotice };
        }
        const wallet = teammateWalletInfo(current, partner);
        if (wallet.balance < teammateDue) {
          const shortfall = round2(teammateDue - wallet.balance);
          return {
            ok: false,
            reason: 'insufficient',
            inviteId: invite.id,
            message: `@${partner.username}'s wallet balance (${money(wallet.balance)}) cannot cover the ${money(teammateDue)} split share. Deposit ${money(shortfall)} to accept and lock the spot.`,
          };
        }
        nextBase = applyTeammateWalletDelta(current, partner, -teammateDue, now);
        teammateSpend = { playCredits: 0, cash: teammateDue };
      }
      const spot = tournament.registeredPlayers.length + 1;
      const lockedSharePct = lockedTeammateSharePct(invite.paymentMode, invite.teammateSharePct ?? 0);
      const cashbackCredit = tournamentEntryCashback(nextBase, invite.captainDue);
      const lockedRow = buildLockedDuoRow({
        invite,
        partner: partnerPlayer,
        captainWins: current.profile.wins,
        captainLosses: current.profile.losses,
        now,
        spot,
        captainSpend: invite.captainSpend ?? null,
        cashback: cashbackCredit.amount,
        cashbackBucket: cashbackCredit.bucket,
        teammatePaid: needsPartnerPayment ? teammateDue : 0,
        payoutTermsAcceptedAt: invite.paymentMode === 'captain_covers' ? now : null,
      });
      const registeredPlayers = [...tournament.registeredPlayers, lockedRow].sort((a, b) => b.sr - a.sr);
      const updatedTournament: Tournament = {
        ...tournament,
        registeredPlayers,
        bracket: createBracket(tournament.format, registeredPlayers, {
          bracketSize: tournament.capacity,
          formatCard: tournament.formatCard,
          formatLabel: bracketMatchLabel(tournament.game, '2v2'),
          gameId: tournament.game,
          bracketMode: '2v2',
        }),
      };
      const lockMessage = duoLockedMessage(invite.captainUsername, invite.teammateUsername, spot, tournament.title);
      const holdLabel = needsPartnerPayment
        ? `captain share ${money(invite.captainDue)} + partner share ${money(teammateDue)} collected — ${money(invite.teamEntryFee)} team entry fully escrowed`
        : `captain covered the full ${money(invite.captainDue)} team entry · partner accepted ${lockedSharePct}% prize split terms`;
      let nextDb: AppDatabase = {
        ...nextBase,
        wallet: cashbackCredit.bucket
          ? creditBucket(nextBase.wallet, cashbackCredit.bucket, cashbackCredit.amount)
          : nextBase.wallet,
        membership: cashbackCredit.transaction
          ? { ...nextBase.membership, cashbackEarned: cashbackCredit.membership.cashbackEarned }
          : nextBase.membership,
        tournaments: nextBase.tournaments.map((item) => (item.id === tournament.id ? updatedTournament : item)),
        duoInvites: nextBase.duoInvites.map((item) =>
          item.id === invite.id
            ? {
                ...item,
                status: 'accepted' as const,
                respondedAt: now,
                spot,
                teammateSpend,
                teammateSharePct: lockedSharePct,
                payoutTermsAcceptedAt: invite.paymentMode === 'captain_covers' ? now : null,
                refunded: null,
              }
            : item,
        ),
        transactions: [
          ...(cashbackCredit.transaction ? [cashbackCredit.transaction] : []),
          ...nextBase.transactions.map((tx) =>
            invite.holdTxId && tx.id === invite.holdTxId
              ? {
                  ...tx,
                  status: 'Completed' as const,
                  title: `Duo entry escrow · ${tournament.title}`,
                  detail: `${tx.detail.replace(' · held in pending escrow (not locked)', '')} · partner accepted · ${holdLabel} · Spot #${spot} locked`,
                }
              : tx,
          ),
        ],
      };
      for (const recipient of [
        { id: invite.captainId, username: invite.captainUsername },
        { id: invite.teammateId, username: invite.teammateUsername },
      ]) {
        nextDb = pushDuoNotification(nextDb, {
          recipientId: recipient.id,
          recipientUsername: recipient.username,
          kind: 'duo_locked',
          title: `Registration Locked! Spot #${spot} confirmed`,
          body: lockMessage,
          tournamentId: tournament.id,
          inviteId: invite.id,
          createdAt: now,
          actionable: false,
        });
      }
      // If the field just filled, close every other pending invite and refund its hold.
      if (registeredPlayers.length >= tournament.capacity) {
        const others = nextDb.duoInvites.filter(
          (item) => item.tournamentId === tournament.id && item.status === 'pending',
        );
        for (const other of others) {
          const released = releasePendingDuoInvite(nextDb, other.id, 'full', now);
          if (released) nextDb = released.db;
        }
      }
      setDb(nextDb);
      toast(lockMessage, 'success');
      return {
        ok: true,
        spot,
        inviteId: invite.id,
        split: invite.captainSpend ?? undefined,
        cashback: cashbackCredit.amount,
      };
    },
    [toast],
  );

  /** Invited partner declines: release the hold, refund the captain 100%, notify both. */
  const declineDuoTournamentInvite = useCallback(
    (inviteId: string): EntryResult => {
      const current = dbRef.current;
      const invite = current.duoInvites.find((item) => item.id === inviteId);
      if (!invite || invite.status !== 'pending') {
        return { ok: false, reason: 'unavailable', inviteId, message: 'This duo invite is no longer pending.' };
      }
      const outcome = releasePendingDuoInvite(current, inviteId, 'declined', Date.now());
      if (!outcome) {
        return { ok: false, reason: 'unavailable', inviteId, message: 'This duo invite is no longer pending.' };
      }
      setDb(outcome.db);
      toast(outcome.partnerMessage, 'info');
      return { ok: true, inviteId, split: invite.captainSpend ?? undefined };
    },
    [toast],
  );

  /** Captain cancels a pending invite: release the hold, refund 100%, notify the partner. */
  const cancelDuoTournamentInvite = useCallback(
    (inviteId: string): EntryResult => {
      const current = dbRef.current;
      const invite = current.duoInvites.find((item) => item.id === inviteId);
      if (!invite || invite.status !== 'pending') {
        return { ok: false, reason: 'unavailable', inviteId, message: 'This duo invite is no longer pending.' };
      }
      const outcome = releasePendingDuoInvite(current, inviteId, 'cancelled', Date.now());
      if (!outcome) {
        return { ok: false, reason: 'unavailable', inviteId, message: 'This duo invite is no longer pending.' };
      }
      setDb(outcome.db);
      toast(outcome.captainMessage, 'info');
      return { ok: true, inviteId, split: invite.captainSpend ?? undefined };
    },
    [toast],
  );

  /** Sandbox helper: top up the invited partner's wallet by the split-entry shortfall. */
  const fundDuoPartnerWallet = useCallback(
    (inviteId: string): EntryResult => {
      const current = dbRef.current;
      const invite = current.duoInvites.find((item) => item.id === inviteId);
      if (!invite || invite.status !== 'pending') return { ok: false, reason: 'unavailable', inviteId };
      if (invite.paymentMode !== 'split_entry' || invite.teammateDue <= 0) {
        return { ok: false, reason: 'invalid', inviteId };
      }
      const player = findPlayer(invite.teammateId) ?? { id: invite.teammateId, username: invite.teammateUsername };
      const status = duoPartnerShareStatus(current, player, invite.teammateDue);
      if (status.shortfall <= 0) return { ok: true, inviteId };
      setDb(applyTeammateWalletDelta(current, player, status.shortfall, Date.now()));
      toast(
        `${money(status.shortfall)} deposited to @${invite.teammateUsername}'s sandbox wallet. They can now accept the split-entry invite and lock the spot.`,
        'success',
      );
      return { ok: true, inviteId, split: { playCredits: 0, cash: status.shortfall } };
    },
    [toast],
  );

  const markNotificationsRead = useCallback((recipientId: string) => {
    const now = Date.now();
    setDb((prev) => {
      if (!prev.notifications.some((item) => item.recipientId === recipientId && !item.readAt)) return prev;
      return {
        ...prev,
        notifications: prev.notifications.map((item) =>
          item.recipientId === recipientId && !item.readAt ? { ...item, readAt: now } : item,
        ),
      };
    });
  }, []);

  const recordDeposit = useCallback(
    async (
      amount: number,
      fee: number,
      reference: string,
      method: DepositMethod = 'gocardless_ach',
    ): Promise<DepositResult> => {
      // Owner emergency circuit breaker: block all new cash deposit checkouts.
      const pauseNotice = depositPausedNotice(emergencyControlsOf(dbRef.current.settings));
      if (pauseNotice) {
        toast(pauseNotice, 'warn');
        return { ok: false, message: pauseNotice };
      }
      if (!ensurePrePlayOnboarding()) {
        return {
          ok: false,
          message: 'Complete the 2-Step Pre-Play Onboarding and e-sign the current Terms & Skill-Gaming Rules first.',
        };
      }
      // Live mode: mandatory real-time gate. Submit Deposit ALWAYS runs a fresh
      // geo-check (consent + native GPS pop-up) right before request_deposit,
      // even when an older session receipt exists. Only approved === true with
      // a valid geo_receipt_id may proceed to the deposit RPC.
      const live = liveAccessFor('deposit', null);
      if (live) {
        const outcome = await requestGeoVerification({
          force: true,
          action: 'deposit',
          action_type: 'deposit',
          kind: 'deposit',
          poolMode: 'dynamic',
        });
        if (outcome.declined) {
          return {
            ok: false,
            message: 'Location verification was declined. Free ($0) Tournaments are still available where permitted.',
          };
        }
        const receiptId = outcome.receipt_id ?? outcome.geo_receipt_id ?? null;
        if (outcome.allowed !== true || outcome.approved !== true || !receiptId) {
          const reason: GeoBlockReason =
            outcome.reason === 'accuracy'
              ? 'accuracy'
              : outcome.reason === 'vpn'
                ? 'vpn'
                : outcome.reason === 'state' || outcome.reason === 'mode' || outcome.site_blocked
                  ? 'state'
                  : 'unverified';
          const message = outcome.message || 'Location verification did not pass.';
          setUi((prev) => ({
            ...prev,
            geoNotice: {
              reason,
              title: outcome.title ?? 'Location check failed',
              message,
              stateCode: outcome.state ?? null,
            },
          }));
          return { ok: false, message };
        }
        // Wait for the authoritative server RPC (fresh geo gate + DEPOSIT_APPROVED log +
        // pending wallet/ledger rows) before the UI may show a success receipt.
        try {
          const res = await requestDepositRpc({
            method: method === 'card' ? 'card' : 'gocardless_ach',
            amount,
          });
          return {
            ok: true,
            ledgerId: res.ledgerId,
            reference: res.reference,
            fee: res.fee,
            total: res.total,
            createdAt: res.createdAt,
            clearsAt: res.clearsAt,
          };
        } catch (error) {
          const code = (error as { code?: string } | null)?.code ?? '';
          const message =
            error instanceof Error && error.message ? error.message : 'The server did not approve this deposit.';
          if (code === 'GEO_CHECK_REQUIRED') {
            void requestGeoVerification({
              force: true,
              action: 'deposit',
              action_type: 'deposit',
              kind: 'deposit',
              poolMode: 'dynamic',
            });
          } else if (code === 'STATE_MODE_LOCKED' || code === 'REGION_RESTRICTED' || code === 'GEO_MISMATCH' || code === 'VPN_DETECTED') {
            setUi((prev) => ({
              ...prev,
              geoNotice: {
                reason: code === 'GEO_MISMATCH' ? 'vpn' : 'state',
                title:
                  code === 'REGION_RESTRICTED'
                    ? 'Region Restricted'
                    : code === 'STATE_MODE_LOCKED'
                      ? 'Deposit restricted'
                      : 'Location check failed',
                message,
                stateCode: null,
              },
            }));
          }
          toast(message, 'error');
          return { ok: false, message };
        }
      }
      // Demo sandbox path (signed out): local geolocation gate + local ledger mutation.
      const access = guardPaidAction('deposit', null, 'deposit');
      if (!access.allowed) {
        return { ok: false, message: access.message || 'Location verification is required before a deposit.' };
      }
      const now = Date.now();
      const isCard = method === 'card';
      const processedFee = round2(fee);
      const month = monthKey(now);
      setDb((prev) => {
        // Only the deposit amount credits playable_balance and unplayed_deposit_balance.
        // The processing fee is logged separately and never enters the wallet.
        const walletAfter = isCard ? prev.wallet : addDepositTotals(prev.wallet, amount, now);
        const existingOpex = prev.treasury.operatingExpenses?.[month];
        const opex = normalizeOperatingExpenseEntry(existingOpex);
        const nextOpex = {
          ...opex,
          processorFeeDeductions: round2((opex.processorFeeDeductions ?? 0) + processedFee),
          updatedAt: now,
          updatedBy: 'System (Deposit Checkout)',
        };
        const treasury =
          processedFee > 0
            ? {
                ...prev.treasury,
                operatingExpenses: { ...(prev.treasury.operatingExpenses ?? {}), [month]: nextOpex },
              }
            : prev.treasury;
        return {
          ...prev,
          wallet: walletAfter,
          treasury,
          transactions: [
            isCard
              ? {
                  id: uid('tx'),
                  type: 'deposit' as const,
                  eventType: 'deposit' as const,
                  title: 'Card deposit',
                  detail: `${PENDING_METHOD.card} · Payment verification review required`,
                  amount: round2(amount),
                  status: 'Card Verification / Hold' as const,
                  createdAt: now,
                  reference,
                  depositMethod: 'card' as const,
                  clearsAt: addBusinessDays(now, 2),
                }
              : {
                  id: uid('tx'),
                  type: 'deposit' as const,
                  eventType: 'deposit' as const,
                  title: 'Wallet deposit',
                  detail: `Wallet Credit: ${money(amount)} · ${PENDING_METHOD.ach}`,
                  amount: round2(amount),
                  status: 'Completed' as const,
                  createdAt: now,
                  reference,
                  depositMethod: 'gocardless_ach' as const,
                  clearsAt: addBusinessDays(now, 5),
                },
            ...(processedFee > 0
              ? [
                  {
                    id: uid('tx'),
                    type: 'fee' as const,
                    eventType: 'processor_fee' as const,
                    title: 'Processing Fee',
                    detail: `Payment Processor Fee (1.5% + $0.25 pass-through) · ${money(processedFee)} paid at checkout · logged in Treasury Operating Deductions · not added to playable wallet`,
                    amount: -processedFee,
                    status: 'Completed' as const,
                    createdAt: now,
                    reference,
                  },
                ]
              : []),
            ...prev.transactions,
          ],
        };
      });
      return { ok: true, reference, fee, total: round2(amount + fee), createdAt: now, clearsAt: addBusinessDays(now, isCard ? 2 : 5) };
    },
    [guardPaidAction, toast],
  );

  // Synchronous in-flight guard: a rapid double click must never credit the same deposit twice.
  const clearingTxIds = useRef<Set<string>>(new Set());
  const clearPendingTransaction = useCallback(
    (txId: string): { ok: boolean; reason?: string } => {
      const tx = dbRef.current.transactions.find((item) => item.id === txId);
      const details = tx ? pendingTxDetails(tx) : null;
      if (!tx || !details) {
        return { ok: false, reason: 'This transaction is no longer pending.' };
      }
      if (!details.canSimulateClear) {
        toast('Withdrawal requests are released by staff approval, not the sandbox clear action.', 'info');
        return { ok: false, reason: 'Withdrawal requests are released by staff approval.' };
      }
      if (clearingTxIds.current.has(txId)) {
        return { ok: false, reason: 'This deposit is already clearing.' };
      }
      clearingTxIds.current.add(txId);
      window.setTimeout(() => clearingTxIds.current.delete(txId), 1500);
      const kind = pendingKindOf(tx);
      setDb((prev) => {
        const target = prev.transactions.find((item) => item.id === txId);
        // Re-validate inside the updater so a repeated call can never credit twice.
        if (!target || pendingKindOf(target) !== kind) return prev;
        return {
          ...prev,
                      wallet: syncWalletLedger({
              ...prev.wallet,
              available: round2(prev.wallet.available + target.amount),
              playableBalance:
                prev.wallet.playableBalance !== undefined
                  ? round2(prev.wallet.playableBalance + target.amount)
                  : prev.wallet.playableBalance,
              pendingAch:
                kind === 'ach'
                  ? Math.max(0, round2(prev.wallet.pendingAch - target.amount))
                  : prev.wallet.pendingAch,
            }),
          transactions: prev.transactions.map((item) =>
            item.id === txId ? { ...item, status: 'Completed' as const } : item,
          ),
        };
      });
      toast(`Sandbox: ${money(tx.amount)} cleared from Pending → Available Cash.`, 'success');
      return { ok: true };
    },
    [toast],
  );

  const submitWithdrawal = useCallback(
    async (input: { method: 'paypal' | 'venmo'; destination: string; amount: number }): Promise<WithdrawalResult> => {
      const current = dbRef.current;
      const amount = round2(input.amount);
      const destination = input.destination.trim();
      if (!destination) return { ok: false, reason: 'Destination is required.' };
      // Live mode: mandatory real-time gate. Request Withdrawal ALWAYS runs a
      // fresh geo-check right before request_withdrawal and logs geo_receipt_id
      // before the withdrawal request is submitted.
      const live = liveAccessFor('withdrawal', null);
      if (live) {
        const outcome = await requestGeoVerification({
          force: true,
          action: 'withdrawal',
          action_type: 'withdrawal',
          kind: 'withdrawal',
          poolMode: 'dynamic',
        });
        if (outcome.declined) {
          return {
            ok: false,
            reason:
              'Location verification was declined. Free ($0) Tournaments are still available where permitted.',
          };
        }
        const receiptId = outcome.receipt_id ?? outcome.geo_receipt_id ?? null;
        if (outcome.allowed !== true || outcome.approved !== true || !receiptId) {
          const reason: GeoBlockReason =
            outcome.reason === 'accuracy'
              ? 'accuracy'
              : outcome.reason === 'vpn'
                ? 'vpn'
                : outcome.reason === 'state' || outcome.reason === 'mode' || outcome.site_blocked
                  ? 'state'
                  : 'unverified';
          const message = outcome.message || 'Location verification did not pass.';
          setUi((prev) => ({
            ...prev,
            geoNotice: {
              reason,
              title: outcome.title ?? 'Location check failed',
              message,
              stateCode: outcome.state ?? null,
            },
          }));
          return { ok: false, reason: message };
        }
        // Wait for request_withdrawal (fresh geo gate + WITHDRAWAL_APPROVED log + wallet debit + ledger).
        try {
          const res = await requestWithdrawalRpc({ method: input.method, destination, amount });
          return {
            ok: true,
            id: res.id,
            fee: res.fee,
            net: res.net,
            amount: res.amount,
            createdAt: res.createdAt,
          };
        } catch (error) {
          const code = (error as { code?: string } | null)?.code ?? '';
          const message =
            error instanceof Error && error.message
              ? error.message
              : 'The server did not accept this withdrawal request.';
          if (code === 'GEO_CHECK_REQUIRED') {
            void requestGeoVerification({
              force: true,
              action: 'withdrawal',
              action_type: 'withdrawal',
              kind: 'withdrawal',
              poolMode: 'dynamic',
            });
          } else if (code === 'STATE_MODE_LOCKED' || code === 'REGION_RESTRICTED' || code === 'GEO_MISMATCH' || code === 'VPN_DETECTED') {
            setUi((prev) => ({
              ...prev,
              geoNotice: {
                reason: code === 'GEO_MISMATCH' ? 'vpn' : 'state',
                title:
                  code === 'REGION_RESTRICTED'
                    ? 'Region Restricted'
                    : code === 'STATE_MODE_LOCKED'
                      ? 'Withdrawal restricted'
                      : 'Location check failed',
                message,
                stateCode: null,
              },
            }));
          }
          return { ok: false, reason: message };
        }
      }
      // Hard Geo / VPN compliance gate (sandbox): restricted jurisdiction, active VPN/proxy,
      // low-accuracy GPS or unverified location blocks every withdrawal request.
      const withdrawalGeo = guardPaidAction('withdrawal', null, 'withdraw');
      if (!withdrawalGeo.allowed) {
        return {
          ok: false,
          reason: `${GEO_HOLD_LABEL} — ${withdrawalGeo.message || 'Location verification failed.'}`,
        };
      }
      // Demo sandbox path (signed out): local W-9 gate, wallet debit and ledger entry.
      // W-9 gate: a Form W-9 is required before the next withdrawal can be approved.
      if (w9PayoutBlockReason(current, current.profile.id)) {
        return {
          ok: false,
          reason:
            'Form W-9 required before your next withdrawal can be approved. Complete the digital Form W-9 (Legal Name, Address, SSN/EIN last 4) below, then submit again.',
        };
      }
      const { settings } = current;
      if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, reason: 'Enter a withdrawal amount greater than $0.00.' };
      }
      if (amount > current.wallet.available) {
        return {
          ok: false,
          reason:
            current.wallet.playCredits > 0
              ? 'Amount exceeds Available Cash. Play Credits are non-withdrawable and cannot be withdrawn.'
              : 'Amount exceeds Available Cash.',
        };
      }
      const key = monthKey();
      const used =
        current.wallet.withdrawalMonthKey === key ? current.wallet.withdrawalsThisMonth : 0;
      // VIPs get the Owner-configured free-withdrawal allowance (unlimited by default).
      const fee = effectiveWithdrawalFee(
        used,
        current.membership.active,
        settings,
        current.monetization,
      );
      if (amount <= fee) {
        return { ok: false, reason: 'Amount must be greater than the withdrawal fee.' };
      }
      const net = round2(amount - fee);
      const id = uid('wd');
      const methodLabel = input.method === 'paypal' ? 'PayPal' : 'Venmo';
      const now = Date.now();

      setDb((prev) => ({
        ...prev,
        wallet: syncWalletLedger({
          ...prev.wallet,
          available: round2(prev.wallet.available - amount),
          playableBalance:
            prev.wallet.playableBalance !== undefined
              ? Math.max(0, round2(prev.wallet.playableBalance - amount))
              : prev.wallet.playableBalance,
          withdrawalsThisMonth: used + 1,
          withdrawalMonthKey: key,
        }),
        withdrawals: [
          {
            id,
            playerId: current.profile.id,
            playerName: current.profile.username,
            method: input.method,
            destination,
            amount,
            fee,
            net,
            /** Player still receives full cash; the fee is deducted from the requested amount (existing policy). */
            status: 'Pending Review',
            createdAt: now,
            reviewedBy: null,
            reviewedAt: null,
            reviewNote: null,
            paidAt: null,
          },
          ...prev.withdrawals,
        ],
        transactions: [
          {
            id: uid('tx'),
            type: 'withdrawal',
            eventType: 'withdrawal',
            title: `Withdrawal · ${methodLabel}`,
            detail: `${destination} · Net ${money(net)} · Fee ${money(fee)}`,
            amount: -amount,
            status: 'Pending Review',
            createdAt: now,
          },
          ...prev.transactions,
        ],
      }));
      return { ok: true, id, fee, net, amount, createdAt: now };
    },
    [guardPaidAction, toast],
  );

  /* ---------------- VIP subscription, cashback & affiliate program ---------------- */

  const subscribeVip = useCallback((): StaffActionResult => {
    const current = dbRef.current;
    const plan = current.monetization;
    if (current.membership.active) {
      return { ok: false, error: `You already have an active ${plan.tierName} subscription.` };
    }
    if (!plan.vipActive) {
      return {
        ok: false,
        error: `${plan.tierName} is paused right now. Standard play, cashback and affiliate rules still apply.`,
      };
    }
    const price = round2(plan.priceMonthly);
    if (current.wallet.available < price) {
      return {
        ok: false,
        error: `${plan.tierName} costs ${money(price)} per month from Available Cash. Play Credits cannot be used for subscriptions — add cash to subscribe.`,
      };
    }
    const now = Date.now();
    const renewsAt = now + 30 * 24 * 3600_000;
    setDb((prev) => ({
      ...prev,
      wallet: { ...prev.wallet, available: round2(prev.wallet.available - price) },
      membership: {
        active: true,
        plan: plan.tierName,
        priceMonthly: price,
        startedAt: now,
        renewsAt,
        canceledAt: null,
        cashbackEarned: prev.membership.cashbackEarned,
      },
      transactions: [
        {
          id: uid('tx'),
          type: 'vip',
          title: `${plan.tierName} subscription`,
          detail: `Monthly · renews ${formatDate(renewsAt)} · paid from Available Cash`,
          amount: -price,
          status: 'Completed',
          createdAt: now,
          bucket: 'available_cash',
        },
        ...prev.transactions,
      ],
    }));
    toast(
      `${plan.tierName} activated. You now earn ${pctLabel(plan.cashbackPct)} cashback on paid H2H matches and tournament entries, and your referral link is unlocked immediately.`,
      'success',
    );
    return { ok: true, id: 'vip' };
  }, [toast]);

  const cancelVip = useCallback((): StaffActionResult => {
    const current = dbRef.current;
    if (!current.membership.active) {
      return { ok: false, error: 'You do not have an active VIP subscription.' };
    }
    const tier = current.membership.plan || current.monetization.tierName;
    const now = Date.now();
    setDb((prev) => ({
      ...prev,
      membership: {
        ...prev.membership,
        active: false,
        renewsAt: null,
        canceledAt: now,
      },
    }));
    toast(
      `${tier} cancelled. You are back on the Standard plan — ${pctLabel(current.settings.h2hFeePct)} H2H fee, ${pctLabel(current.monetization.cashbackPct)} cashback and instant affiliate access end, ${current.settings.freeMonthlyWithdrawals} free withdrawal${current.settings.freeMonthlyWithdrawals === 1 ? '' : 's'} per month.`,
      'info',
    );
    return { ok: true };
  }, [toast]);

  /* ---------------- Dynamic config, RBAC & staff operations ---------------- */

  const runOp = useCallback(
    (op: (current: AppDatabase) => OpResult): StaffActionResult => {
      const result = op(dbRef.current);
      if (!result.ok) {
        // Blocked attempts can still persist compliance logs/side effects through next.
        if (result.next) setDb(result.next);
        return { ok: false, error: result.error };
      }
      setDb((prev) => op(prev).next ?? prev);
      if (result.toast) toast(result.toast.message, result.toast.tone);
      return { ok: true, id: result.id };
    },
    [toast],
  );

  const applyCreatorPartner = useCallback(
    (input: CreatorApplicationInput) => {
      const now = Date.now();
      return runOp((d) => opApplyCreatorPartner(d, input, now));
    },
    [runOp],
  );

  const updateCreatorCode = useCallback(
    (newCode: string, opts: { redirectOldCode?: boolean } = {}) => {
      const now = Date.now();
      return runOp((d) => opUpdateMyCreatorCode(d, newCode, { redirectOldCode: opts.redirectOldCode, now }));
    },
    [runOp],
  );

  const saveCreatorPartnerTerms = useCallback(
    (input: CreatorPartnerTermsInput) => {
      const now = Date.now();
      return runOp((d) => opSaveCreatorPartnerTerms(d, input, '', now));
    },
    [runOp],
  );

  const setTestLoginPersona = useCallback((persona: TestLoginPersona) => {
    setDb((prev) => applyTestLoginPersona(prev, persona, Date.now()));
  }, []);

  const reviewCreatorApplication = useCallback(
    (applicationId: string, decision: 'Approved' | 'Rejected', opts: { code?: string; reason: string }) => {
      const now = Date.now();
      return runOp((d) => opReviewCreatorApplication(d, applicationId, decision, opts, now));
    },
    [runOp],
  );

  const upsertCreatorPartner = useCallback(
    (
      input: {
        userId: string;
        username?: string;
        code: string;
        redirectOldCode?: boolean;
        handles?: CreatorSocialHandles;
        primaryLink?: string;
        followerCount?: number;
      },
      reason: string,
    ) => {
      const now = Date.now();
      return runOp((d) => opUpsertCreatorPartner(d, input, reason, now));
    },
    [runOp],
  );

  const setCreatorPartnerStatus = useCallback(
    (userId: string, status: CreatorPartnerStatus, reason: string) => {
      const now = Date.now();
      return runOp((d) => opSetCreatorPartnerStatus(d, userId, status, reason, now));
    },
    [runOp],
  );

  const setViewRole = useCallback((role: StaffRole) => {
    setDb((prev) => ({ ...prev, viewRole: role }));
  }, []);

  const allowed = useCallback(
    (permission: Permission) => can(db.viewRole, permission),
    [db.viewRole],
  );
  const gameOf = useCallback((id: string) => gameById(db.games, id), [db.games]);
  const formatsOf = useCallback(
    (gameId: string, includeInactive = false) => formatsForGame(db.h2hFormats, gameId, includeInactive),
    [db.h2hFormats],
  );
  const formatOf = useCallback(
    (gameId: string, name: string) => formatByName(db.h2hFormats, gameId, name),
    [db.h2hFormats],
  );
  const savePlatformSettings = useCallback(
    (next: PlatformSettings, reason: string) => runOp((d) => opSaveSettings(d, next, reason)),
    [runOp],
  );
  const publishPlatformTerms = useCallback(
    async (input: PublishPlatformTermsInput, reason: string): Promise<StaffActionResult> => {
      if (isLiveGeoActive()) {
        try {
          const next = await savePlatformTermsLive(input.version, input.content, reason);
          publishLiveTerms({
            version: next.version,
            content: next.content,
            updatedAt: next.updatedAt,
          });
          window.dispatchEvent(new Event('vanta:terms-updated'));
          toast(`Terms & Skill-Gaming Rules v${next.version} published.`, 'success');
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Could not publish Terms & Skill-Gaming Rules.',
          };
        }
      }
      return runOp((d) => opPublishPlatformTerms(d, input, reason));
    },
    [runOp, toast],
  );
  const setCircuitBreaker = useCallback(
    (key: import('../lib/emergency').CircuitBreakerKey, on: boolean, message: string, reason: string) =>
      runOp((d) => opSetCircuitBreaker(d, key, on, message, reason)),
    [runOp],
  );
  const updateEmergencyMessage = useCallback(
    (message: string, reason: string) => runOp((d) => opUpdateEmergencyMessage(d, message, reason)),
    [runOp],
  );
  const saveMonetizationSettings = useCallback(
    (next: MonetizationSettings, reason: string) => runOp((d) => opSaveMonetization(d, next, reason)),
    [runOp],
  );
  const upsertGame = useCallback(
    (game: GameConfig, reason: string) => runOp((d) => opUpsertGame(d, game, reason)),
    [runOp],
  );
  const upsertFormat = useCallback(
    (format: H2hFormat, reason: string) => runOp((d) => opUpsertFormat(d, format, reason)),
    [runOp],
  );
  const deleteFormat = useCallback(
    (id: string, reason: string) => runOp((d) => opDeleteFormat(d, id, reason)),
    [runOp],
  );
  const upsertTournamentTemplate = useCallback(
    (template: BracketTournamentTemplate, reason: string) =>
      runOp((d) => opUpsertTournamentTemplate(d, template, reason)),
    [runOp],
  );
  const createTournament = useCallback(
    (input: CreateTournamentInput, reason: string) => runOp((d) => opCreateTournament(d, input, reason)),
    [runOp],
  );
  const setTournamentStatus = useCallback(
    (id: string, action: 'launch' | 'cancel', reason: string) => {
      const result = runOp((d) => opSetTournamentStatus(d, id, action, reason));
      // Manual launch arms Round 1: wake the RunPod AI worker after the bracket exists.
      if (result.ok && action === 'launch') pingTournamentAiWorker(id, true);
      return result;
    },
    [runOp, pingTournamentAiWorker],
  );
  const reviewWithdrawal = useCallback(
    (
      id: string,
      action: 'approve' | 'send_to_owner' | 'reject' | 'mark_paid',
      reason: string,
      payout?: WithdrawalReleaseInput,
    ) => runOp((d) => opReviewWithdrawal(d, id, action, reason, payout)),
    [runOp],
  );
  const resolveDispute = useCallback(
    (id: string, action: DisputeResolution | 'escalate', reason: string) =>
      runOp((d) => opResolveDispute(d, id, action, reason)),
    [runOp],
  );
  const confirmCheater = useCallback(
    (disputeId: string, side: 'A' | 'B', reason: string) =>
      runOp((d) => opConfirmCheater(d, disputeId, side, reason)),
    [runOp],
  );
  const logWithdrawalGeoHold = useCallback(
    (withdrawalId: string) => runOp((d) => opLogWithdrawalGeoHold(d, withdrawalId)),
    [runOp],
  );
  const issueEnforcement = useCallback(
    (
      input: { playerId?: string; username: string; type: Enforcement['type']; reason: string; days?: number },
      note: string,
    ) => runOp((d) => opIssueEnforcement(d, input, note)),
    [runOp],
  );
  const reviewFlag = useCallback(
    (flagId: string, resolved: boolean) => {
      runOp((d) => opReviewFlag(d, flagId, resolved));
    },
    [runOp],
  );
  const inviteStaff = useCallback(
    (input: { name: string; email: string; role: StaffMember['role'] }, reason: string) =>
      runOp((d) => opInviteStaff(d, input, reason)),
    [runOp],
  );
  const updateStaffRole = useCallback(
    (id: string, role: StaffMember['role'], reason: string) =>
      runOp((d) => opUpdateStaffRole(d, id, role, reason)),
    [runOp],
  );
  const setStaffStatus = useCallback(
    (id: string, status: StaffStatus, reason: string) =>
      runOp((d) => opSetStaffStatus(d, id, status, reason)),
    [runOp],
  );
  const reviewKyc = useCallback(
    (id: string, decision: 'approved' | 'rejected', note: string) =>
      runOp((d) => opReviewKyc(d, id, decision, note)),
    [runOp],
  );
  const resolveTicket = useCallback(
    (id: string, reason: string) => runOp((d) => opResolveTicket(d, id, reason)),
    [runOp],
  );
  const sendSupportReply = useCallback(
    (kind: SupportQueueKind, id: string, body: string) => runOp((d) => opSendSupportReply(d, kind, id, body)),
    [runOp],
  );
  const resolveSupportItem = useCallback(
    (kind: SupportQueueKind, id: string, tag: SupportResolutionTag, note?: string) =>
      runOp((d) => opResolveSupportItem(d, kind, id, tag, note)),
    [runOp],
  );
  const submitSupportTicket = useCallback(
    (input: SubmitSupportTicketInput): StaffActionResult => {
      const result = opSubmitSupportTicket(dbRef.current, input);
      if (!result.ok) return { ok: false, error: result.error };
      if (result.next) setDb(result.next);
      if (result.toast) toast(result.toast.message, result.toast.tone);
      return { ok: true, id: result.id };
    },
    [toast],
  );
  const claimLocalDispute = useCallback(
    (id: string) => runOp((d) => opClaimLocalDispute(d, id)),
    [runOp],
  );

  /* ---------------- Tournament bracket actions (auto-confirm + async advancement) ---------------- */

  const reportBracketScore = useCallback(
    (tournamentId: string, matchId: string, myScore: number, oppScore: number): BracketActionResult => {
      const result = reportBracketScoreOp(dbRef.current, tournamentId, matchId, myScore, oppScore, Date.now());
      const roomKey = tournamentRoomKey(tournamentId, matchId);
      // Conflicting scores pause the fallback timer (deadline cleared) while the
      // Dispute Evidence Modal opens; scores, winner and status stay untouched.
      if (result.conflict && result.db) {
        const now = Date.now();
        const session = dbRef.current;
        const bracket = session.tournaments
          .find((item) => item.id === tournamentId)
          ?.bracket.find((item) => item.id === matchId);
        const reportedScore = bracket
          ? `${bracket.playerAScore ?? '—'}–${bracket.playerBScore ?? '—'}`
          : '—';
        const conflictReason = `Conflicting bracket score submission: ${session.profile.username} reported ${myScore}–${oppScore} while the reported score was ${reportedScore}.`;
        let nextDb = withPrivateSystemMessage(
          result.db,
          roomKey,
          `${session.profile.username} reported a different score ${myScore}–${oppScore} — score conflict.`,
          now,
        );
        nextDb = ensureStaffDisputeCaseForRoom(nextDb, {
          roomKey,
          source: 'score_conflict',
          conflictReason,
          actor: { id: session.profile.id, name: session.profile.username },
          now,
        }).db;
        setDb(nextDb);
      }
      if (result.ok && result.db) {
        const reportBody = result.instant
          ? `Matching score submitted ${myScore}–${oppScore} — match completed and winner advanced.`
          : `${dbRef.current.profile.username} submitted score ${myScore}–${oppScore}.`;
        setDb(withPrivateSystemMessage(result.db, roomKey, reportBody, Date.now()));
        toast(
          result.instant
            ? 'Matching score submitted. Both players agree — the winner advances instantly.'
            : `Score reported. If your opponent confirms or submits the same score, the winner advances instantly. Otherwise ${dbRef.current.rules.scoreConfirmMins}:00 fallback auto-confirm applies.`,
          'success',
        );
        notifyTournamentEvents(result.events ?? [], toast, autoStartNotifiedRef.current);
      }
      return result;
    },
    [toast],
  );

  const simulateOpponentBracketReport = useCallback(
    (tournamentId: string, matchId: string): BracketActionResult => {
      const result = simulateOpponentBracketReportOp(dbRef.current, tournamentId, matchId, Date.now());
      if (result.ok && result.db) {
        const reportBody = result.instant
          ? 'Matching score submitted — match completed and winner advanced.'
          : 'Opponent submitted a score — confirm or dispute.';
        setDb(
          withPrivateSystemMessage(
            result.db,
            tournamentRoomKey(tournamentId, matchId),
            reportBody,
            Date.now(),
          ),
        );
        toast(
          `Opponent reported a score. Confirm or submit the matching score for instant advancement — fallback auto-confirm in ${dbRef.current.rules.scoreConfirmMins}:00.`,
          'info',
        );
      }
      return result;
    },
    [toast],
  );

  const confirmBracketScore = useCallback(
    (tournamentId: string, matchId: string): BracketActionResult => {
      const result = confirmBracketScoreOp(dbRef.current, tournamentId, matchId, Date.now());
      if (result.ok && result.db) {
        setDb(
          withPrivateSystemMessage(
            result.db,
            tournamentRoomKey(tournamentId, matchId),
            `${dbRef.current.profile.username} confirmed the score — match completed and winner advanced.`,
            Date.now(),
          ),
        );
        toast('Score confirmed. Winner advances into the next bracket slot instantly — zero wait.', 'success');
        notifyTournamentEvents(result.events ?? [], toast, autoStartNotifiedRef.current);
      }
      return result;
    },
    [toast],
  );

  const simulateOpponentBracketConfirm = useCallback(
    (tournamentId: string, matchId: string): BracketActionResult => {
      const result = simulateOpponentBracketConfirmOp(dbRef.current, tournamentId, matchId, Date.now());
      if (result.ok && result.db) {
        setDb(
          withPrivateSystemMessage(
            result.db,
            tournamentRoomKey(tournamentId, matchId),
            'Opponent confirmed the score — match completed and winner advanced.',
            Date.now(),
          ),
        );
        toast('Opponent confirmed (instant release). Winner advances immediately — zero wait.', 'success');
        notifyTournamentEvents(result.events ?? [], toast, autoStartNotifiedRef.current);
      }
      return result;
    },
    [toast],
  );

  const submitBracketDispute = useCallback(
    (tournamentId: string, matchId: string, input: DisputeInput): BracketActionResult => {
      const current = dbRef.current;
      const now = Date.now();
      const roomKey = tournamentRoomKey(tournamentId, matchId);
      const result = disputeBracketScoreOp(current, tournamentId, matchId, input, now);
      if (result.ok && result.db) {
        const actor = { id: current.profile.id, name: current.profile.username };
        const cardReason = `Bracket dispute opened: ${input.reason} — ${input.details.trim().slice(0, 140)}`.trim();
        const existing = findDisputeForRoom(current, roomKey);
        const activeExisting = existing && isActiveDispute(existing) ? existing : null;
        const createdDispute = result.db.disputes.find(
          (item) => !current.disputes.some((previous) => previous.id === item.id),
        );
        let nextDb: AppDatabase = result.db;

        if (activeExisting) {
          // Dedupe: merge the freshly submitted evidence into the existing active case
          // created by a conflicting score or Call Admin / Dispute, then remove the duplicate.
          const mergedCase: DisputeCase = {
            ...activeExisting,
            reason: input.reason,
            details: input.details,
            vodUrl: input.vodUrl,
            vodTimestamp: input.vodTimestamp,
            evidenceFiles: input.evidenceFiles,
            messages: [
              ...activeExisting.messages,
              ...(createdDispute
                ? createdDispute.messages.filter((message) => message.sender !== 'system' && message.sender !== 'support')
                : []),
              {
                id: uid('dm'),
                sender: 'system',
                senderName: 'VANTA',
                body: `Bracket dispute evidence merged into deduplicated case ${activeExisting.id}.`,
                at: now,
              },
            ],
            staffCard: activeExisting.staffCard
              ? { ...activeExisting.staffCard, updatedAt: now }
              : {
                  id: uid('sdc'),
                  caseId: activeExisting.id,
                  roomKey,
                  matchId,
                  source: 'bracket_dispute',
                  conflictReason: cardReason,
                  createdAt: now,
                  updatedAt: now,
                },
          };
          nextDb = {
            ...nextDb,
            disputes: nextDb.disputes
              .filter((item) => !createdDispute || item.id !== createdDispute.id)
              .map((item) => (item.id === mergedCase.id ? mergedCase : item)),
            tournaments: nextDb.tournaments.map((tournament) =>
              tournament.id === tournamentId
                ? {
                    ...tournament,
                    bracket: tournament.bracket.map((bracketMatch) =>
                      bracketMatch.id === matchId ? { ...bracketMatch, disputeId: mergedCase.id } : bracketMatch,
                    ),
                  }
                : tournament,
            ),
          };
        } else if (createdDispute) {
          nextDb = {
            ...nextDb,
            disputes: nextDb.disputes.map((item) =>
              item.id === createdDispute.id
                ? {
                    ...item,
                    staffCard: {
                      id: uid('sdc'),
                      caseId: createdDispute.id,
                      roomKey,
                      matchId,
                      source: 'bracket_dispute' as const,
                      conflictReason: cardReason,
                      createdAt: now,
                      updatedAt: now,
                    },
                  }
                : item,
            ),
          };
        }

        nextDb = withPrivateSystemMessage(
          nextDb,
          roomKey,
          'Dispute opened — Admin notified. Chat stays open as evidence.',
          now,
        );
        nextDb = ensureStaffDisputeCaseForRoom(nextDb, {
          roomKey,
          source: 'bracket_dispute',
          conflictReason: cardReason,
          actor,
          now,
          flagId: activeAdminFlagFor(nextDb, roomKey)?.id,
        }).db;
        setDb(nextDb);
        toast(
          'Dispute submitted. The bracket match is frozen and staff will review the evidence — the winner advances or the match resets after a ruling.',
          'warn',
        );
      }
      return result;
    },
    [toast],
  );

  const requestMutualCancel = useCallback(
    (matchId: string): { ok: boolean; reason?: string } => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'in_progress') return { ok: false, reason: 'unavailable' };
      if (isTiebreakPending(match)) return { ok: false, reason: 'tiebreak' };
      if (match.mutualCancel?.requestedByMe) return { ok: false, reason: 'requested' };
      const opponent = findPlayer(match.opponentId);
      setDb((prev) => ({
        ...prev,
        matches: prev.matches.map((item) =>
          item.id === matchId && item.status === 'in_progress'
            ? {
                ...item,
                mutualCancel: {
                  requestedByMe: true,
                  requestedByOpponent: item.mutualCancel?.requestedByOpponent ?? false,
                },
              }
            : item,
        ),
      }));
      toast(
        `Mutual cancel requested. Waiting for ${opponent?.username ?? 'your opponent'} to agree — both players must accept for the 100% refund.`,
        'info',
      );
      return { ok: true };
    },
    [toast],
  );

  const withdrawMutualCancel = useCallback((matchId: string) => {
    setDb((prev) => ({
      ...prev,
      matches: prev.matches.map((item) =>
        item.id === matchId && item.status === 'in_progress' && item.mutualCancel && !item.mutualCancel.cancelledAt
          ? { ...item, mutualCancel: { ...item.mutualCancel, requestedByMe: false } }
          : item,
      ),
    }));
  }, []);

  const approveMutualCancel = useCallback(
    (matchId: string): { ok: boolean; cancelled?: boolean; reason?: string } => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'in_progress') return { ok: false, reason: 'unavailable' };
      if (isTiebreakPending(match)) return { ok: false, reason: 'tiebreak' };
      const state = match.mutualCancel;
      if (!state || (!state.requestedByMe && !state.requestedByOpponent)) return { ok: false, reason: 'none' };
      if (state.requestedByMe && state.requestedByOpponent) return { ok: true, cancelled: true };
      const now = Date.now();
      setDb((prev) => completeMutualCancel(prev, matchId, now));
      const refund = captainEscrowAmount(match);
      const teammateNote =
        match.team && match.team.teammateEntryPaid > 0
          ? ` + ${money(match.team.teammateEntryPaid)} returned to ${match.team.teammateUsername}'s wallet`
          : '';
      toast(`Mutual cancel complete. ${money(refund)} refunded in full${match.team ? ' to you' : ''}${teammateNote} — $0 fee.`, 'success');
      return { ok: true, cancelled: true };
    },
    [toast],
  );

  const simulateOpponentMutualCancel = useCallback(
    (matchId: string): { ok: boolean; cancelled?: boolean; reason?: string } => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'in_progress') return { ok: false, reason: 'unavailable' };
      if (isTiebreakPending(match)) return { ok: false, reason: 'tiebreak' };
      const state = match.mutualCancel;
      if (state?.requestedByOpponent) return { ok: true, cancelled: false };
      const now = Date.now();
      const opponent = findPlayer(match.opponentId);
      const opponentName = opponent?.username ?? 'Opponent';
      if (state?.requestedByMe) {
        setDb((prev) => completeMutualCancel(prev, matchId, now));
        const refund = captainEscrowAmount(match);
        const teammateNote =
          match.team && match.team.teammateEntryPaid > 0
            ? ` + ${money(match.team.teammateEntryPaid)} returned to ${match.team.teammateUsername}'s wallet`
            : '';
        toast(
          `${opponentName} agreed to the mutual cancel. ${money(refund)} refunded in full${match.team ? ' to you' : ''}${teammateNote} — $0 fee.`,
          'success',
        );
        return { ok: true, cancelled: true };
      }
      setDb((prev) => ({
        ...prev,
        matches: prev.matches.map((item) =>
          item.id === matchId && item.status === 'in_progress'
            ? { ...item, mutualCancel: { requestedByMe: false, requestedByOpponent: true } }
            : item,
        ),
      }));
      toast(
        `${opponentName} requested a mutual cancel. Approve it for an instant 100% refund ($0 fee).`,
        'info',
      );
      return { ok: true, cancelled: false };
    },
    [toast],
  );

  const declineMutualCancel = useCallback((matchId: string) => {
    setDb((prev) => ({
      ...prev,
      matches: prev.matches.map((item) =>
        item.id === matchId && item.status === 'in_progress' && item.mutualCancel && !item.mutualCancel.cancelledAt
          ? { ...item, mutualCancel: { requestedByMe: false, requestedByOpponent: false } }
          : item,
      ),
    }));
    toast('Mutual cancel declined. The match continues.', 'info');
  }, [toast]);

  /**
   * Sandbox simulator: jump the 2-hour H2H countdown to 00:00:00. When no
   * score has been submitted the match expires immediately with a 100% refund
   * to the original wallet buckets ($0 fee, no SR penalty).
   */
  const fastForwardMatchTimer = useCallback(
    (matchId: string): { ok: boolean; refund?: number; reason?: string } => {
      const current = dbRef.current;
      const match = current.matches.find((item) => item.id === matchId);
      if (!match || match.status !== 'in_progress') return { ok: false, reason: 'unavailable' };
      const now = Date.now();
      const outcome = expireUnplayedMatch(current, matchId, now);
      if (!outcome.expired) return { ok: false, reason: 'reported' };
      setDb(
        withPrivateSystemMessage(
          outcome.db,
          h2hRoomKey(matchId),
          'Match expired at 00:00 with no score reported — 100% refunded. Chat is now read-only.',
          now,
        ),
      );
      toast(
        `Sandbox: 2-hour timer jumped to 00:00:00 with no score reported. Match expired — ${money(outcome.refund)} refunded 100% to your original wallet buckets ($0 fee, no SR penalty).`,
        'info',
      );
      return { ok: true, refund: outcome.refund };
    },
    [toast],
  );

  const saveMatchRules = useCallback(
    (next: MatchRulesSettings, reason: string) => runOp((d) => opSaveMatchRules(d, next, reason)),
    [runOp],
  );
  const saveStateCompliance = useCallback(
    (next: StateComplianceSettings, reason: string) => runOp((d) => opSaveStateCompliance(d, next, reason)),
    [runOp],
  );
  const recordOwnerTransfer = useCallback(
    (input: OwnerTransferInput, reason: string) => runOp((d) => opRecordOwnerTransfer(d, input, reason)),
    [runOp],
  );
  const saveTreasurySettings = useCallback(
    (input: TreasurySettingsInput, reason: string) => runOp((d) => opSaveTreasurySettings(d, input, reason)),
    [runOp],
  );
  const saveOperatingExpense = useCallback(
    (input: OperatingExpenseInput, reason = '') => runOp((d) => opSaveOperatingExpense(d, input, reason)),
    [runOp],
  );
  const logCustodyBankBalance = useCallback(
    (input: CustodyBankReconciliationInput, reason = '') =>
      runOp((d) => opLogCustodyBankBalance(d, input, reason)),
    [runOp],
  );
  const logChargebackMtd = useCallback(
    (input: ChargebackMtdInput, reason = '') => runOp((d) => opLogChargebackMtd(d, input, reason)),
    [runOp],
  );
  const setW9VerificationStatus = useCallback(
    (userId: string, status: W9VerificationStatus, reason = '') =>
      runOp((d) => opSetW9VerificationStatus(d, userId, status, reason)),
    [runOp],
  );
  const submitW9 = useCallback(
    (input: W9SubmitInput) => runOp((d) => opSubmitW9(d, input)),
    [runOp],
  );
  const publishGameRulebook = useCallback(
    (input: PublishRulebookInput, reason: string) =>
      runOp((d) => opPublishGameRulebook(d, input, reason)),
    [runOp],
  );
  const deleteGameRulebook = useCallback(
    (gameId: string, formatName: string | null, reason: string) =>
      runOp((d) => opDeleteGameRulebook(d, gameId, formatName, reason)),
    [runOp],
  );
  const saveRulebookTemplate = useCallback(
    (sections: RulebookSection[], reason: string) =>
      runOp((d) => opSaveRulebookTemplate(d, sections, reason)),
    [runOp],
  );
  /** Pure evaluation of current geolocation + state permissions (no logging). */
  const geoAccess = useCallback(
    (kind: PaidAccessKind, opts: { poolMode?: PrizePoolMode | null } = {}) =>
      liveAccessFor(kind, opts.poolMode ?? null) ?? evaluateGeoAccess(db, kind, opts.poolMode ?? null),
    [db, liveGeoTick],
  );
  const actionCount = useMemo(
    () =>
      db.matches.filter(
        (match) =>
          match.status === 'awaiting_confirmation' && match.reportSubmittedBy === 'opponent',
      ).length,
    [db.matches],
  );

  /* ---------------- Dual-layer chat actions ---------------- */

  const sendPublicChatMessage = useCallback(
    (channelId: string, rawBody: string): ChatActionResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, error: blocked };
      const game = current.games.find((item) => item.id === channelId && item.status === 'active');
      if (!game) return { ok: false, error: 'This game channel is not active right now.' };
      const restriction = publicChatRestriction(current.chat, current.profile.id);
      if (restriction?.type === 'banned') return { ok: false, error: 'You are banned from public game chat.' };
      if (restriction?.type === 'muted') {
        const mins = Math.max(1, Math.ceil(((restriction.until ?? Date.now()) - Date.now()) / 60_000));
        return { ok: false, error: `You are muted in public game chat for ${mins} more minute${mins === 1 ? '' : 's'}.` };
      }
      const checked = validatePublicChatText(rawBody);
      if (!checked.ok) return { ok: false, error: checked.error };
      const now = Date.now();
      const slow = publicSlowModeLeft(current.chat.publicMessages, current.profile.id, now);
      if (slow > 0) return { ok: false, error: `Slow mode is on: wait ${slow}s before sending another message.` };
      const message: PublicChatMessage = {
        id: uid('pm'),
        channelId,
        authorId: current.profile.id,
        authorName: current.profile.username,
        authorRole: current.viewRole !== 'player' ? 'admin' : 'user',
        body: checked.text,
        createdAt: now,
        lfg: null,
      };
      setDb((prev) => ({
        ...prev,
        chat: { ...prev.chat, publicMessages: [message, ...prev.chat.publicMessages] },
      }));
      return { ok: true };
    },
    [],
  );

  const postLfgCard = useCallback(
    (
      channelId: string,
      input: { kind: LfgKind; format: string; input: string; wagerLabel: string; entryFee: number; targetName?: string | null },
    ): ChatActionResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, error: blocked };
      const game = current.games.find((item) => item.id === channelId && item.status === 'active');
      if (!game) return { ok: false, error: 'This game channel is not active right now.' };
      const restriction = publicChatRestriction(current.chat, current.profile.id);
      if (restriction?.type === 'banned') return { ok: false, error: 'You are banned from public game chat.' };
      if (restriction?.type === 'muted') {
        const mins = Math.max(1, Math.ceil(((restriction.until ?? Date.now()) - Date.now()) / 60_000));
        return { ok: false, error: `You are muted in public game chat for ${mins} more minute${mins === 1 ? '' : 's'}.` };
      }
      const format = input.format.trim().slice(0, 70);
      if (format.length < 2) return { ok: false, error: 'Choose a format for your post.' };
      if (!LFG_INPUT_OPTIONS.includes(input.input as (typeof LFG_INPUT_OPTIONS)[number])) {
        return { ok: false, error: 'Choose a console or input.' };
      }
      const wager = LFG_WAGER_OPTIONS.find((item) => item.label === input.wagerLabel && item.entryFee === input.entryFee);
      if (!wager) return { ok: false, error: 'Choose an entry option.' };
      if (input.kind !== 'challenge' && input.kind !== 'squad') return { ok: false, error: 'Choose a post type.' };
      const now = Date.now();
      const slow = publicSlowModeLeft(current.chat.publicMessages, current.profile.id, now);
      if (slow > 0) return { ok: false, error: `Slow mode is on: wait ${slow}s before posting again.` };
      const lfg: LfgPost = {
        id: uid('lfg'),
        kind: input.kind,
        format,
        input: input.input,
        wagerLabel: wager.label,
        entryFee: wager.entryFee,
        status: 'open',
        creatorId: current.profile.id,
        creatorName: current.profile.username,
        targetName: input.targetName?.trim() || null,
        filledBy: null,
        filledAt: null,
        matchId: null,
      };
      const message: PublicChatMessage = {
        id: uid('pm'),
        channelId,
        authorId: current.profile.id,
        authorName: current.profile.username,
        authorRole: current.viewRole !== 'player' ? 'admin' : 'user',
        body: `${lfg.kind === 'squad' ? 'Looking for squad' : 'Challenge posted'} · ${lfg.format}`,
        createdAt: now,
        lfg,
      };
      setDb((prev) => ({
        ...prev,
        chat: { ...prev.chat, publicMessages: [message, ...prev.chat.publicMessages] },
      }));
      return { ok: true };
    },
    [],
  );

  const acceptLfgChallenge = useCallback((messageId: string): ChatActionResult => {
    const current = dbRef.current;
    const blocked = accountBlockReason(current);
    if (blocked) return { ok: false, error: blocked };
    if (!ensurePrePlayOnboarding()) {
      return { ok: false, error: 'Complete the 2-Step Pre-Play Onboarding before accepting a challenge.' };
    }
    const message = current.chat.publicMessages.find((item) => item.id === messageId);
    const lfg = message?.lfg;
    if (!message || !lfg) return { ok: false, error: 'This challenge is no longer available.' };
    if (lfg.kind !== 'challenge') return { ok: false, error: 'Use Join Squad for this post.' };
    if (lfg.status === 'filled') return { ok: false, error: 'This challenge is already filled.' };
    if (lfg.creatorId === current.profile.id || lfg.creatorName === current.profile.username) {
      return { ok: false, error: 'You cannot accept your own challenge.' };
    }
    if (lfg.targetName && lfg.targetName.toLowerCase() !== current.profile.username.toLowerCase()) {
      return { ok: false, error: `This challenge was sent directly to @${lfg.targetName}.` };
    }
    const restriction = publicChatRestriction(current.chat, current.profile.id);
    if (restriction?.type === 'banned') return { ok: false, error: 'You are banned from public game chat.' };
    const creatorBanned = current.chat.bans.some(
      (item) => item.userId === lfg.creatorId || item.username.toLowerCase() === lfg.creatorName.toLowerCase(),
    );
    if (creatorBanned) {
      return { ok: false, error: 'This challenge is unavailable — the author is banned from public game chat.' };
    }
    const game = current.games.find((item) => item.id === message.channelId && item.status === 'active');
    if (!game) return { ok: false, error: 'This game channel is not active right now.' };
    const opponent =
      findPlayer(lfg.creatorId) ?? MOCK_PLAYERS.find((item) => item.username.toLowerCase() === lfg.creatorName.toLowerCase());
    if (!opponent) return { ok: false, error: 'The player who posted this challenge is unavailable.' };
    const formatConfig = resolveLfgFormat(current, game.id, lfg.format);
    if (!formatConfig) return { ok: false, error: 'No active format is available for this game.' };
    const entryFee = Math.max(0, lfg.entryFee);
    if (entryFee > 0) {
      const geo = guardPaidAction('paid_h2h', null, 'accept_h2h');
      if (!geo.allowed) return { ok: false, error: geo.message || 'Paid Head-to-Head is not available in your state.' };
    }
    const gamertagBlock = gamertagBlockReason(current.profile, game);
    if (gamertagBlock) return { ok: false, error: gamertagBlock };
    const preview = spendPreview(current.wallet, entryFee);
    if (entryFee > 0 && !preview.ok) {
      return { ok: false, error: 'Not enough Play Credits or Available Cash to cover this challenge entry.' };
    }
    const split: SpendSplit | null =
      entryFee > 0
        ? { unplayedDeposit: preview.unplayedDeposit, playCredits: preview.playCredits, cash: preview.cash }
        : null;
    const platformInfo = platformForLfgInput(game, lfg.input);
    const matchId = uid('m');
    const roomCode = makeRoomCode();
    const match = buildMatch({
      id: matchId,
      opponentId: opponent.id,
      isCustomOpen: false,
      game: game.id,
      platform: platformInfo.platform,
      platforms: platformInfo.platforms,
      format: formatConfig.name,
      entryFee,
      status: 'in_progress',
      roomCode,
      settings: current.settings,
      formatConfig,
      rules: current.rules,
      spend: split,
    });
    const now = Date.now();
    const tx =
      split && entryFee > 0
        ? makeEntryTx(`Match entry · ${game.shortName}`, `${formatConfig.name} · vs ${opponent.username} · ${roomCode}`, entryFee, split)
        : null;
    const updatedMessages = current.chat.publicMessages.map((item) =>
      item.id === messageId && item.lfg
        ? {
            ...item,
            lfg: {
              ...item.lfg,
              status: 'filled' as const,
              filledBy: current.profile.username,
              filledAt: now,
              matchId,
            },
          }
        : item,
    );
    let nextDb: AppDatabase = {
      ...current,
      matches: [match, ...current.matches],
      wallet: split ? payEntry(current.wallet, split) : current.wallet,
      transactions: tx ? [tx, ...current.transactions] : current.transactions,
      chat: { ...current.chat, publicMessages: updatedMessages },
    };
    nextDb = withPrivateSystemMessage(
      nextDb,
      h2hRoomKey(matchId),
      `Match started — private room created from ${channelLabel(game)} LFG challenge.`,
      now,
    );
    setDb(nextDb);
    toast(`Challenge accepted. Your match room with ${opponent.username} is live.`, 'success');
    return { ok: true, matchId };
  }, [guardPaidAction, toast]);

  const joinLfgSquad = useCallback(
    (messageId: string): ChatActionResult => {
      const current = dbRef.current;
      const blocked = accountBlockReason(current);
      if (blocked) return { ok: false, error: blocked };
      if (!ensurePrePlayOnboarding()) {
        return { ok: false, error: 'Complete the 2-Step Pre-Play Onboarding before joining a squad.' };
      }
      const message = current.chat.publicMessages.find((item) => item.id === messageId);
      const lfg = message?.lfg;
      if (!message || !lfg) return { ok: false, error: 'This squad post is no longer available.' };
      if (lfg.kind !== 'squad') return { ok: false, error: 'Use Accept Challenge for this post.' };
      if (lfg.status === 'filled') return { ok: false, error: 'This squad is already full.' };
      if (lfg.creatorId === current.profile.id || lfg.creatorName === current.profile.username) {
        return { ok: false, error: 'You cannot join your own squad post.' };
      }
      if (lfg.targetName && lfg.targetName.toLowerCase() !== current.profile.username.toLowerCase()) {
        return { ok: false, error: `This invite was sent directly to @${lfg.targetName}.` };
      }
      const restriction = publicChatRestriction(current.chat, current.profile.id);
      if (restriction?.type === 'banned') return { ok: false, error: 'You are banned from public game chat.' };
      const creatorBanned = current.chat.bans.some(
        (item) => item.userId === lfg.creatorId || item.username.toLowerCase() === lfg.creatorName.toLowerCase(),
      );
      if (creatorBanned) {
        return { ok: false, error: 'This squad post is unavailable — the author is banned from public game chat.' };
      }
      const now = Date.now();
      setDb((prev) => ({
        ...prev,
        chat: {
          ...prev.chat,
          publicMessages: prev.chat.publicMessages.map((item) =>
            item.id === messageId && item.lfg
              ? {
                  ...item,
                  lfg: {
                    ...item.lfg,
                    status: 'filled' as const,
                    filledBy: current.profile.username,
                    filledAt: now,
                    matchId: null,
                  },
                }
              : item,
          ),
        },
      }));
      toast(`You joined ${lfg.creatorName}'s squad for ${lfg.format} (${lfg.input}).`, 'success');
      return { ok: true };
    },
    [toast],
  );

  const reportChatMessage = useCallback(
    (input: { messageId: string; reason: string; details: string }): ChatActionResult => {
      const current = dbRef.current;
      const message = current.chat.publicMessages.find((item) => item.id === input.messageId);
      if (!message) return { ok: false, error: 'This message no longer exists.' };
      if (message.authorId === current.profile.id) return { ok: false, error: 'You cannot report your own message.' };
      if (
        current.chat.reports.some(
          (item) =>
            item.messageId === input.messageId &&
            item.reporterId === current.profile.id &&
            item.status === 'open',
        )
      ) {
        return { ok: false, error: 'You already reported this message. Admins will review it.' };
      }
      const now = Date.now();
      const report = {
        id: uid('cr'),
        messageId: message.id,
        channelId: message.channelId,
        reporterId: current.profile.id,
        reporterName: current.profile.username,
        reportedUserId: message.authorId,
        reportedUsername: message.authorName,
        reason: input.reason,
        details: input.details.trim().slice(0, 300),
        createdAt: now,
        status: 'open' as const,
        resolvedBy: null,
        resolvedAt: null,
        resolution: null,
      };
      setDb((prev) => ({ ...prev, chat: { ...prev.chat, reports: [report, ...prev.chat.reports] } }));
      toast(`Report submitted for ${message.authorName}. Admins will review it.`, 'warn');
      return { ok: true };
    },
    [toast],
  );

  const moderateChatUser = useCallback(
    (input: {
      userId: string;
      username: string;
      action: 'mute' | 'ban' | 'unmute' | 'unban' | 'resolve_report' | 'dismiss_report';
      durationMins?: number;
      reason?: string;
      reportId?: string;
    }): StaffActionResult => {
      const current = dbRef.current;
      if (!can(current.viewRole, 'chat.moderate')) {
        return { ok: false, error: 'Chat moderation requires an Admin, Manager or Support role.' };
      }
      const now = Date.now();
      if (input.action === 'mute') {
        const minutes = Math.max(1, Math.round(input.durationMins ?? 60));
        const mute = {
          id: uid('cmute'),
          userId: input.userId,
          username: input.username,
          channelId: null,
          mutedUntil: now + minutes * 60_000,
          mutedBy: current.profile.username,
          reason: input.reason?.trim() || 'Disruptive public chat behavior.',
          createdAt: now,
        };
        setDb((prev) => ({
          ...prev,
          chat: {
            ...prev.chat,
            mutes: [mute, ...prev.chat.mutes.filter((item) => item.userId !== input.userId)],
          },
        }));
        toast(`${input.username} muted in public game chats for ${minutes} minute${minutes === 1 ? '' : 's'}.`, 'success');
        return { ok: true, id: mute.id };
      }
      if (input.action === 'ban') {
        if (current.chat.bans.some((item) => item.userId === input.userId)) return { ok: true };
        const ban = {
          id: uid('cban'),
          userId: input.userId,
          username: input.username,
          bannedBy: current.profile.username,
          reason: input.reason?.trim() || 'Serious or repeated public chat rule breaks.',
          createdAt: now,
        };
        setDb((prev) => ({
          ...prev,
          chat: {
            ...prev.chat,
            bans: [ban, ...prev.chat.bans],
            mutes: prev.chat.mutes.filter((item) => item.userId !== input.userId),
          },
        }));
        toast(`${input.username} banned from public game chats.`, 'warn');
        return { ok: true, id: ban.id };
      }
      if (input.action === 'unmute') {
        setDb((prev) => ({
          ...prev,
          chat: { ...prev.chat, mutes: prev.chat.mutes.filter((item) => item.userId !== input.userId) },
        }));
        toast(`${input.username} unmuted in public game chats.`, 'success');
        return { ok: true };
      }
      if (input.action === 'unban') {
        setDb((prev) => ({
          ...prev,
          chat: { ...prev.chat, bans: prev.chat.bans.filter((item) => item.userId !== input.userId) },
        }));
        toast(`${input.username} unbanned from public game chats.`, 'success');
        return { ok: true };
      }
      if (input.action === 'resolve_report' || input.action === 'dismiss_report') {
        if (!input.reportId) return { ok: false, error: 'Missing report id.' };
        const status = input.action === 'resolve_report' ? 'resolved' : 'dismissed';
        setDb((prev) => ({
          ...prev,
          chat: {
            ...prev.chat,
            reports: prev.chat.reports.map((item) =>
              item.id === input.reportId
                ? {
                    ...item,
                    status,
                    resolvedBy: current.profile.username,
                    resolvedAt: now,
                    resolution: input.reason?.trim() || null,
                  }
                : item,
            ),
          },
        }));
        toast(`Report ${status}.`, 'success');
        return { ok: true };
      }
      return { ok: false, error: 'Unknown moderation action.' };
    },
    [toast],
  );

  const sendPrivateChatMessage = useCallback(
    (
      roomKey: string,
      input: {
        body: string;
        proofUrl?: string | null;
        proofType?: 'twitch' | 'youtube' | 'image' | null;
        proofImage?: string | null;
      },
    ): ChatActionResult => {
      const current = dbRef.current;
      if (!current.chat) return { ok: false, error: 'Chat is not initialized.' };
      const meta = resolveChatRoomMeta(current, roomKey);
      if (!meta) return { ok: false, error: 'Match chat room not found.' };
      const viewingAsStaff = current.viewRole !== 'player';
      if (!meta.participant && !viewingAsStaff) {
        return { ok: false, error: 'Only the competing players and admins can access this match chat.' };
      }
      if (isChatLocked(meta.status)) {
        return { ok: false, error: 'This match has ended. Chat is closed and read-only.' };
      }
      if (meta.status === 'scheduled') return { ok: false, error: 'Chat opens when the match starts.' };
      // Support staff (Support, Manager, HR, Owner) may post [ADMIN] replies in
      // disputed rooms and in flagged / staff-card-linked Private Match Chats.
      const hasActiveSupport =
        Boolean(activeAdminFlagFor(current, roomKey)) ||
        staffCardsForRoom(current, roomKey).some((bundle) => !bundle.resolved);
      if (!meta.participant && viewingAsStaff && meta.status !== 'disputed' && !hasActiveSupport) {
        return {
          ok: false,
          error: 'Admins can send messages in match chat when the match is disputed or support is requested.',
        };
      }
      let body = (input.body ?? '').replace(/\s+/g, ' ').trim();
      if (body.length > MAX_PRIVATE_CHAT_LENGTH) {
        return { ok: false, error: `Keep match chat messages under ${MAX_PRIVATE_CHAT_LENGTH} characters.` };
      }
      let proofUrl = input.proofUrl?.trim() || null;
      let proofType: 'twitch' | 'youtube' | 'image' | null = input.proofType ?? null;
      const proofImage = input.proofImage ?? null;
      if (proofImage) {
        if (!proofImage.startsWith('data:image/')) return { ok: false, error: 'Only image files can be attached as proof.' };
        if (proofImage.length > 500_000) return { ok: false, error: 'Proof image is too large. Use an image under 350 KB.' };
        proofType = 'image';
        proofUrl = null;
      } else if (proofUrl) {
        const checked = validateProofLink(proofUrl);
        if (!checked.ok) return { ok: false, error: checked.error };
        proofUrl = checked.url;
        proofType = checked.proofType;
      } else {
        const linkMatch = body.match(/(?:https?:\/\/|www\.)\S+/i);
        if (linkMatch) {
          const checked = validateProofLink(linkMatch[0]);
          if (!checked.ok) return { ok: false, error: 'Only Twitch or YouTube proof links can be shared in match chat.' };
          proofUrl = checked.url;
          proofType = checked.proofType;
          const remaining = body.replace(linkMatch[0], '').replace(/\s+/g, ' ').trim();
          if (!remaining) body = '';
        }
      }
      if (!body && !proofUrl && !proofImage) {
        return { ok: false, error: 'Write a message or attach a proof link/image.' };
      }
      const staffPosting = viewingAsStaff && (meta.status === 'disputed' || hasActiveSupport);
      const senderRole = staffPosting ? 'admin' : 'player';
      const senderIdentity = staffPosting
        ? staffActor(current, current.viewRole)
        : { id: current.profile.id, name: current.profile.username };
      const now = Date.now();
      const message: PrivateChatMessage = {
        id: uid('pc'),
        roomKey,
        senderId: senderIdentity.id,
        senderName: senderIdentity.name,
        senderRole,
        body,
        kind: proofUrl || proofImage ? ('proof' as const) : ('text' as const),
        ...(proofUrl ? { proofUrl, proofType } : {}),
        ...(proofImage ? { proofImage, proofType: 'image' as const } : {}),
        createdAt: now,
      };
      setDb((prev) => ({
        ...prev,
        chat: {
          ...prev.chat,
          privateMessages: {
            ...prev.chat.privateMessages,
            [roomKey]: [...(prev.chat.privateMessages[roomKey] ?? []), message],
          },
        },
      }));
      return { ok: true };
    },
    [],
  );

  const flagPrivateChatForAdmin = useCallback(
    (roomKey: string, note?: string): ChatActionResult => {
      const current = dbRef.current;
      const meta = resolveChatRoomMeta(current, roomKey);
      if (!meta) return { ok: false, error: 'Match chat room not found.' };
      if (!meta.participant && current.viewRole === 'player') {
        return { ok: false, error: 'Only the competing players and admins can access this match chat.' };
      }
      const actor = { id: current.profile.id, name: current.profile.username };
      const existing = activeAdminFlagFor(current, roomKey);
      if (existing) {
        // Dedupe: repeated Call Admin / Dispute clicks reuse the single active case/thread,
        // and self-heal the staff-only card if it is missing.
        const ensured = ensureStaffDisputeCaseForRoom(current, {
          roomKey,
          source: 'call_admin',
          conflictReason: existing.note,
          actor,
          flagId: existing.id,
        });
        if (ensured.db !== current) setDb(ensured.db);
        return { ok: true };
      }
      const now = Date.now();
      const cleanNote = (note ?? '').trim() || 'Player requested admin support in match chat.';
      const flag: ChatAdminFlag = {
        id: uid('cflag'),
        roomKey,
        requestedBy: current.profile.id,
        requestedByName: current.profile.username,
        note: cleanNote,
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
        disputeCaseId: null,
        source: 'call_admin',
      };
      let nextDb: AppDatabase = {
        ...current,
        chat: { ...current.chat, adminFlags: [flag, ...current.chat.adminFlags] },
      };
      nextDb = withPrivateSystemMessage(
        nextDb,
        roomKey,
        `Admin requested by ${current.profile.username} — support notified.`,
        now,
      );
      // Automatically create/attach the internal staff-only dispute card + case.
      nextDb = ensureStaffDisputeCaseForRoom(nextDb, {
        roomKey,
        source: 'call_admin',
        conflictReason: cleanNote,
        actor,
        now,
        flagId: flag.id,
      }).db;
      setDb(nextDb);
      toast('Admin notified. Support can join this match chat to review the evidence.', 'info');
      return { ok: true };
    },
    [toast],
  );

  const resolvePrivateChatFlag = useCallback(
    (flagId: string): StaffActionResult => {
      const current = dbRef.current;
      if (!can(current.viewRole, 'chat.moderate')) {
        return { ok: false, error: 'Chat moderation requires an Admin, Manager or Support role.' };
      }
      const flag = current.chat.adminFlags.find((item) => item.id === flagId && !item.resolvedAt);
      if (!flag) return { ok: false, error: 'Support flag not found.' };
      const now = Date.now();
      let nextDb: AppDatabase = {
        ...current,
        chat: {
          ...current.chat,
          adminFlags: current.chat.adminFlags.map((item) =>
            item.id === flagId
              ? { ...item, resolvedAt: now, resolvedBy: current.profile.username }
              : item,
          ),
        },
      };
      if (resolveChatRoomMeta(nextDb, flag.roomKey)) {
        nextDb = withPrivateSystemMessage(
          nextDb,
          flag.roomKey,
          `Admin ${current.profile.username} resolved the support request.`,
          now,
        );
      }
      setDb(nextDb);
      toast('Support request marked resolved.', 'success');
      return { ok: true };
    },
    [toast],
  );

  const ensurePrivateChatIntro = useCallback((roomKey: string, body: string) => {
    setDb((prev) => {
      if (!prev.chat) return prev;
      const existing = prev.chat.privateMessages[roomKey] ?? [];
      if (existing.length === 0) return withPrivateSystemMessage(prev, roomKey, body, Date.now());
      const last = existing[existing.length - 1];
      // A reserved room that just went live gets its "Match started" event once.
      if (
        body.startsWith('Match started') &&
        last.kind === 'system' &&
        /reserved/i.test(last.body)
      ) {
        return withPrivateSystemMessage(prev, roomKey, body, Date.now());
      }
      return prev;
    });
  }, []);

  const value = useMemo<AppContextValue>(
    () => ({
      db,
      profile: db.profile,
      toasts,
      ui,
      actionCount,
      toast,
      dismissToast,
      completeOnboarding,
      completeStreamCheck,
      dismissLaunchChecklist,
      resetDemo,
      setLinkedAccount,
      openDeposit,
      closeDeposit,
      ensurePrePlayOnboarding,
      closePrePlayOnboarding,
      completePrePlayOnboarding,
      publishPlatformTerms,
      openWithdraw,
      closeWithdraw,
      openProfile,
      closeProfile,
      openVip,
      closeVip,
      saveMonetizationSettings,
      saveMatchRules,
      saveStateCompliance,
      recordOwnerTransfer,
      saveTreasurySettings,
      saveOperatingExpense,
      logCustodyBankBalance,
      logChargebackMtd,
      setW9VerificationStatus,
      submitW9,
      publishGameRulebook,
      deleteGameRulebook,
      saveRulebookTemplate,
      geoAccess,
      checkPaidAccess,
      closeGeoNotice,
      showGeoNotice,
      setGeoSimulation,
      verifyWithDeviceGps,
      subscribeVip,
      cancelVip,
      applyCreatorPartner,
      updateCreatorCode,
      saveCreatorPartnerTerms,
      setTestLoginPersona,
      reviewCreatorApplication,
      upsertCreatorPartner,
      setCreatorPartnerStatus,
      acceptQuickMatch,
      acceptChallenge,
      requestChallengeJoin,
      createCustomMatch,
      createTeamMatch,
      acceptTeammateInvite,
      declineTeammateInvite,
      cancelTeamInvite,
      expireTeammateInviteNow,
      cancelOpenMatch,
      simulateOpponentAccept,
      simulateOpponentJoinRequest,
      approveJoinRequest,
      declineJoinRequest,
      submitScore,
      submitTiebreakDamage,
      confirmScore,
      simulateOpponentConfirm,
      fastForwardMatchTimer,
      requestMutualCancel,
      withdrawMutualCancel,
      simulateOpponentMutualCancel,
      approveMutualCancel,
      declineMutualCancel,
      submitDispute,
      toggleStreamReady,
      enterTournament,
      sendDuoTournamentInvite,
      acceptDuoTournamentInvite,
      declineDuoTournamentInvite,
      cancelDuoTournamentInvite,
      fundDuoPartnerWallet,
      viewingAsPartnerId,
      setViewingAsPartnerId,
      markNotificationsRead,
      reportBracketScore,
      simulateOpponentBracketReport,
      confirmBracketScore,
      simulateOpponentBracketConfirm,
      submitBracketDispute,
      sendPublicChatMessage,
      postLfgCard,
      acceptLfgChallenge,
      joinLfgSquad,
      reportChatMessage,
      moderateChatUser,
      sendPrivateChatMessage,
      flagPrivateChatForAdmin,
      resolvePrivateChatFlag,
      ensurePrivateChatIntro,
      clearPendingTransaction,
      recordDeposit,
      submitWithdrawal,
      viewRole: db.viewRole,
      setViewRole,
      allowed,
      gameOf,
      formatsOf,
      formatOf,
      savePlatformSettings,
      setCircuitBreaker,
      updateEmergencyMessage,
      upsertGame,
      upsertFormat,
      deleteFormat,
      upsertTournamentTemplate,
      createTournament,
      setTournamentStatus,
      reviewWithdrawal,
      resolveDispute,
      confirmCheater,
      logWithdrawalGeoHold,
      issueEnforcement,
      reviewFlag,
      inviteStaff,
      updateStaffRole,
      setStaffStatus,
      reviewKyc,
      resolveTicket,
      sendSupportReply,
      resolveSupportItem,
      submitSupportTicket,
      claimLocalDispute,
    }),
    [
      db,
      toasts,
      ui,
      actionCount,
      toast,
      dismissToast,
      completeOnboarding,
      completeStreamCheck,
      dismissLaunchChecklist,
      resetDemo,
      setLinkedAccount,
      openDeposit,
      closeDeposit,
      ensurePrePlayOnboarding,
      closePrePlayOnboarding,
      completePrePlayOnboarding,
      publishPlatformTerms,
      openWithdraw,
      closeWithdraw,
      openProfile,
      closeProfile,
      openVip,
      closeVip,
      saveMonetizationSettings,
      saveMatchRules,
      saveStateCompliance,
      recordOwnerTransfer,
      saveTreasurySettings,
      saveOperatingExpense,
      logCustodyBankBalance,
      logChargebackMtd,
      setW9VerificationStatus,
      submitW9,
      publishGameRulebook,
      deleteGameRulebook,
      saveRulebookTemplate,
      geoAccess,
      checkPaidAccess,
      closeGeoNotice,
      showGeoNotice,
      setGeoSimulation,
      verifyWithDeviceGps,
      subscribeVip,
      cancelVip,
      applyCreatorPartner,
      updateCreatorCode,
      saveCreatorPartnerTerms,
      setTestLoginPersona,
      reviewCreatorApplication,
      upsertCreatorPartner,
      setCreatorPartnerStatus,
      acceptQuickMatch,
      acceptChallenge,
      requestChallengeJoin,
      createCustomMatch,
      createTeamMatch,
      acceptTeammateInvite,
      declineTeammateInvite,
      cancelTeamInvite,
      expireTeammateInviteNow,
      cancelOpenMatch,
      simulateOpponentAccept,
      simulateOpponentJoinRequest,
      approveJoinRequest,
      declineJoinRequest,
      submitScore,
      submitTiebreakDamage,
      confirmScore,
      simulateOpponentConfirm,
      fastForwardMatchTimer,
      requestMutualCancel,
      withdrawMutualCancel,
      simulateOpponentMutualCancel,
      approveMutualCancel,
      declineMutualCancel,
      submitDispute,
      toggleStreamReady,
      enterTournament,
      sendDuoTournamentInvite,
      acceptDuoTournamentInvite,
      declineDuoTournamentInvite,
      cancelDuoTournamentInvite,
      fundDuoPartnerWallet,
      viewingAsPartnerId,
      setViewingAsPartnerId,
      markNotificationsRead,
      reportBracketScore,
      simulateOpponentBracketReport,
      confirmBracketScore,
      simulateOpponentBracketConfirm,
      submitBracketDispute,
      sendPublicChatMessage,
      postLfgCard,
      acceptLfgChallenge,
      joinLfgSquad,
      reportChatMessage,
      moderateChatUser,
      sendPrivateChatMessage,
      flagPrivateChatForAdmin,
      resolvePrivateChatFlag,
      ensurePrivateChatIntro,
      sendSupportReply,
      resolveSupportItem,
      submitSupportTicket,
      claimLocalDispute,
      clearPendingTransaction,
      recordDeposit,
      submitWithdrawal,
      db.viewRole,
      setViewRole,
      allowed,
      gameOf,
      formatsOf,
      formatOf,
      savePlatformSettings,
      setCircuitBreaker,
      updateEmergencyMessage,
      upsertGame,
      upsertFormat,
      deleteFormat,
      upsertTournamentTemplate,
      createTournament,
      setTournamentStatus,
      reviewWithdrawal,
      resolveDispute,
      confirmCheater,
      logWithdrawalGeoHold,
      issueEnforcement,
      reviewFlag,
      inviteStaff,
      updateStaffRole,
      setStaffStatus,
      reviewKyc,
      resolveTicket,
      sendSupportReply,
      resolveSupportItem,
      submitSupportTicket,
      claimLocalDispute,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
