import type { AppDatabase } from '../types';

/**
 * Display label for a backend `format_name` value. New rows store
 * "1v1 Match" / "2v2 Match"; rows written before the skill-competition copy
 * update may still say "… Wager", so those read "… Match" here.
 */
export function formatNameLabel(name: string | null | undefined, fallback = 'Standard'): string {
  return (name || fallback).replace(/\bwagers?\b/gi, (word) => (/^W/.test(word) ? 'Match' : 'match'));
}

function matchCase(source: string, replacement: string): string {
  const letters = source.replace(/[^A-Za-z]/g, '');
  if (letters && letters === letters.toUpperCase()) return replacement.toUpperCase();
  if (/^[A-Z]/.test(source.trim())) return replacement.charAt(0).toUpperCase() + replacement.slice(1);
  return replacement;
}

function phrase(text: string, pattern: RegExp, replacement: string): string {
  return text.replace(pattern, (match) => matchCase(match, replacement));
}

/**
 * Legacy gambling wording that can still live in saved demo records (localStorage)
 * or in free-text columns of rows created before the 2026-12-24 terminology sweep.
 * Rules run in order: specific phrases first, generic word swaps last.
 */
const LEGACY_COPY_RULES: Array<[RegExp, string]> = [
  // Catalog and rules wording
  [/\bdynamic-pot paid\b/gi, 'dynamic prize pool'],
  [/\bsplit-staking\b/gi, 'splitting entry fees'],
  [/\brng seed\b/gi, 'simulation seed'],
  [/\bhouse odds\b/gi, 'player skill'],
  [/\bbankroll\b/gi, 'account balance'],
  [/\bmyPark \/ ante-up\b/gi, 'MyPark / MyCourt'],
  [/\bpark, mycourt, or ante-up\b/gi, 'Park, MyCourt, or Pro-Am'],
  [/\bante-up\b/gi, 'MyCourt'],
  [/\bgood luck\b/gi, 'good games'],
  [/\bcash out\b/gi, 'withdraw'],

  // Prize wording (money won)
  [/\bnet winner payout\b/gi, 'net winner prize'],
  [/\bwinner payouts\b/gi, 'winner prizes'],
  [/\bwinner payout\b/gi, 'winner prize'],
  [/\bnet team winnings\b/gi, 'net team prize'],
  [/\bnet winnings are\b/gi, 'net prize is'],
  [/\bnet winnings will be\b/gi, 'net prize will be'],
  [/\bnet winnings if\b/gi, 'net prize if'],
  [/\bnet winnings\b/gi, 'net prize'],
  [/\bteammate winnings\b/gi, 'teammate prize'],
  [/\bteam winnings\b/gi, 'team prize'],
  [/\bmatch winnings\b/gi, 'match prize'],
  [/\btournament winnings\b/gi, 'tournament prize'],
  [/\bprize pool payouts?\b/gi, 'cash prize'],
  [/\bprize payouts?\b/gi, 'prize payment'],
  [/\btotal (?:match )?pot\b/gi, 'total prize pool'],
  [/\bmatch pot\b/gi, 'match prize pool'],
  [/\bautomatic payout is frozen\b/gi, 'automatic prize release is frozen'],
  [/\bpayout is frozen\b/gi, 'prize release is frozen'],
  [/\bpayouts are placed on hold\b/gi, 'prizes are placed on hold'],
  [/\bpayouts? (?:are|stay) held\b/gi, 'prize payments are held'],
  [/\bpayouts stay on hold\b/gi, 'prize payments stay on hold'],
  [/\bbefore payout\b/gi, 'before prize release'],
  [/\buntil payouts settle\b/gi, 'until prizes are paid'],
  [/\bpayout and skill rating\b/gi, 'prize and skill rating'],
  [/\bpayout splits\b/gi, 'prize splits'],
  [/\bpayouts? split\b/gi, 'prize split'],
  [/\bpayout shares\b/gi, 'prize shares'],
  [/\bpayouts? share\b/gi, 'prize share'],
  [/\bpayouts? terms\b/gi, 'prize split terms'],
  [/\bpayout percentages\b/gi, 'prize percentages'],
  [/\bpayouts? percentage\b/gi, 'prize percentage'],
  [/\bpayout previews\b/gi, 'prize previews'],
  [/\bpayouts? preview\b/gi, 'prize preview'],
  [/\bpayout breakdowns\b/gi, 'prize breakdowns'],
  [/\bpayouts? breakdown\b/gi, 'prize breakdown'],
  [/\bpayout buckets\b/gi, 'reward buckets'],
  [/\bpayouts? bucket\b/gi, 'reward bucket'],
  [/\bpayouts settled\b/gi, 'prizes settled'],
  [/\bpayout settled\b/gi, 'prize paid'],
  [/\bnet payouts\b/gi, 'net prizes'],
  [/\bnet payout\b/gi, 'net prize'],

  // Withdrawal wording (money moving out)
  [/\bpayout handles\b/gi, 'withdrawal handles'],
  [/\bpayout queues\b/gi, 'withdrawal queues'],
  [/\bpayouts? queue\b/gi, 'withdrawal queue'],
  [/\bpayout requests\b/gi, 'withdrawal requests'],
  [/\bpayouts? request\b/gi, 'withdrawal request'],
  [/\bstandard payouts\b/gi, 'standard withdrawals'],
  [/\bstandard payout\b/gi, 'standard withdrawal'],
  [/\bhigh-value payouts\b/gi, 'high-value withdrawals'],
  [/\bhigh-value payout\b/gi, 'high-value withdrawal'],
  [/\bhigh-dollar payouts\b/gi, 'high-dollar withdrawals'],
  [/\bhigh-dollar payout\b/gi, 'high-dollar withdrawal'],
  [/\bpayouts above\b/gi, 'withdrawals above'],
  [/\bpayout above\b/gi, 'withdrawal above'],
  [/\bpayouts for\b/gi, 'withdrawals for'],
  [/\bpayout for\b/gi, 'withdrawal for'],
  [/\bpayouts to\b/gi, 'withdrawals to'],
  [/\bpayout to\b/gi, 'withdrawal to'],
  [/\bpayout email\b/gi, 'withdrawal email'],
  [/\bpayout api fees\b/gi, 'withdrawal api fees'],
  [/\bpayouts? api fee\b/gi, 'withdrawal api fee'],
  [/\bpayout methods?\b/gi, 'withdrawal method'],
  [/\bpayout destinations?\b/gi, 'withdrawal destination'],
  [/\bpayout accounts?\b/gi, 'withdrawal account'],
  [/\bpayout reviews?\b/gi, 'withdrawal review'],
  [/\breferral payouts?\b/gi, 'referral commission'],

  // Core activity and entry wording
  [/\bno wager\b/gi, 'no entry fee'],
  [/\bwagers\b/gi, 'matches'],
  [/\bwager\b/gi, 'match'],
  [/\bstakes\b/gi, 'entry fees'],
  [/\bstaking\b/gi, 'entry fees'],
  [/\bstake\b/gi, 'entry fee'],
  [/\bpots\b/gi, 'prize pools'],
  [/\bpot\b/gi, 'prize pool'],
  [/\bwinnings\b/gi, 'prizes'],
];

