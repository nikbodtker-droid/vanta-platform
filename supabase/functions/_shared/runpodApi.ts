// RunPod REST API calls, pod health probes and the direct-worker fallback.
import {
  DEFAULT_MAX_PODS,
  MATCHES_PER_POD,
  POD_CONTAINER_DISK_GB,
  POD_VOLUME_DISK_GB,
  defaultGetEnv,
  errorMessage,
  iso,
  publicStatus,
  trim,
  type ControllerRow,
  type DirectWorkerConfig,
  type FetchLike,
  type GetEnv,
  type InspectResult,
  type PublicAiWorkerStatus,
  type RunpodConfig,
} from './runpodCore.ts';

export function readRunpodConfig(getEnv: GetEnv = defaultGetEnv): RunpodConfig | null {
  const apiKey = trim(getEnv('RUNPOD_API_KEY'));
  const podId = trim(getEnv('RUNPOD_POD_ID'));
  if (!apiKey || !podId) return null;
  const apiBaseUrl = (trim(getEnv('RUNPOD_API_BASE_URL')) || 'https://api.runpod.io/v2').replace(/\/+$/, '');
  const workerPort = trim(getEnv('RUNPOD_WORKER_PORT')) || '8000';
  const explicitHealth = trim(getEnv('RUNPOD_WORKER_HEALTH_URL'));
  const healthUrl = explicitHealth
    ? explicitHealth.endsWith('/healthz')
      ? explicitHealth
      : `${explicitHealth.replace(/\/+$/, '')}/healthz`
    : workerHealthUrl(podId, workerPort);
  const workerSecret = trim(getEnv('AI_WORKER_SECRET')) || undefined;
  const maxRaw = Number.parseInt(trim(getEnv('RUNPOD_MAX_PODS')) || '', 10);
  const maxPods = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.min(32, maxRaw) : DEFAULT_MAX_PODS;
  const podTemplateId = trim(getEnv('RUNPOD_POD_TEMPLATE_ID')) || trim(getEnv('RUNPOD_TEMPLATE_ID')) || undefined;
  const gpuTypeIds = (trim(getEnv('RUNPOD_GPU_TYPE_IDS')) || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    apiKey,
    podId,
    apiBaseUrl,
    healthUrl,
    workerSecret,
    workerPort,
    matchesPerPod: MATCHES_PER_POD,
    maxPods,
    containerDiskGb: POD_CONTAINER_DISK_GB,
    volumeDiskGb: POD_VOLUME_DISK_GB,
    ...(podTemplateId ? { podTemplateId } : {}),
    ...(gpuTypeIds.length ? { gpuTypeIds } : {}),
  };
}

/** RunPod proxy health URL for a pod id and worker port. */
export function workerHealthUrl(podId: string, workerPort = '8000'): string {
  return `https://${podId.toLowerCase()}-${workerPort}.proxy.runpod.net/healthz`;
}

/** Local PC / ngrok worker URL used when RunPod is not configured. */
export function readDirectWorkerConfig(getEnv: GetEnv = defaultGetEnv): DirectWorkerConfig | null {
  const raw = trim(getEnv('AI_VISION_WORKER_URL')).replace(/\/+$/, '');
  if (!raw) return null;
  const workerSecret = trim(getEnv('AI_WORKER_SECRET')) || undefined;
  if (/\/healthz$/i.test(raw)) {
    const root = raw.replace(/\/healthz$/i, '');
    return { url: root, healthUrl: raw, workerSecret };
  }
  const root = /\/vision$/i.test(raw) ? raw.replace(/\/vision$/i, '') : raw;
  return { url: root, healthUrl: `${root}/healthz`, workerSecret };
}

export function normalizePodStatus(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const pod = obj.pod && typeof obj.pod === 'object' ? (obj.pod as Record<string, unknown>) : obj;
  const status = pod.status;
  return typeof status === 'string' && status.trim() ? status.trim().toUpperCase() : null;
}

function extractRunpodError(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['detail', 'message', 'title', 'error']) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300);
    }
  }
  return `HTTP ${status}`;
}

