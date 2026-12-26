import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileVideo,
  Image as ImageIcon,
  Info,
  Link2,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { EvidenceFile } from '../types';
import { formatBytes, timerClock } from '../lib/format';
import { falseReportWarning } from '../lib/penalties';
import { Modal, ModalClose, ProgressBar, StepIndicator } from './ui';

const STEPS = ['Evidence', 'Review', 'Submitted'];
const REASONS = [
  'Opponent score misreported',
  'Opponent abandoned the match or stopped responding',
  'Cheating or unsupported evidence',
  'Other',
];

function validUrl(value: string): boolean {
  return /^https?:\/\/(www\.)?(twitch\.tv|youtube\.com|youtu\.be)\/.+/i.test(value.trim());
}

function validTimestamp(value: string): boolean {
  const clean = value.trim();
  if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(clean)) return false;
  const parts = clean.split(':').map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return false;
  if (parts.length === 2) return parts[0] >= 0 && parts[1] >= 0 && parts[1] < 60;
  return parts[0] >= 0 && parts[1] < 60 && parts[2] < 60;
}

function isMedia(file: File): boolean {
  return (
    file.type.startsWith('video/') ||
    file.type.startsWith('image/') ||
    /\.(mp4|mov|webm|mkv|png|jpe?g|webp|gif)$/i.test(file.name)
  );
}

