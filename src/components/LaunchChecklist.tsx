import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  Radio,
  ShieldCheck,
  Sparkles,
  Swords,
  UserRound,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { dismissMyLaunchChecklistLive } from '../lib/backend';
import {
  buildLaunchChecklist,
  demoLaunchChecklist,
  type LaunchChecklistView,
} from '../lib/launchChecklist';

const LIVE_DEAD_STATUSES = new Set(['VOIDED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'FORFEIT', 'voided', 'cancelled', 'expired', 'forfeit']);

function stepIcon(done: boolean, id: string) {
  if (done) return <Check size={15} strokeWidth={3} />;
  if (id === 'twitch') return <UserRound size={15} />;
  if (id === 'stream') return <Radio size={15} />;
  if (id === 'first_match') return <Swords size={15} />;
  return <Circle size={15} />;
}

/**
 * Dismissible 4-Step New Player Launch Checklist, shown at the top of the
 * Head-to-Head Lobby and the player's own dashboard.
 */
export function LaunchChecklist() {
  const app = useApp();
  const backend = useBackend();
  const [dismissing, setDismissing] = useState(false);

  const live = backend.ready && backend.signedIn && Boolean(backend.profile);

  const demoView = useMemo(() => demoLaunchChecklist(app.db), [app.db]);

  const liveView = useMemo<LaunchChecklistView>(() => {
    const profile = backend.profile;
    const firstMatch = backend.myMatches.some((match) => {
      const status = String((match as { status?: unknown }).status ?? '');
      return status !== '' && !LIVE_DEAD_STATUSES.has(status);
    });
    return buildLaunchChecklist({
      account: true,
      twitchLinked: Boolean(profile?.twitch_user_id),
      streamPassed: Boolean(profile?.launch_stream_test_passed_at),
      streamLabel: profile?.launch_stream_test_passed_at ? 'Stream check passed' : null,
      firstMatch,
      dismissedAt: profile?.launch_checklist_dismissed_at
        ? Date.parse(profile.launch_checklist_dismissed_at) || Date.now()
        : null,
    });
  }, [backend.profile, backend.myMatches]);

  const view = live ? liveView : demoView;

  const handleDismiss = useCallback(async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      if (live) {
        await dismissMyLaunchChecklistLive();
        await backend.refresh();
      } else {
        app.dismissLaunchChecklist();
      }
      app.toast('Launch Checklist dismissed. You can still link Twitch and test your stream anytime.', 'info');
    } catch (error) {
      app.toast(
        error instanceof Error ? error.message : 'Could not dismiss the checklist. Try again.',
        'error',
      );
    } finally {
      setDismissing(false);
    }
  }, [app, backend, dismissing, live]);

  if (view.dismissed) return null;

  if (view.allDone) {
    return (
      <section className="lc-banner lc-banner-complete" aria-label="4-Step Launch Checklist complete">
        <div className="lc-complete-glow" aria-hidden="true" />
        <div className="lc-complete-main">
          <span className="lc-celebrate-badge">
            <Sparkles size={14} /> LAUNCH READY · 4/4 COMPLETE
          </span>
          <strong>You are cleared for launch.</strong>
          <p>Twitch linked, stream verified at 720p30+, and your first match is in the books. Welcome to VANTA.</p>
        </div>
        <button
          type="button"
          className="lc-dismiss-btn"
          onClick={() => void handleDismiss()}
          disabled={dismissing}
        >
          <X size={14} /> {dismissing ? 'Dismissing…' : 'Dismiss Checklist'}
        </button>
      </section>
    );
  }

  return (
    <section className="lc-banner" aria-label="4-Step Launch Checklist">
      <div className="lc-head">
        <div className="lc-head-copy">
          <span className="eyebrow lc-eyebrow">
            <ShieldCheck size={12} /> NEW PLAYER SETUP · {view.doneCount}/{view.total}
          </span>
          <h3>4-Step Launch Checklist</h3>
          <p>Finish these quick steps so your matches settle without delays. It takes about two minutes.</p>
        </div>
        <div className="lc-head-side">
          <div className="lc-progress" aria-hidden="true">
            {view.steps.map((step) => (
              <span key={step.id} className={step.done ? 'is-done' : ''} />
            ))}
          </div>
          <button
            type="button"
            className="lc-dismiss-btn"
            onClick={() => void handleDismiss()}
            disabled={dismissing}
          >
            <X size={14} /> {dismissing ? 'Dismissing…' : 'Dismiss Checklist'}
          </button>
        </div>
      </div>

      <ol className="lc-steps">
        {view.steps.map((step) => (
          <li key={step.id} className={`lc-step ${step.done ? 'is-done' : ''}`}>
            <span className="lc-step-num" aria-hidden="true">
              {stepIcon(step.done, step.id)}
            </span>
            <div className="lc-step-copy">
              <span className="lc-step-kicker">
                STEP {step.number} {step.done && <em>· COMPLETE</em>}
              </span>
              <strong>{step.title}</strong>
              <p>
                {step.description}
                {step.id === 'stream' && step.done && view.streamTestLabel ? (
                  <span className="lc-step-verified"> {view.streamTestLabel}</span>
                ) : null}
              </p>
            </div>
            <div className="lc-step-side">
              {step.done ? (
                <span className="lc-step-done-tag">
                  <CheckCircle2 size={14} /> Done
                </span>
              ) : step.to ? (
                <Link to={step.to} className="lc-step-action">
                  {step.actionLabel} <ArrowRight size={14} />
                </Link>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