async function runpodRequest(
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
  let response: Response;
  try {
    response = await fetchImpl(`${cfg.apiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
  } catch (error) {
    return { ok: false, status: 0, data: null, error: `RunPod API did not answer: ${errorMessage(error)}` };
  }
  const text = await response.text();
  let data: unknown = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      data,
      error: `RunPod API HTTP ${response.status}: ${extractRunpodError(data, response.status)}`,
    };
  }
  return { ok: true, status: response.status, data };
}

async function getPod(cfg: RunpodConfig, fetchImpl: FetchLike) {
  return runpodRequest(cfg, fetchImpl, 'GET', `/pods/${encodeURIComponent(cfg.podId)}`);
}

export async function podAction(cfg: RunpodConfig, action: 'start' | 'stop', fetchImpl: FetchLike) {
  return podActionForPod(cfg, cfg.podId, action, fetchImpl);
}

/** Start or stop a specific worker pod (primary or autoscaled pod). */
export async function podActionForPod(
  cfg: RunpodConfig,
  podId: string,
  action: 'start' | 'stop',
  fetchImpl: FetchLike,
) {
  return runpodRequest(cfg, fetchImpl, 'POST', `/pods/${encodeURIComponent(podId)}/action`, { action });
}

/** Extract the RunPod pod id from a create response (`{id}` or `{pod:{id}}`). */
export function extractPodId(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const pod = obj.pod && typeof obj.pod === 'object' ? (obj.pod as Record<string, unknown>) : obj;
  const id = pod.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/** Create a scaled RunPod worker pod with 4 matches/pod, 15 GB container disk, 0 GB volume disk. */
export async function createWorkerPod(
  cfg: RunpodConfig,
  fetchImpl: FetchLike,
  opts: { name: string; env?: Record<string, string> },
) {
  if (!cfg.podTemplateId) {
    return { ok: false, status: 0, data: null, error: 'RUNPOD template id is not configured.' };
  }
  const env: Record<string, string> = {
    MAX_CONCURRENT_MATCHES: String(MATCHES_PER_POD),
    ...(opts.env ?? {}),
  };
  const body: Record<string, unknown> = {
    name: opts.name,
    templateId: cfg.podTemplateId,
    containerDiskInGb: POD_CONTAINER_DISK_GB,
    volumeInGb: POD_VOLUME_DISK_GB,
    gpuCount: 1,
    ports: [`${cfg.workerPort}/http`],
    env,
  };
  if (cfg.gpuTypeIds?.length) body.gpuTypeIds = cfg.gpuTypeIds;
  return runpodRequest(cfg, fetchImpl, 'POST', '/pods', body);
}

export async function probeHealthUrl(
  url: string,
  fetchImpl: FetchLike,
  workerSecret: string = trim(defaultGetEnv('AI_WORKER_SECRET')),
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      // ngrok free URLs show an HTML warning without this header; JSON clients skip it.
      headers: {
        Accept: 'application/json',
        'ngrok-skip-browser-warning': 'true',
        ...(workerSecret ? { 'X-VANTA-WORKER-SECRET': workerSecret } : {}),
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

const DIRECT_HEALTH_CACHE_MS = 4000;
const directHealthCache = new Map<string, { ok: boolean; at: number }>();

/** Cache direct-worker health briefly so anonymous status polls cannot hammer ngrok. */
async function probeDirectHealth(
  url: string,
  fetchImpl: FetchLike,
  nowMs: number,
  workerSecret?: string,
): Promise<boolean> {
  const cached = directHealthCache.get(url);
  if (cached && nowMs >= cached.at && nowMs - cached.at < DIRECT_HEALTH_CACHE_MS) return cached.ok;
  const ok = await probeHealthUrl(url, fetchImpl, workerSecret);
  if (directHealthCache.size >= 25) directHealthCache.clear();
  directHealthCache.set(url, { ok, at: nowMs });
  return ok;
}

export async function publicDirectStatus(
  direct: DirectWorkerConfig,
  fetchImpl: FetchLike,
  nowMs: number,
  active: number,
): Promise<PublicAiWorkerStatus> {
  const online = await probeDirectHealth(direct.healthUrl, fetchImpl, nowMs, direct.workerSecret);
  return {
    ...publicStatus(null, null, nowMs),
    provider: 'direct',
    direct: true,
    state: online ? 'awake' : 'offline',
    label: online ? 'AWAKE (DIRECT)' : 'DIRECT WORKER OFFLINE',
    awake: online,
    health_ok: online,
    hourly_cost_usd: 0,
    active_matches: Math.max(0, active),
    last_checked_at: iso(nowMs),
  };
}

export async function inspectPod(cfg: RunpodConfig, fetchImpl: FetchLike, row: ControllerRow): Promise<InspectResult> {
  const pod = await getPod(cfg, fetchImpl);
  if (!pod.ok) {
    return { ok: false, error: pod.error, podStatus: null, healthOk: false, derived: null };
  }
  const podStatus = normalizePodStatus(pod.data);
  const wasStopping = row.observed_state === 'stopping';
  if (podStatus === 'RUNNING' && wasStopping) {
    return { ok: true, podStatus, healthOk: false, derived: 'stopping' };
  }
  if (podStatus === 'RUNNING') {
    const healthOk = await probeHealthUrl(cfg.healthUrl, fetchImpl, cfg.workerSecret);
    return { ok: true, podStatus, healthOk, derived: healthOk ? 'awake' : 'waking' };
  }
  if (podStatus === 'STARTING' || podStatus === 'PROVISIONING') {
    return { ok: true, podStatus, healthOk: false, derived: wasStopping ? 'stopping' : 'waking' };
  }
  if (podStatus === 'EXITED' || podStatus === 'ERROR' || podStatus === 'TERMINATED') {
    return { ok: true, podStatus, healthOk: false, derived: 'sleeping' };
  }
  return { ok: true, podStatus, healthOk: false, derived: 'unknown' };
}
