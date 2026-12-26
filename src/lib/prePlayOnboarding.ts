import type { PlatformSettings, UserProfile } from '../types';

export const PAYOUT_BANK_MATCH_NOTICE =
  'Your linked payout bank account must match your verified legal name.';

export type PrePlayOnboardingMode = 'first' | 'updated';

export interface PrePlayOnboardingInput {
  displayName: string;
  dateOfBirth: string;
  legalFirstName: string;
  legalLastName: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
  termsAgreed: boolean;
  signature: string;
}

export interface PrePlayProfileStatus {
  onboarding_completed?: boolean | null;
  accepted_terms_version?: string | null;
}

export interface LiveTermsMirror {
  version: string;
  content: string;
  updatedAt: string | null;
}

const DEFAULT_TERMS_VERSION = '1.0';

let liveProfileStatus: PrePlayProfileStatus | null = null;
let liveTerms: LiveTermsMirror = { version: DEFAULT_TERMS_VERSION, content: '', updatedAt: null };

/** BackendContext publishes the signed-in profile's onboarding status here for AppContext guards. */
export function publishLivePrePlayProfile(profile: PrePlayProfileStatus | null): void {
  liveProfileStatus = profile
    ? {
        onboarding_completed: profile.onboarding_completed === true,
        accepted_terms_version: profile.accepted_terms_version ?? null,
      }
    : null;
}

export function getLivePrePlayProfile(): PrePlayProfileStatus | null {
  return liveProfileStatus;
}

/** BackendContext publishes the active live terms version/content here. */
export function publishLiveTerms(terms: LiveTermsMirror | null): void {
  liveTerms = {
    version: terms?.version?.trim() || DEFAULT_TERMS_VERSION,
    content: terms?.content ?? '',
    updatedAt: terms?.updatedAt ?? null,
  };
}

export function getLiveTerms(): LiveTermsMirror {
  return liveTerms;
}

export function activeTermsVersion(settings?: Pick<PlatformSettings, 'termsVersion'> | null): string {
  return settings?.termsVersion?.trim() || DEFAULT_TERMS_VERSION;
}

/** Returns null when the player may play, or which intercept modal must open. */
export function needsPrePlayOnboarding(
  profile: PrePlayProfileStatus | null | undefined,
  termsVersion: string,
): PrePlayOnboardingMode | null {
  if (!profile) return 'first';
  if (profile.onboarding_completed !== true) return 'first';
  const accepted = profile.accepted_terms_version?.trim() || '';
  const active = termsVersion.trim() || DEFAULT_TERMS_VERSION;
  if (accepted !== active) return 'updated';
  return null;
}

export function ageFromDob(dateOfBirth: string, now = new Date()): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (
    dob.getUTCFullYear() !== year ||
    dob.getUTCMonth() !== month - 1 ||
    dob.getUTCDate() !== day
  ) {
    return null;
  }
  let age = now.getUTCFullYear() - year;
  const beforeBirthday =
    now.getUTCMonth() + 1 < month ||
    (now.getUTCMonth() + 1 === month && now.getUTCDate() < day);
  if (beforeBirthday) age -= 1;
  return age;
}

export function fullLegalName(input: Pick<PrePlayOnboardingInput, 'legalFirstName' | 'legalLastName'>): string {
  return `${input.legalFirstName.trim()} ${input.legalLastName.trim()}`.replace(/\s+/g, ' ').trim();
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function validatePrePlayStepOne(input: Pick<PrePlayOnboardingInput, 'displayName' | 'dateOfBirth'>): string | null {
  const display = input.displayName.trim();
  if (display.length < 2 || display.length > 40) {
    return 'Enter a competitor display name between 2 and 40 characters.';
  }
  const age = ageFromDob(input.dateOfBirth);
  if (age === null) return 'Enter a valid Date of Birth (YYYY-MM-DD).';
  if (age < 18) return 'You must be at least 18 years old to compete for cash prizes.';
  return null;
}

export function validatePrePlayOnboarding(
  input: PrePlayOnboardingInput,
  termsVersion: string,
): string | null {
  const stepOne = validatePrePlayStepOne(input);
  if (stepOne) return stepOne;
  if (!input.legalFirstName.trim() || input.legalFirstName.trim().length < 2) {
    return 'Enter your verified legal first name.';
  }
  if (!input.legalLastName.trim() || input.legalLastName.trim().length < 2) {
    return 'Enter your verified legal last name.';
  }
  if (input.street.trim().length < 3) return 'Enter your residential street address.';
  if (input.city.trim().length < 2) return 'Enter your residential city.';
  if (!/^[A-Za-z]{2}$/.test(input.state.trim())) return 'Select your residential state.';
  if (!/^\d{5}(-\d{4})?$/.test(input.zip.trim())) return 'Enter a valid 5-digit ZIP code.';
  const phoneDigits = input.phone.replace(/\D/g, '');
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    return 'Enter a valid phone number (at least 10 digits).';
  }
  if (!termsVersion.trim()) return 'Active Terms & Skill-Gaming Rules version is unavailable.';
  if (!input.termsAgreed) {
    return 'Review and agree to the Terms & Skill-Gaming Rules before continuing.';
  }
  const fullName = fullLegalName(input);
  if (!input.signature.trim()) {
    return 'Type your full legal name as your Electronic Signature.';
  }
  if (normalizeName(input.signature) !== normalizeName(fullName)) {
    return 'Your Electronic Signature must match your verified legal first and last name.';
  }
  return null;
}

/** Deterministic sandbox IP so the demo e-sign record always has a readable IP value. */
export function demoEsignIp(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return `192.168.${10 + (hash % 200)}.${1 + ((hash >> 3) % 250)}`;
}

export function nextTermsVersion(current: string): string {
  const match = /^(\d+)\.(\d+)$/.exec(current.trim());
  if (!match) return '2.0';
  return `${match[1]}.${Number(match[2]) + 1}`;
}

export function profileNeedsPrePlayOnboarding(
  profile: UserProfile | null | undefined,
  settings: Pick<PlatformSettings, 'termsVersion'> | null | undefined,
): PrePlayOnboardingMode | null {
  return needsPrePlayOnboarding(profile ?? null, activeTermsVersion(settings));
}
