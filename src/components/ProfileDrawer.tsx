import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  BadgeCheck,
  Crown,
  Crosshair,
  Gamepad2,
  Hexagon,
  Info,
  RotateCcw,
  Target,
  Trophy,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  ACCOUNT_META,
  TIER_META,
  TIER_ORDER,
  getTier,
} from '../data/games';
import type { AccountKey } from '../types';
import { formatDateTime, formatWinRate, money } from '../lib/format';
import { bucketLabel } from '../lib/monetization';
import { effectiveLinkedGamertags, gamertagRequirement, linkedGamertagSource } from '../lib/gamertags';
import { pctLabel } from '../lib/fees';
import { ACCOUNT_OPTIONS } from '../lib/platform';
import { Avatar, CopyButton, ProgressBar, SrPill } from './ui';
import { TwitchConnectCard } from './TwitchConnectCard';

function accountIcon(key: AccountKey): typeof Crosshair {
  switch (key) {
    case 'activision':
      return Crosshair;
    case 'epic':
      return Hexagon;
    case '2k':
    case 'sports':
      return Trophy;
    case 'mlb':
    case 'pool':
      return Target;
    default:
      return Gamepad2;
  }
}

export function ProfileDrawer() {
  const { db, profile, ui, closeProfile, openVip, setLinkedAccount, resetDemo } = useApp();
  const [editingKey, setEditingKey] = useState<AccountKey | null>(null);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState('');
  const [resetArmed, setResetArmed] = useState(false);
  const resetTimer = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const open = ui.profileOpen;

  useEffect(() => {
    if (!open) {
      setEditingKey(null);
      setDraft('');
      setDraftError('');
      setResetArmed(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeProfile();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, closeProfile]);

  useEffect(
    () => () => {
      if (resetTimer.current) window.clearTimeout(resetTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (editingKey) inputRef.current?.focus();
  }, [editingKey]);

  if (!open) return null;

  const tier = getTier(profile.sr);
  const tierMeta = TIER_META[tier];
  const nextTierName = TIER_ORDER[TIER_ORDER.indexOf(tier) + 1];
  const nextMeta = nextTierName ? TIER_META[nextTierName] : null;
  const tierProgress = nextMeta
    ? Math.max(0, Math.min(100, ((profile.sr - tierMeta.min) / (nextMeta.min - tierMeta.min)) * 100))
    : 100;
  // Show every linked ID first, then every ID required by an active catalog title.
  const linkedAccounts = effectiveLinkedGamertags(profile.linkedAccounts);
  const linkedKeySet = new Set<AccountKey>(linkedAccounts.map((item) => item.key));
  const linkedKeys = ACCOUNT_OPTIONS.filter((key) => linkedKeySet.has(key));
  const unlinkedKeys = ACCOUNT_OPTIONS.filter(
    (key) =>
      !linkedKeySet.has(key) && db.games.some((game) => game.gamertagType === key),
  );
  const accountKeys = [...linkedKeys, ...unlinkedKeys];
  const linkedCount = linkedKeys.length;
  const isVip = db.membership.active;
  const plan = db.monetization;
  const tierName = plan.tierName || 'VIP Pass';

  const beginLink = (key: AccountKey) => {
    setEditingKey(key);
    setDraft('');
    setDraftError('');
  };

  const saveLink = () => {
    if (!editingKey) return;
    const clean = draft.trim();
    if (clean.length < 2) {
      setDraftError('Enter a valid gamertag (at least 2 characters).');
      return;
    }
    setLinkedAccount(editingKey, clean);
    setEditingKey(null);
    setDraft('');
    setDraftError('');
  };

  const handleReset = () => {
    if (!resetArmed) {
      setResetArmed(true);
      if (resetTimer.current) window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setResetArmed(false), 3200);
      return;
    }
    resetDemo();
  };

  // Suspensions expire automatically; an elapsed suspendedUntil means the player can play again.
  const suspendedActive = profile.status === 'suspended' && (profile.suspendedUntil ?? 0) > Date.now();

  return createPortal(
    <div className="drawer-root" role="presentation">
      <div className="drawer-backdrop" onClick={closeProfile} />
      <aside className="profile-drawer" role="dialog" aria-modal="true" aria-label="Player profile">
        <div className="drawer-head">
          <div>
            <span className="eyebrow">PLAYER PROFILE // QUICK DRAWER</span>
            <h2>Competitor ID</h2>
          </div>
          <button type="button" className="modal-x" onClick={closeProfile} aria-label="Close profile">
            <X size={18} />
          </button>
        </div>

        <div className="drawer-body">
          {(profile.status === 'banned' ||
            suspendedActive ||
            (profile.falseReportStrikes ?? 0) > 0) && (
            <section
              className={`penalty-status-card ${profile.status === 'banned' ? 'banned' : suspendedActive ? 'suspended' : ''}`}
            >
              <span className="eyebrow">FAIR PLAY // ACCOUNT &amp; STRIKE STATUS</span>
              <div className="penalty-status-grid">
                <div>
                  <span>Account status</span>
                  <strong>
                    {profile.status === 'banned'
                      ? 'PERMANENTLY BANNED'
                      : suspendedActive
                        ? 'SUSPENDED'
                        : 'ACTIVE'}
                  </strong>
                </div>
                <div>
                  <span>False-report strikes</span>
                  <strong>
                    {profile.falseReportStrikes ?? 0} / {db.rules.strikeTiers.length}
                  </strong>
                </div>
              </div>
              {suspendedActive && profile.suspendedUntil && (
                <p>Suspended until {formatDateTime(profile.suspendedUntil)} for a confirmed false score report.</p>
              )}
              {profile.status === 'suspended' && !suspendedActive && profile.suspendedUntil && (
                <p>Suspension ended {formatDateTime(profile.suspendedUntil)}. Your account is active again.</p>
              )}
              {profile.status === 'banned' && (
                <p>
                  Permanently banned for repeated false score reports. The remaining wallet balance was forfeited and
                  linked gamertags, Twitch ID &amp; withdrawal handles are blacklisted.
                </p>
              )}
              {profile.blacklist && (
                <p className="mono penalty-blacklist">
                  Blacklist: {profile.blacklist.gamertags.join(', ') || '—'}
                  {profile.blacklist.twitchId ? ` · Twitch ID ${profile.blacklist.twitchId}` : ''}
                  {profile.blacklist.payoutHandles.length > 0
                    ? ` · Withdrawal handles ${profile.blacklist.payoutHandles.join(', ')}`
                    : ''}
                </p>
              )}
            </section>
          )}
          <TwitchConnectCard />

          <section className="profile-identity">
            <div className="profile-identity-top">
              <span className={`profile-avatar-wrap ${isVip ? 'vip' : ''}`}>
                <Avatar name={profile.username} accent={profile.accent} size={64} />
                {isVip && (
                  <span className="profile-vip-crest" aria-label="VIP Gold member">
                    <Crown size={13} />
                  </span>
                )}
              </span>
              <div className="profile-names">
                <div className="profile-name-row">
                  <h3>{profile.username}</h3>
                  <BadgeCheck size={17} className="verified-icon" />
                </div>
                <span className="mono-muted">{profile.gamertag}</span>
                <div className="profile-badges">
                  <SrPill sr={profile.sr} />
                  {isVip && (
                    <span className="badge vip-gold-badge">
                      <Crown size={11} /> {tierName.toUpperCase()} MEMBER
                    </span>
                  )}
                  <span className="badge badge-neutral">U.S. PLAYER</span>
                </div>
              </div>
            </div>
            {linkedAccounts.length > 0 && (
              <div className="profile-linked-tags" aria-label="Linked gamertags">
                {linkedAccounts.map((tag) => (
                  <span key={tag.key} className="profile-linked-tag">
                    <em>{tag.label}</em>
                    <strong>{tag.value}</strong>
                  </span>
                ))}
              </div>
            )}
            <div className="tier-progress">
              <div className="tier-progress-top">
                <span>
                  {nextTierName ? `${nextMeta!.min - profile.sr} SR to ${nextTierName}` : 'Peak tier reached'}
                </span>
                <span className="mono-muted">{Math.round(tierProgress)}%</span>
              </div>
              <ProgressBar value={tierProgress} tone={tier === 'Diamond' ? 'cyan' : 'emerald'} height={6} />
            </div>
            <div className="profile-stats">
              <div>
                <span>WIN RATE</span>
                <strong>{formatWinRate(profile.wins, profile.losses)}</strong>
              </div>
              <div>
                <span>MATCHES</span>
                <strong>{profile.wins + profile.losses}</strong>
              </div>
              <div>
                <span>FAIR PLAY</span>
                <strong className="emerald">{profile.fairPlayPct}%</strong>
              </div>
            </div>
          </section>

          <section className={`vip-profile-card ${isVip ? 'active' : ''}`}>
            <span className="vip-profile-icon">
              <Crown size={19} />
            </span>
            <div className="vip-profile-copy">
              <strong>
                {isVip ? `${db.membership.plan || tierName} active` : `${tierName} · ${money(plan.priceMonthly)}/month`}
              </strong>
              <span>
                {isVip
                  ? `${pctLabel(plan.cashbackPct)} cashback → ${bucketLabel(plan.cashbackBucket)} · ${money(db.membership.cashbackEarned)} earned`
                  : `${pctLabel(plan.cashbackPct)} cashback, VIP withdrawal perks & gold badge`}
              </span>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${isVip ? 'btn-ghost' : 'vip-mini-btn'}`}
              onClick={() => {
                closeProfile();
                openVip();
              }}
            >
              {isVip ? 'Manage' : 'Upgrade'}
            </button>
          </section>

          <section className="drawer-section">
            <div className="section-minihead">
              <h4>WITHDRAWAL IDENTITY</h4>
              <span className="badge badge-emerald">VERIFIED</span>
            </div>
            <div className="payout-identity">
              <div>
                <span>LEGAL NAME</span>
                <strong>{profile.legalName}</strong>
              </div>
              <div>
                <span>EMAIL</span>
                <strong>{profile.email}</strong>
              </div>
              <div>
                <span>STATE</span>
                <strong>{profile.stateCode ?? db.onboarding.stateCode ?? '—'}</strong>
              </div>
            </div>
            <p className="inline-note">
              <Info size={14} />
              Your linked payout bank account must match your verified legal name. Withdrawals are
              reviewed before payment.
            </p>
          </section>

          <section className="drawer-section">
            <div className="section-minihead">
              <h4>LINKED GAMERTAGS</h4>
              <span className="mono-muted">
                {linkedCount}/{accountKeys.length} LINKED
              </span>
            </div>
            <div className="account-list">
              {accountKeys.map((key) => {
                const meta = ACCOUNT_META[key];
                const resolved = linkedGamertagSource(profile, key);
                const value = resolved?.value ?? null;
                const reusedFrom = resolved?.fallback ? resolved.key : null;
                const Icon = accountIcon(key);
                const isEditing = editingKey === key;
                return (
                  <div key={key} className={`account-row ${value ? 'linked' : ''}`}>
                    <div className="account-main">
                      <span
                        className="account-icon"
                        style={{
                          color: meta.color,
                          background: `${meta.color}18`,
                          borderColor: `${meta.color}35`,
                        }}
                      >
                        <Icon size={17} />
                      </span>
                      <div className="account-copy">
                        <strong>{meta.label}</strong>
                        <span>
                          {meta.game}
                          {reusedFrom
                            ? ` · Reusing your ${gamertagRequirement({ gamertagType: reusedFrom }).label}`
                            : ''}
                        </span>
                      </div>
                      <div className="account-actions">
                        {value ? (
                          <>
                            <code className="account-tag">{value}</code>
                            <CopyButton value={value} compact />
                            {reusedFrom ? (
                              <button
                                type="button"
                                className="link-action"
                                onClick={() => beginLink(key)}
                              >
                                Override
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="link-action danger"
                                onClick={() => setLinkedAccount(key, null)}
                              >
                                Unlink
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            className="link-action"
                            onClick={() => beginLink(key)}
                          >
                            + Link
                          </button>
                        )}
                      </div>
                    </div>
                    {isEditing && (
                      <form
                        className="account-link-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          saveLink();
                        }}
                      >
                        <input
                          ref={inputRef}
                          className="field-input"
                          value={draft}
                          onChange={(event) => {
                            setDraft(event.target.value);
                            setDraftError('');
                          }}
                          placeholder={meta.placeholder}
                          aria-label={`${meta.label} gamertag`}
                          maxLength={32}
                        />
                        <button type="submit" className="btn btn-primary btn-sm">
                          Save
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            setEditingKey(null);
                            setDraftError('');
                          }}
                        >
                          Cancel
                        </button>
                        {draftError && <span className="form-error tiny">{draftError}</span>}
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        <div className="drawer-foot">
          <Link to="/profile" className="btn btn-primary btn-sm" onClick={closeProfile}>
            Open Full Player Profile
          </Link>
          <div className="sandbox-note">
            <span className="live-dot emerald" />
            SANDBOX MODE — demo balances only
          </div>
          <button
            type="button"
            className={`btn btn-sm ${resetArmed ? 'btn-danger' : 'btn-ghost'}`}
            onClick={handleReset}
          >
            <RotateCcw size={14} />
            {resetArmed ? 'Click again to reset' : 'Reset demo data'}
          </button>
        </div>
      </aside>
    </div>,
    document.body,
  );
}