/** Rewrites legacy gambling wording in a free-text string. Idempotent. */
export function normalizeLegacyText(text: string): string {
  let next = text;
  for (const [pattern, replacement] of LEGACY_COPY_RULES) {
    next = phrase(next, pattern, replacement);
  }
  return next;
}

// Keys whose string values are identifiers, enum values, lookup keys, addresses or
// handles — never free text, so the wording pass must not touch them.
const SKIP_KEY =
  /(^id$|Id$|_id$|^type$|^kind$|^status$|^role$|Role$|^action$|^actionType$|^reference$|^ref$|Code$|^code$|^icon$|^tone$|^color$|^href$|^url$|^route$|^tab$|^key$|^slug$|^variant$|^source$|^method$|^rail$|^currency$|^state$|^country$|Name$|name$|username$|handle$|^permission|^channel$|^priority$|^email$|Email$|^destination$|^format$|^formatId$|^game$|^gameId$|^matchId$|^txId$|^senderRole$|^authorRole$|^category$|^side$|^bucket$|^version$|^champion$|^winner$|^opponent$|^captain$|^mvp$)/;

function normalizeFreeText(value: unknown): unknown {
  if (typeof value === 'string') return normalizeLegacyText(value);
  if (Array.isArray(value)) return value.map(normalizeFreeText);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (SKIP_KEY.test(key)) continue;
      record[key] = normalizeFreeText(record[key]);
    }
  }
  return value;
}

/**
 * Applies the legacy-wording rewrite to saved demo records (ledger titles, dispute
 * notes, notifications, chat bodies, audit summaries, tournament rules, …) so
 * returning users keep their data while the visible copy matches the new wording.
 */
export function normalizeLegacyDatabaseCopy(db: AppDatabase): AppDatabase {
  return normalizeFreeText(db) as AppDatabase;
}
