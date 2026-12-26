import type { AppDatabase } from '../types';
import type { BanRiskLevel, DisciplineLogItem, PlayerDisciplineSummary } from './playerProfile';

/**
 * Sandbox discipline log shared by Player Inspector's Discipline Counter and
 * the Withdrawals safety locks so both screens always show the same record.
 */
export function buildDemoDisciplineLogs(
  db: AppDatabase,
  target: { id: string; username: string },
): DisciplineLogItem[] {
  const baseLogs: DisciplineLogItem[] = [];

  for (const strike of db.strikes) {
    if (strike.playerId !== target.id && strike.username !== target.username) continue;
    baseLogs.push({
      id: `demo-strike:${strike.id}`,
      created_at: new Date(strike.createdAt).toISOString(),
      infraction_type: 'False score submission',
      category: 'strike',
      match_id: strike.matchId ?? null,
      h2h_match_id: strike.matchId ?? null,
      tournament_id: null,
      tournament_match_id: null,
      case_id: strike.disputeId ?? null,
      issued_by_id: null,
      issued_by: strike.issuedBy || 'AI Auto-Strike',
      notes: strike.reason,
      status: strike.banned ? 'banned' : (strike.action ?? 'warning'),
      counts_toward_total: true,
      metadata: { legacy_kind: strike.kind, action: strike.action, sandbox: true },
    });
  }
  for (const flag of db.antiCheatFlags) {
    if (flag.playerId !== target.id && flag.username !== target.username) continue;
    if (flag.type === 'clip_created') continue;
    const typeLabel: Record<string, string> = {
      stream_offline: 'Mid-match stream offline disconnect',
      deleted_vod: 'Deleted VOD (404) flag',
      clip_missing: 'Clip missing flag',
      duplicate_device: 'Duplicate device / multi-account flag',
      new_account: 'New account flag',
    };
    baseLogs.push({
      id: `demo-flag:${flag.id}`,
      created_at: new Date(flag.createdAt).toISOString(),
      infraction_type: typeLabel[flag.type] ?? flag.type,
      category: 'flag',
      match_id: flag.matchId ?? null,
      h2h_match_id: flag.matchId ?? null,
      tournament_id: null,
      tournament_match_id: null,
      case_id: flag.disputeId ?? null,
      issued_by_id: null,
      issued_by: 'AI Auto-Flag',
      notes: flag.detail,
      status: flag.resolved ? 'resolved' : 'active',
      counts_toward_total: true,
      metadata: { source: flag.source, flag_type: flag.type, sandbox: true },
    });
  }
  for (const enf of db.enforcements) {
    if (enf.playerId !== target.id && enf.username !== target.username) continue;
    baseLogs.push({
      id: `demo-enf:${enf.id}`,
      created_at: new Date(enf.createdAt).toISOString(),
      infraction_type:
        enf.type === 'warn'
          ? 'Manual staff warning'
          : enf.type === 'suspend'
            ? 'Account suspended'
            : 'Account banned',
      category: 'manual',
      match_id: null,
      h2h_match_id: null,
      tournament_id: null,
      tournament_match_id: null,
      case_id: null,
      issued_by_id: null,
      issued_by: enf.issuedBy || 'Staff',
      notes: enf.reason,
      status: enf.type,
      counts_toward_total: true,
      metadata: { sandbox: true },
    });
  }
  return baseLogs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

export function summarizeDisciplineLogs(logs: DisciplineLogItem[]): PlayerDisciplineSummary {
  const total = logs.filter((item) => item.counts_toward_total).length;
  const risk: BanRiskLevel = total <= 1 ? 'clean' : total === 2 ? 'warning' : 'ban_review';
  return {
    total_count: total,
    ban_risk: total <= 1 ? 'Clean' : total === 2 ? 'Warning Threshold' : 'Ban Review Recommended',
    ban_risk_level: risk,
    log: logs,
  };
}
