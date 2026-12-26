import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Gavel,
  Link2,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Tv,
  Video,
  WifiOff,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  fetchTwitchReviewMatches,
  generateMatchVods,
  resolveBackendDispute,
  type TwitchReviewMatch,
} from '../lib/backend';
import { formatDateTime, money } from '../lib/format';
import { formatNameLabel } from '../lib/terminology';
import { activeStaffRole, can } from '../lib/rbac';
import {
  parseTwitchJumpOffset,
  twitchBroadcasterTypeLabel,
  twitchChannelUrl,
  twitchVodJumpUrl,
} from '../lib/twitch';
import { EmptyState, Panel, ReasonDialog, StatusPill, type AdmTone } from './AdminUi';

type ResolveAction = 'award_a' | 'award_b' | 'void_refund';
type Side = 'p1' | 'p2';

function ts(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? formatDateTime(ms) : '—';
}

function gamertagEntries(value: Record<string, unknown> | null | undefined): string[] {
  if (!value || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (raw === null || raw === undefined || raw === '') continue;
    if (typeof raw === 'string' || typeof raw === 'number') {
      out.push(`${key}: ${String(raw)}`);
      continue;
    }
    if (typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const candidate = obj.value ?? obj.tag ?? obj.id ?? obj.gamertag;
      if (typeof candidate === 'string' || typeof candidate === 'number') out.push(`${key}: ${String(candidate)}`);
    }
  }
  return out;
}

function rulesSummary(row: TwitchReviewMatch): string {
  const rules = row.rules_json ?? {};
  const simple = Object.entries(rules)
    .filter(([, value]) => value !== null && value !== undefined && value !== '' && typeof value !== 'object')
    .map(([key, value]) => `${key}: ${String(value)}`);
  if (simple.length > 0) return simple.join(' · ');
  return formatNameLabel(row.format_name, `${row.format} · standard rules`);
}

function disputeTone(row: TwitchReviewMatch): { label: string; tone: AdmTone } {
  if (row.dispute_status === 'flagged_disconnect') return { label: 'STREAM DISCONNECT FLAGGED', tone: 'crimson' };
  if (row.dispute_status === 'resolved') return { label: 'REVIEW RESOLVED', tone: 'emerald' };
  if (row.dispute_status === 'open' || row.status === 'disputed') return { label: 'DISPUTE OPEN', tone: 'amber' };
  if (row.status === 'live' || row.status === 'ready_check') return { label: 'LIVE · MONITORED', tone: 'cyan' };
  if (row.status === 'completed') return { label: 'COMPLETED', tone: 'emerald' };
  return { label: row.status.replace(/_/g, ' ').toUpperCase(), tone: 'violet' };
}

/* ------------------------------------------------------------------ */
/* One player's verification card                                      */
/* ------------------------------------------------------------------ */

