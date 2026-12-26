import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CheckCircle2, Loader2, Radio, ShieldCheck, XCircle } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { runStreamSelfTest, type StreamSelfTestResult } from '../lib/finalPolish';
import { markMyStreamCheckPassedLive } from '../lib/backend';
import { streamSelfTestLabel, streamSelfTestQualifies } from '../lib/launchChecklist';

/**
 * Player lobby "Test My Stream" pre-check: runs a 5-second dry run of Module A
 * (live, 720p30 / 720p60 / 1080p60 bitrate, VODs, Clips, gamertag OCR) with
 * zero escrow impact and shows a green/red readiness checklist.
 */
export function StreamSelfTestCard() {
  const backend = useBackend();
  const app = useApp();
  const [channel, setChannel] = useState('');
  const [gamertag, setGamertag] = useState('');
  const [gameId, setGameId] = useState('');
  const [running, setRunning] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [sandboxRun, setSandboxRun] = useState(false);
  const [result, setResult] = useState<StreamSelfTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [touchedChannel, setTouchedChannel] = useState(false);
  const [touchedGamertag, setTouchedGamertag] = useState(false);
  const timerRef = useRef<number | null>(null);
  const live = backend.ready && backend.signedIn;

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
    },
    [],
  );

  // Prefill from the signed-in player's profile once it loads (demo falls back to the local profile).
  useEffect(() => {
    const twitch = backend.profile?.twitch_username || app.profile.twitchHandle || '';
    if (!touchedChannel && twitch) setChannel(twitch);
  }, [backend.profile?.twitch_username, app.profile.twitchHandle, touchedChannel]);
  useEffect(() => {
    const preferred =
      backend.profile?.in_game_gamertag || backend.profile?.username || app.profile.gamertag || app.profile.username;
    if (!touchedGamertag && preferred) setGamertag(preferred);
  }, [
    backend.profile?.in_game_gamertag,
    backend.profile?.username,
    app.profile.gamertag,
    app.profile.username,
    touchedGamertag,
  ]);

  const recordPassedCheck = async (next: StreamSelfTestResult, sandbox: boolean) => {
    if (!streamSelfTestQualifies(next)) return;
    const label = streamSelfTestLabel(next);
    if (sandbox || !live) {
      app.completeStreamCheck(label);
      app.toast('Stream check passed — Step 3 of your Launch Checklist is complete.', 'success');
      return;
    }
    try {
      await markMyStreamCheckPassedLive(label);
      await backend.refresh();
      app.toast('Stream check passed — Step 3 of your Launch Checklist is complete.', 'success');
    } catch (err) {
      setError(
        `Stream check passed, but VANTA could not save it yet: ${
          err instanceof Error ? err.message : 'try again'
        }`,
      );
    }
  };

  /** Clearly labelled 5-second sandbox dry run for signed-out/demo mode (never used live). */
  const runSandboxDryRun = (cleanChannel: string, cleanTag: string): Promise<StreamSelfTestResult> =>
    new Promise((resolve) => {
      let remaining = 5;
      setCountdown(remaining);
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = window.setInterval(() => {
        remaining -= 1;
        setCountdown(Math.max(0, remaining));
        if (remaining > 0) return;
        if (timerRef.current !== null) window.clearInterval(timerRef.current);
        timerRef.current = null;
        const readiness: StreamSelfTestResult['readiness'] = [
          {
            id: 'live',
            label: 'Twitch channel live',
            ready: true,
            status: 'pass',
            code: null,
            message: `Sandbox signal found for @${cleanChannel}`,
            data: { sandbox: true },
          },
          {
            id: 'quality',
            label: 'Quality 720p30 or higher',
            ready: true,
            status: 'pass',
            code: null,
            message: '720p30 · 60fps · 6.0 Mbps',
            data: { height: 720, fps: 60, sandbox: true },
          },
          {
            id: 'vod',
            label: 'VODs enabled',
            ready: true,
            status: 'pass',
            code: null,
            message: 'Past broadcasts are available',
            data: { sandbox: true },
          },
          {
            id: 'clips',
            label: 'Clips enabled',
            ready: true,
            status: 'pass',
            code: null,
            message: 'Clips can be created from your stream',
            data: { sandbox: true },
          },
          {
            id: 'hud',
            label: 'Gamertag readable',
            ready: true,
            status: 'pass',
            code: null,
            message: `Gamertag visible: ${cleanTag}`,
            data: { sandbox: true },
          },
        ];
        resolve({
          event: 'stream_self_test.sandbox',
          passed: true,
          dry_run: true,
          self_test: true,
          sample_seconds: 5,
          escrow_impact: 'none',
          ready_count: readiness.length,
          total_count: readiness.length,
          readiness,
          channel: cleanChannel,
          checked_at: new Date().toISOString(),
          failed_checks: [],
          skipped_checks: [],
        });
      }, 1000);
    });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const cleanChannel = channel.trim().replace(/^https?:\/\/(www\.|m\.)?twitch\.tv\//i, '').replace(/^@/, '');
    const cleanTag = gamertag.trim();
    if (!cleanChannel || !cleanTag) {
      setError('Enter your Twitch channel and in-game gamertag first.');
      return;
    }
    setRunning(true);
    setError(null);
    const sandbox = !live;
    setSandboxRun(sandbox);
    setResult(null);
    try {
      const next = sandbox
        ? await runSandboxDryRun(cleanChannel, cleanTag)
        : await runStreamSelfTest({
            channel: cleanChannel,
            in_game_gamertag: cleanTag,
            game_id: gameId.trim() || null,
          });
      setResult(next);
      await recordPassedCheck(next, sandbox);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : 'The stream self-test failed. Try again.');
    } finally {
      setCountdown(0);
      setRunning(false);
    }
  };

  return (
    <section id="stream-test" className="fp-selftest" aria-label="Test My Stream pre-check">
      <header className="fp-selftest-head">
        <div>
          <span className="eyebrow">
            <Radio size={12} /> PLAYER LOBBY // MODULE A STREAM DRY RUN
          </span>
          <h3>
            Test My Stream <span>before you wager</span>
          </h3>
          <p>
            5-second dry run: live check, 720p30 / 720p60 / 1080p60 bitrate, VODs enabled, Clips enabled and gamertag
            OCR readability. Fix OBS or console settings before joining a match.
          </p>
        </div>
        <span className="fp-selftest-safe">
          <ShieldCheck size={14} /> {live ? 'Dry run · zero escrow impact' : 'Sandbox dry run · zero escrow impact'}
        </span>
      </header>

      <form className="fp-selftest-form" onSubmit={submit}>
        <label>
          <span>TWITCH CHANNEL</span>
          <input
            type="text"
            value={channel}
            onChange={(event) => {
              setTouchedChannel(true);
              setChannel(event.target.value);
            }}
            placeholder="https://www.twitch.tv/yourchannel"
            autoComplete="off"
            disabled={running}
          />
        </label>
        <label>
          <span>IN-GAME GAMERTAG</span>
          <input
            type="text"
            value={gamertag}
            onChange={(event) => {
              setTouchedGamertag(true);
              setGamertag(event.target.value);
            }}
            placeholder="Exact gamertag shown on your HUD"
            autoComplete="off"
            disabled={running}
          />
        </label>
        <label className="fp-selftest-game">
          <span>GAME (OPTIONAL)</span>
          <input
            type="text"
            value={gameId}
            onChange={(event) => setGameId(event.target.value)}
            placeholder="e.g. warzone"
            autoComplete="off"
            disabled={running}
          />
        </label>
        <button type="submit" className="btn btn-primary btn-sm fp-selftest-btn" disabled={running}>
          {running ? <Loader2 size={15} className="spin" /> : <Radio size={15} />}
          {running
            ? countdown > 0
              ? `Testing stream… ${countdown}s`
              : 'Testing stream…'
            : 'Test My Stream'}
        </button>
      </form>

      {!live && (
        <p className="fp-selftest-sandbox-note">
          Sandbox mode: this runs a clearly labelled 5-second local dry run (720p30+, VOD and Clips checks). Sign in to
          test your real Twitch channel through the live Module A worker.
        </p>
      )}

      {error && (
        <div className="fp-selftest-error" role="alert">
          {error}
        </div>
      )}

      {result && (
        <div className="fp-selftest-results" role="status" aria-live="polite">
          <div className="fp-selftest-summary">
            <strong>
              {result.ready_count}/{result.total_count} checks ready
            </strong>
            <span>
              {sandboxRun
                ? `5-second sandbox dry run`
                : result.dry_run
                  ? `${Math.round(result.sample_seconds)}-second dry run`
                  : 'Dry run'}{' '}
              · escrow impact: {result.escrow_impact === 'none' ? 'none' : result.escrow_impact}
            </span>
          </div>
          <ul className="fp-selftest-list">
            {result.readiness.map((check) => (
              <li key={check.id} className={check.ready ? 'is-ready' : 'is-fail'}>
                <span className="fp-selftest-icon">
                  {check.ready ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
                </span>
                <div>
                  <strong>
                    {check.label}
                    <em>{check.ready ? 'READY' : check.status === 'skipped' ? 'NOT CHECKED' : 'FIX NEEDED'}</em>
                  </strong>
                  {check.message && <span>{check.message}</span>}
                </div>
              </li>
            ))}
          </ul>
          <p className="fp-selftest-foot">
            This is a read-only readiness check. It does not lock entry fees, touch escrow, place wagers or change any
            bracket.
          </p>
        </div>
      )}
    </section>
  );
}