export function DisputeModal({
  open,
  matchId,
  matchLabel,
  bracket,
  initialDetails,
  initialReason,
  onClose,
}: {
  open: boolean;
  matchId: string;
  matchLabel?: string;
  /** When set, the dispute targets a bracket match instead of an H2H user match. */
  bracket?: { tournamentId: string; matchId: string } | null;
  initialDetails?: string;
  initialReason?: string;
  onClose: () => void;
}) {
  const { submitDispute, submitBracketDispute, db } = useApp();
  const targetId = bracket?.matchId ?? matchId;
  const bracketTournamentId = bracket?.tournamentId;
  // Dispute Evidence Window is Owner-configurable (default 10 minutes).
  const windowMins = db.rules.disputeEvidenceMins;
  const warning = falseReportWarning(db.rules.strikeTiers);
  const windowMs = windowMins * 60 * 1000;
  const [step, setStep] = useState(0);
  const [reason, setReason] = useState(REASONS[0]);
  const [details, setDetails] = useState('');
  const [files, setFiles] = useState<EvidenceFile[]>([]);
  const [vodUrl, setVodUrl] = useState('');
  const [vodTimestamp, setVodTimestamp] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState('');
  const [msLeft, setMsLeft] = useState(windowMs);
  const [submittedRef, setSubmittedRef] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const deadlineRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setStep(0);
    setReason(initialReason && REASONS.includes(initialReason) ? initialReason : REASONS[0]);
    setDetails(initialDetails ?? '');
    setFiles([]);
    setVodUrl('');
    setVodTimestamp('');
    setDragOver(false);
    setError('');
    setSubmittedRef('');
    deadlineRef.current = Date.now() + windowMs;
    setMsLeft(windowMs);
    const id = window.setInterval(() => {
      setMsLeft(Math.max(0, deadlineRef.current - Date.now()));
    }, 250);
    return () => window.clearInterval(id);
    // Prefill values are only read when the modal opens for a new dispute.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, matchId, bracketTournamentId]);

  const expired = msLeft <= 0;
  const pct = Math.max(0, Math.min(100, (msLeft / windowMs) * 100));
  const urgent = msLeft < 2 * 60 * 1000;
  const hasUrl = vodUrl.trim().length > 0;
  const hasFiles = files.length > 0;
  const hasEvidence = hasFiles || hasUrl;

  const addFiles = (incoming: FileList | File[]) => {
    const accepted: EvidenceFile[] = [];
    let rejected = 0;
    Array.from(incoming).forEach((file) => {
      if (isMedia(file)) {
        accepted.push({ name: file.name, size: file.size, type: file.type || 'file' });
      } else {
        rejected += 1;
      }
    });
    if (accepted.length > 0) {
      setFiles((prev) => [...prev, ...accepted].slice(0, 8));
      setError('');
    }
    if (rejected > 0) {
      setError('Only video or screenshot files can be uploaded. Add any VOD link below instead.');
    }
  };

  const validateStepOne = (): string => {
    if (expired) return `The ${windowMins}-minute evidence window has expired.`;
    if (details.trim().length < 10) {
      return 'Describe what happened in at least 10 characters.';
    }
    if (!hasEvidence) {
      return 'Upload at least one video/screenshot or add a timestamped VOD link.';
    }
    if (hasUrl) {
      if (!validUrl(vodUrl)) {
        return 'Enter a valid Twitch VOD or unlisted YouTube URL.';
      }
      if (!vodTimestamp.trim()) {
        return 'A timestamp is required with a VOD link (for example 00:42:15).';
      }
      if (!validTimestamp(vodTimestamp)) {
        return 'Use MM:SS or HH:MM:SS for the timestamp (for example 00:42:15).';
      }
    } else if (vodTimestamp.trim() && !validTimestamp(vodTimestamp)) {
      return 'Use MM:SS or HH:MM:SS for the timestamp (for example 00:42:15).';
    }
    return '';
  };

  const goReview = () => {
    const problem = validateStepOne();
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setStep(1);
  };

  const handleSubmit = () => {
    if (expired) {
      setError(`The ${windowMins}-minute evidence window has expired.`);
      return;
    }
    const ref = `DSP-${targetId.replace(/[^a-zA-Z0-9]/g, '').slice(-4).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const payload = {
      reason,
      details: details.trim(),
      vodUrl: hasUrl ? vodUrl.trim() : '',
      vodTimestamp: vodTimestamp.trim(),
      evidenceFiles: files,
    };
    if (bracket) {
      const result = submitBracketDispute(bracket.tournamentId, bracket.matchId, payload);
      if (!result.ok) {
        setError(result.error ?? 'Could not submit the bracket dispute. Try again.');
        return;
      }
    } else {
      submitDispute(matchId, payload);
    }
    setSubmittedRef(ref);
    setStep(2);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      labelledBy="dispute-title"
      className="dispute-modal"
    >
      <div className="modal-head">
        <div>
          <span className="eyebrow">FAIR PLAY // DISPUTE EVIDENCE</span>
          <h2 id="dispute-title">Submit dispute</h2>
        </div>
        <ModalClose onClose={onClose} />
      </div>

      <div className="modal-body">
        <div className={`dispute-window ${urgent ? 'urgent' : ''} ${expired ? 'expired' : ''}`}>
          <div className="dispute-window-top">
            <span className="dispute-window-label">
              <Clock size={15} /> {windowMins}-MINUTE EVIDENCE WINDOW
            </span>
            <span className="dispute-timer">{timerClock(msLeft)}</span>
          </div>
          <ProgressBar
            value={pct}
            tone={expired ? 'crimson' : urgent ? 'crimson' : 'amber'}
            height={5}
            glow
          />
          <span className="dispute-window-note">
            {expired
              ? 'Evidence window closed. This dispute can no longer be submitted.'
              : 'Upload your clip or paste a timestamped VOD link before the timer reaches 00:00.'}
          </span>
        </div>

        <StepIndicator steps={STEPS} current={step} className="modal-steps" />

        {step === 0 && (
          <div className="dispute-step">
            <div className="mr-warning-banner" role="alert">
              <ShieldAlert size={18} />
              <p>{warning}</p>
            </div>
            <label className="field-block" htmlFor="dispute-reason">
              <span className="field-label">Reason for dispute</span>
              <div className="select-wrap">
                <select
                  id="dispute-reason"
                  className="field-select"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                >
                  {REASONS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </div>
            </label>

            <label className="field-block" htmlFor="dispute-details">
              <span className="field-label">What happened?</span>
              <textarea
                id="dispute-details"
                className="field-textarea"
                rows={3}
                value={details}
                onChange={(event) => {
                  setDetails(event.target.value);
                  setError('');
                }}
                placeholder="Tell us what the final score should be and why. Include the game mode and any key moments."
                maxLength={600}
              />
              <span className="field-hint">{details.length}/600 · Be specific. False disputes may lower your Fair-Play score.</span>
            </label>

            <div className="dispute-evidence-grid">
              <div className="evidence-block">
                <span className="field-label">Upload video or screenshot</span>
                <div
                  className={`dropzone ${dragOver ? 'drag' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => inputRef.current?.click()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      inputRef.current?.click();
                    }
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragOver(false);
                    if (event.dataTransfer.files?.length) addFiles(event.dataTransfer.files);
                  }}
                >
                  <span className="dropzone-icon">
                    <Upload size={20} />
                  </span>
                  <strong>Drag &amp; drop clip or screenshot</strong>
                  <span>or click to browse</span>
                  <em>MP4, MOV, WebM, PNG, JPG · 720p+ required</em>
                </div>
                <input
                  ref={inputRef}
                  type="file"
                  accept="video/*,image/*"
                  multiple
                  className="sr-only"
                  onChange={(event) => {
                    if (event.target.files?.length) addFiles(event.target.files);
                    event.target.value = '';
                  }}
                />
                {files.length > 0 && (
                  <ul className="evidence-list">
                    {files.map((file, index) => {
                      const isVideo = file.type.startsWith('video/');
                      return (
                        <li key={`${file.name}-${file.size}-${index}`}>
                          <span className="evidence-icon">
                            {isVideo ? <FileVideo size={15} /> : <ImageIcon size={15} />}
                          </span>
                          <span className="evidence-copy">
                            <strong>{file.name}</strong>
                            <em>{formatBytes(file.size)} · {isVideo ? 'Video' : 'Screenshot'}</em>
                          </span>
                          <button
                            type="button"
                            className="evidence-remove"
                            onClick={() => setFiles((prev) => prev.filter((_, i) => i !== index))}
                            aria-label={`Remove ${file.name}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className="evidence-or" aria-hidden="true">
                <span>OR</span>
              </div>

              <div className="evidence-block">
                <span className="field-label">Timestamped VOD link</span>
                <label className="input-with-icon" htmlFor="dispute-url">
                  <Link2 size={15} />
                  <input
                    id="dispute-url"
                    type="url"
                    value={vodUrl}
                    onChange={(event) => {
                      setVodUrl(event.target.value);
                      setError('');
                    }}
                    placeholder="Twitch VOD or unlisted YouTube URL"
                    spellCheck={false}
                  />
                </label>
                <label className="field-block tight" htmlFor="dispute-timestamp">
                  <span className="field-label">
                    Timestamp <em className="required-tag">REQUIRED WITH LINK</em>
                  </span>
                  <div className="input-with-icon">
                    <Clock size={15} />
                    <input
                      id="dispute-timestamp"
                      type="text"
                      value={vodTimestamp}
                      onChange={(event) => {
                        setVodTimestamp(event.target.value);
                        setError('');
                      }}
                      placeholder="00:42:15"
                      inputMode="numeric"
                      spellCheck={false}
                    />
                  </div>
                </label>
                <p className="field-hint">
                  Clip must show the final score screen. Twitch VODs and unlisted YouTube links
                  only.
                </p>
              </div>
            </div>

            {error && (
              <div className="form-error" role="alert">
                <AlertTriangle size={15} />
                {error}
              </div>
            )}

            {expired && (
              <div className="form-error" role="alert">
                <ShieldAlert size={15} />
                Evidence window expired. The dispute can no longer be submitted from this match.
              </div>
            )}

            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={goReview} disabled={expired}>
                Review Evidence
                <CheckCircle2 size={16} />
              </button>
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="dispute-review">
            <div className="review-card">
              <span className="eyebrow">DISPUTE SUMMARY</span>
              <dl className="review-rows">
                <div>
                  <dt>Match</dt>
                  <dd className={matchLabel ? undefined : 'mono'}>
                    {matchLabel ?? matchId.toUpperCase()}
                  </dd>
                </div>
                <div>
                  <dt>Reason</dt>
                  <dd>{reason}</dd>
                </div>
                <div>
                  <dt>Your statement</dt>
                  <dd>{details.trim()}</dd>
                </div>
                <div>
                  <dt>Uploaded files</dt>
                  <dd>
                    {hasFiles
                      ? files.map((file) => `${file.name} (${formatBytes(file.size)})`).join(', ')
                      : 'None'}
                  </dd>
                </div>
                <div>
                  <dt>VOD link</dt>
                  <dd className="mono">{hasUrl ? `${vodUrl.trim()} @ ${vodTimestamp.trim()}` : 'None — file evidence only'}</dd>
                </div>
              </dl>
            </div>

            <div className="inline-note">
              <Info size={14} />
              Submitting locks this match in Disputed status. Our Fair Play team reviews both
              players&apos; evidence and VODs within 24 hours. Prize payments are held until a decision is
              made.
            </div>

            {expired && (
              <div className="form-error" role="alert">
                <ShieldAlert size={15} />
                Evidence window expired. Go back and start a new dispute only if the match is still
                active.
              </div>
            )}
            {error && !expired && (
              <div className="form-error" role="alert">
                <AlertTriangle size={15} />
                {error}
              </div>
            )}

            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={() => setStep(0)}>
                Back to Evidence
              </button>
              <button type="button" className="btn btn-dispute" onClick={handleSubmit} disabled={expired}>
                <ShieldAlert size={16} />
                Submit Dispute
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="dispute-submitted">
            <span className="success-orb amber big">
              <ShieldAlert size={34} />
            </span>
            <span className="eyebrow">DISPUTE LOCKED // UNDER REVIEW</span>
            <h3>Evidence received.</h3>
            <p>
              Match status is now <strong>Disputed</strong>. Our Fair Play team will review your
              evidence and VODs within 24 hours. Prize payments stay on hold until a decision is made.
            </p>
            <div className="entry-success-grid">
              <div>
                <span>DISPUTE REF</span>
                <strong className="mono">{submittedRef}</strong>
              </div>
              <div>
                <span>REASON</span>
                <strong>{reason}</strong>
              </div>
              <div>
                <span>FILES</span>
                <strong>{files.length} uploaded</strong>
              </div>
              <div>
                <span>RESOLUTION</span>
                <strong>Within 24 hours</strong>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn btn-primary" onClick={onClose}>
                {bracket ? 'Back to Bracket' : 'Back to Match Room'}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