function ReviewSide({ side, row }: { side: Side; row: TwitchReviewMatch }) {
  const isP1 = side === 'p1';
  const username = isP1 ? row.player1_username : row.player2_username;
  const score = isP1 ? row.player_a_score : row.player_b_score;
  const gamertags = gamertagEntries(isP1 ? row.player1_gamertags : row.player2_gamertags);
  const twitchUsername = isP1 ? row.p1_twitch_username : row.p2_twitch_username;
  const twitchUserId = isP1 ? row.p1_twitch_user_id : row.p2_twitch_user_id;
  const broadcasterType = isP1 ? row.p1_twitch_broadcaster_type : row.p2_twitch_broadcaster_type;
  const accountCreated = isP1 ? row.p1_twitch_account_created_at : row.p2_twitch_account_created_at;
  const streamId = isP1 ? row.p1_stream_id : row.p2_stream_id;
  const streamStartedAt = isP1 ? row.p1_stream_started_at : row.p2_stream_started_at;
  const gameName = isP1 ? row.p1_game_name : row.p2_game_name;
  const streamTitle = isP1 ? row.p1_stream_title : row.p2_stream_title;
  const vodUrl = isP1 ? row.p1_vod_url : row.p2_vod_url;
  const startTs = isP1 ? row.p1_vod_start_timestamp : row.p2_vod_start_timestamp;
  const endTs = isP1 ? row.p1_vod_end_timestamp : row.p2_vod_end_timestamp;
  const vodDuration = isP1 ? row.p1_vod_duration : row.p2_vod_duration;
  const hasMutedAudio = isP1 ? row.p1_has_muted_audio : row.p2_has_muted_audio;
  const disconnectedAt = isP1 ? row.p1_disconnected_at : row.p2_disconnected_at;

  const startJump = twitchVodJumpUrl(vodUrl, startTs);
  const endJump = twitchVodJumpUrl(vodUrl, endTs);
  const durationSeconds = parseTwitchJumpOffset(vodDuration);
  const endSeconds = parseTwitchJumpOffset(endTs);
  const shortVod =
    Boolean(vodUrl) &&
    ((durationSeconds > 0 && endSeconds > 0 && durationSeconds + 5 < endSeconds) ||
      (durationSeconds > 0 && durationSeconds < 60));
  const vodMissing = Boolean(streamId) && !vodUrl;

  return (
    <div className={`tw-side-card ${isP1 ? 'side-p1' : 'side-p2'} ${disconnectedAt ? 'is-flagged' : ''}`}>
      <header className="tw-side-head">
        <span className="eyebrow">PLAYER {isP1 ? '1' : '2'}</span>
        <strong>@{username ?? (isP1 ? 'player1' : 'player2')}</strong>
        <span className="tw-side-score">
          Reported score <b>{score ?? '—'}</b>
        </span>
      </header>

      {disconnectedAt && (
        <div className="tw-disconnect-alert" role="alert">
          <WifiOff size={16} />
          <div>
            <strong>STREAM DISCONNECT</strong>
            <span>Went offline mid-match at {ts(disconnectedAt)}</span>
          </div>
        </div>
      )}

      <dl className="tw-verify-facts">
        <div>
          <dt>Registered gamertags</dt>
          <dd>
            {gamertags.length > 0 ? (
              <span className="tw-gamertags">
                {gamertags.map((tag) => (
                  <code key={tag}>{tag}</code>
                ))}
              </span>
            ) : (
              <em>No gamertags on file</em>
            )}
          </dd>
        </div>
        <div>
          <dt>Twitch account</dt>
          <dd>
            {twitchUserId ? (
              <>
                <span className="tw-verified-badge inline">
                  <ShieldCheck size={11} /> Verified
                </span>
                {twitchUsername ? (
                  <a
                    className="tw-channel-link"
                    href={twitchChannelUrl(twitchUsername)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    @{twitchUsername} <ExternalLink size={11} />
                  </a>
                ) : (
                  <em>—</em>
                )}
                <em className="tw-fact-sub">
                  ID {twitchUserId} · {twitchBroadcasterTypeLabel(broadcasterType)}
                  {accountCreated ? ` · created ${ts(accountCreated)}` : ''}
                </em>
              </>
            ) : (
              <span className="tw-warn-badge danger">
                <AlertTriangle size={11} /> No verified Twitch OAuth link
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt>Live stream snapshot</dt>
          <dd>
            {streamId ? (
              <>
                <span className="tw-warn-badge cyan">
                  <Radio size={11} /> {gameName || 'Unknown category'}
                </span>
                {streamTitle && <em className="tw-stream-title">“{streamTitle}”</em>}
                <em className="tw-fact-sub">
                  Stream ID {streamId} · started {ts(streamStartedAt)}
                </em>
              </>
            ) : (
              <em>No Twitch live check snapshot for this player</em>
            )}
          </dd>
        </div>
      </dl>

      <div className="tw-vod-block">
        <div className="tw-vod-head">
          <span className="eyebrow">
            <Video size={12} /> VOD EVIDENCE
          </span>
          {vodDuration && <code className="tw-vod-duration">{vodDuration}</code>}
        </div>

        <div className="tw-vod-warnings">
          {vodMissing && (
            <span className="tw-warn-badge danger">
              <AlertTriangle size={11} /> VOD missing or private
            </span>
          )}
          {shortVod && (
            <span className="tw-warn-badge amber">
              <AlertTriangle size={11} /> Short VOD duration
            </span>
          )}
          {hasMutedAudio === true && (
            <span className="tw-warn-badge amber">
              <AlertTriangle size={11} /> Muted audio segments
            </span>
          )}
          {streamId && !streamStartedAt && (
            <span className="tw-warn-badge amber">
              <AlertTriangle size={11} /> Stream start time missing
            </span>
          )}
          {vodUrl && !endTs && (
            <span className="tw-warn-badge amber">
              <AlertTriangle size={11} /> No VOD end timestamp
            </span>
          )}
          {!streamId && !vodUrl && (
            <span className="tw-warn-badge neutral">
              <AlertTriangle size={11} /> No stream / VOD for this side
            </span>
          )}
        </div>

        <div className="tw-jump-row">
          {startJump ? (
            <a className="tw-jump-btn" href={startJump} target="_blank" rel="noopener noreferrer">
              <Link2 size={13} /> Jump to Match Start {startTs ? `(?t=${startTs})` : ''}
            </a>
          ) : (
            <span className="tw-jump-btn is-disabled" aria-disabled="true">
              <Link2 size={13} /> Jump to Match Start
            </span>
          )}
          {endJump ? (
            <a
              className={`tw-jump-btn ${disconnectedAt ? 'is-disconnect' : ''}`}
              href={endJump}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Link2 size={13} /> {disconnectedAt ? 'Jump to Disconnect' : 'Jump to End'}{' '}
              {endTs ? `(?t=${endTs})` : ''}
            </a>
          ) : (
            <span className="tw-jump-btn is-disabled" aria-disabled="true">
              <Link2 size={13} /> {disconnectedAt ? 'Jump to Disconnect' : 'Jump to End'}
            </span>
          )}
          {vodUrl && (
            <a className="tw-jump-btn ghost" href={vodUrl} target="_blank" rel="noopener noreferrer">
              <Tv size={13} /> Open VOD <ExternalLink size={11} />
            </a>
          )}
        </div>
        {vodUrl && (
          <code className="tw-vod-url">
            {vodUrl}
            {startTs ? ` · start ${startTs}` : ''}
            {endTs ? ` · end ${endTs}` : ''}
          </code>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Staff panel                                                         */
/* ------------------------------------------------------------------ */

export function TwitchDisputeReview() {
  const { allowed, toast } = useApp();
  const backend = useBackend();
  const { ready, signedIn, refresh } = backend;

  const [rows, setRows] = useState<TwitchReviewMatch[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [vodBusy, setVodBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ row: TwitchReviewMatch; action: ResolveAction } | null>(null);
  const autoVodRef = useRef<Map<string, { last: number; tries: number }>>(new Map());

  const load = useCallback(async () => {
    if (!ready || !signedIn) {
      setRows([]);
      return;
    }
    setError(null);
    try {
      const next = await fetchTwitchReviewMatches();
      setRows(next);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not load Twitch review cases.');
    }
  }, [ready, signedIn]);

  useEffect(() => {
    if (!ready || !signedIn) return undefined;
    setLoading(true);
    void load().finally(() => setLoading(false));
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 25000);
    return () => window.clearInterval(poll);
  }, [ready, signedIn, load]);

  // Twitch publishes archive VODs a few minutes after a stream ends. While staff
  // watch this queue, ask the server to retry missing VOD links (max 6 tries per
  // case, at most once a minute) so jump links appear without manual refreshes.
  useEffect(() => {
    if (!ready || !signedIn || rows.length === 0) return;
    const nowMs = Date.now();
    for (const row of rows) {
      if (!row.p1_stream_id && !row.p2_stream_id) continue;
      const missingP1 = Boolean(row.p1_stream_id) && !row.p1_vod_url;
      const missingP2 = Boolean(row.p2_stream_id) && !row.p2_vod_url;
      if (!missingP1 && !missingP2) continue;
      const finalOrHeld = row.dispute_status !== 'none' || ['completed', 'disputed'].includes(row.status);
      if (!finalOrHeld) continue;
      const entry = autoVodRef.current.get(row.id);
      if (entry && (entry.tries >= 6 || nowMs - entry.last < 60_000)) continue;
      autoVodRef.current.set(row.id, { last: nowMs, tries: (entry?.tries ?? 0) + 1 });
      void generateMatchVods(row.id)
        .then(() => load())
        .catch(() => undefined);
    }
  }, [rows, ready, signedIn, load]);

  // Resolve buttons: the signed-in staff profile role (real backend) or the demo staff role.
  // The admin-disputes Edge Function re-checks disputes.resolve on the server.
  const backendRole = activeStaffRole(backend.profile);
  const canResolveRole = (backendRole ? can(backendRole, 'disputes.resolve') : false) || allowed('disputes.resolve');

  const handleRegenerate = async (row: TwitchReviewMatch) => {
    if (vodBusy) return;
    setVodBusy(row.id);
    setError(null);
    try {
      await generateMatchVods(row.id);
      await load();
      toast('Twitch VOD links refreshed.', 'success');
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Could not refresh Twitch VOD links.';
      setError(message);
      toast(message, 'error');
    } finally {
      setVodBusy(null);
    }
  };

  const handleResolve = async (reason: string): Promise<string | null> => {
    if (!dialog) return 'No case selected.';
    const { row, action } = dialog;
    if (!row.dispute_id) {
      return 'This match has no open dispute case yet. Press Refresh and try again.';
    }
    try {
      await resolveBackendDispute(row.dispute_id, action, reason);
      await Promise.all([load(), refresh().catch(() => undefined)]);
      toast(
        action === 'void_refund'
          ? 'Match voided and both players refunded.'
          : `Match awarded to Player ${action === 'award_a' ? '1' : '2'}.`,
        'success',
      );
      return null;
    } catch (err) {
      return err instanceof Error && err.message ? err.message : 'The resolution failed. Try again.';
    }
  };

  if (!ready) return null;

  const dialogTitle = dialog
    ? dialog.action === 'void_refund'
      ? 'Void match & refund both players'
      : `Award win to ${dialog.action === 'award_a' ? dialog.row.player1_username ?? 'Player 1' : dialog.row.player2_username ?? 'Player 2'}`
    : '';

  return (
    <>
      <Panel
        eyebrow="TWITCH LIVE VERIFICATION // DISPUTE & DISCONNECT REVIEW"
        title="Stream & VOD Review"
        subtitle="Verified Twitch accounts, live stream snapshots, mid-match disconnect alerts and clickable VOD jump links for real matches. One-click resolution writes to the audit log and settles the escrowed prize pool."
        actions={
          <div className="tw-review-actions">
            <StatusPill tone={rows.some((row) => row.dispute_status === 'flagged_disconnect') ? 'crimson' : 'cyan'}>
              {rows.length} CASE{rows.length === 1 ? '' : 'S'}
            </StatusPill>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void load();
              }}
              disabled={!signedIn || loading}
            >
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
        }
        className="tw-review-panel"
      >
        {!signedIn && (
          <EmptyState
            icon={ShieldCheck}
            title="Sign in with a staff account to load Twitch verification cases."
            hint="Support, Manager and Owner accounts can review stream disconnects and VOD evidence here."
          />
        )}

        {signedIn && error && (
          <p className="tw-review-error" role="alert">
            <AlertTriangle size={14} /> {error}
          </p>
        )}

        {signedIn && loading && rows.length === 0 && !error && (
          <p className="tw-review-loading">Loading Twitch review cases…</p>
        )}

        {signedIn && !loading && rows.length === 0 && !error && (
          <EmptyState
            icon={Tv}
            title="No Twitch-verified matches yet."
            hint="Matches appear here once players pass the Twitch live check, a stream.offline disconnect fires, or VOD evidence is generated."
          />
        )}

        {rows.length > 0 && (
          <div className="tw-review-list">
            {rows.map((row) => {
              const meta = disputeTone(row);
              const isFlagged = row.dispute_status === 'flagged_disconnect';
              const canResolve = canResolveRole && Boolean(row.dispute_id) && row.status === 'disputed';
              return (
                <article
                  key={row.id}
                  className={`tw-review-card ${isFlagged ? 'is-flagged' : ''} ${row.dispute_status === 'resolved' ? 'is-resolved' : ''}`}
                >
                  <header className="tw-review-head">
                    <div className="tw-review-title">
                      <span className="tw-review-game">
                        {row.game_title} · {formatNameLabel(row.format_name, row.format)}
                      </span>
                      <h3>
                        @{row.player1_username ?? 'Player 1'} <i>vs</i> @{row.player2_username ?? 'Player 2'}
                      </h3>
                    </div>
                    <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                  </header>

                  {isFlagged && (
                    <div className="tw-review-banner" role="alert">
                      <WifiOff size={16} />
                      <span>
                        Stream disconnect detected mid-match. Automatic prize release is frozen until this case is resolved.
                      </span>
                    </div>
                  )}

                  <div className="tw-review-facts">
                    <div>
                      <span>PRIZE POOL</span>
                      <strong>{money(row.prize_pool)}</strong>
                    </div>
                    <div>
                      <span>ENTRY</span>
                      <strong>{money(row.entry_fee)} each</strong>
                    </div>
                    <div>
                      <span>SCORE</span>
                      <strong>
                        {row.player_a_score ?? '—'} – {row.player_b_score ?? '—'}
                      </strong>
                    </div>
                    <div>
                      <span>MATCH WINDOW</span>
                      <strong>
                        {ts(row.match_started_at)} → {ts(row.match_ended_at)}
                      </strong>
                    </div>
                    <div>
                      <span>RULES</span>
                      <strong className="tw-rules-value">{rulesSummary(row)}</strong>
                    </div>
                  </div>

                  {(row.dispute_reason || row.admin_notes) && (
                    <div className="tw-review-notes">
                      {row.dispute_reason && (
                        <p>
                          <span className="eyebrow">DISPUTE / DISCONNECT LOG</span>
                          {row.dispute_reason.split('\n').map((line, index) => (
                            <span key={`${index}-${line.slice(0, 12)}`}>{line}</span>
                          ))}
                        </p>
                      )}
                      {row.admin_notes && (
                        <p>
                          <span className="eyebrow">ADMIN NOTES</span>
                          {row.admin_notes.split('\n').map((line, index) => (
                            <span key={`${index}-${line.slice(0, 12)}`}>{line}</span>
                          ))}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="tw-review-sides">
                    <ReviewSide side="p1" row={row} />
                    <ReviewSide side="p2" row={row} />
                  </div>

                  <footer className="tw-review-foot">
                    <div className="tw-review-foot-left">
                      {row.dispute_resolution_note && (
                        <span className="tw-resolution-note">
                          <CheckCircle2 size={13} /> {row.dispute_resolution_note}
                        </span>
                      )}
                      {!row.dispute_id && isFlagged && (
                        <span className="tw-warn-badge amber">
                          <AlertTriangle size={11} /> No dispute case linked yet — press Refresh
                        </span>
                      )}
                    </div>
                    <div className="tw-review-foot-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          void handleRegenerate(row);
                        }}
                        disabled={vodBusy === row.id}
                      >
                        <RefreshCw size={13} /> {vodBusy === row.id ? 'Refreshing VODs…' : 'Regenerate VOD links'}
                      </button>
                      {canResolve && (
                        <>
                          <button
                            type="button"
                            className="btn btn-emerald-outline btn-sm"
                            onClick={() => setDialog({ row, action: 'award_a' })}
                          >
                            <Gavel size={13} /> Award Player 1
                          </button>
                          <button
                            type="button"
                            className="btn btn-emerald-outline btn-sm"
                            onClick={() => setDialog({ row, action: 'award_b' })}
                          >
                            <Gavel size={13} /> Award Player 2
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setDialog({ row, action: 'void_refund' })}
                          >
                            <RotateCcw size={13} /> Void &amp; Refund Match
                          </button>
                        </>
                      )}
                    </div>
                  </footer>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <ReasonDialog
        open={dialog !== null}
        title={dialogTitle}
        description={
          dialog
            ? dialog.action === 'void_refund'
              ? 'Both entry fees are refunded and the match is voided. Linked Twitch disconnect flags are resolved.'
              : 'The match is finalized in favor of the selected player. The prize pool is paid minus the platform fee and the disconnect flag is resolved.'
            : undefined
        }
        confirmLabel={
          dialog?.action === 'void_refund'
            ? 'Void match & refund both'
            : dialog?.action === 'award_a'
              ? 'Confirm — Award Player 1'
              : 'Confirm — Award Player 2'
        }
        tone={dialog?.action === 'void_refund' ? 'danger' : 'primary'}
        onConfirm={handleResolve}
        onClose={() => setDialog(null)}
      />
    </>
  );
}
