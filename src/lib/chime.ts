/** Tiny WebAudio chime used by staff dispute toasts and player match alerts. */
export function playAlertChime(kind: 'staff' | 'player' = 'player'): void {
  if (typeof window === 'undefined') return;
  try {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const notes = kind === 'staff' ? [880, 1174.66] : [659.25, 987.77];
    const startedAt = ctx.currentTime + 0.02;
    notes.forEach((frequency, index) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, startedAt + index * 0.14);
      gain.gain.setValueAtTime(0.0001, startedAt + index * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.08, startedAt + index * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, startedAt + index * 0.14 + 0.22);
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(startedAt + index * 0.14);
      oscillator.stop(startedAt + index * 0.14 + 0.24);
    });
    window.setTimeout(() => void ctx.close().catch(() => undefined), 900);
  } catch {
    // Audio is optional; browsers may block it until the first user gesture.
  }
}
