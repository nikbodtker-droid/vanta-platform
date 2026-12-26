import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Dev/preview proxy: the public /watch feed polls the AI referee match feed (GET /wager/{match_id})
 * and the AI Stream Sandbox calls POST /clip-review/sandbox-scan on the same origin.
 * Both forward to the self-hosted AI referee (ai-referee/main.py).
 * Override the target with AI_VISION_WORKER_URL (local PC / ngrok) or AI_REFEREE_URL.
 * The server-side AI_WORKER_SECRET is injected as X-VANTA-WORKER-SECRET for proxied
 * requests, so the shared secret is never exposed in the browser bundle.
 *
 * GET /api/twitch-vod?id=<videoId> is a small same-origin helper for the AI Stream
 * Sandbox: it reads a public VOD's lengthSeconds/title from Twitch GQL so the
 * sandbox clock and Auto-Simulation can stop when the recorded VOD ends. Twitch GQL
 * does not allow browser CORS, so the lookup runs here in dev and preview.
 */
type VodRequest = { url?: string };
type VodResponse = {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  end: (body?: string) => void;
};
type MiddlewareNext = () => void;

const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TWITCH_VOD_QUERY = `query VideoMeta($id: ID!) {
  video(id: $id) { id lengthSeconds title game { displayName } }
}`;

async function twitchVodMeta(req: VodRequest, res: VodResponse, next: MiddlewareNext): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://vanta.local');
  if (url.pathname !== '/api/twitch-vod') {
    next();
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'public, max-age=300');
  const id = (url.searchParams.get('id') ?? '').trim();
  if (!/^\d{5,}$/.test(id)) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: 'INVALID_VOD_ID' }));
    return;
  }
  try {
    const upstream = await fetch(TWITCH_GQL_URL, {
      method: 'POST',
      headers: { 'Client-ID': TWITCH_WEB_CLIENT_ID, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: TWITCH_VOD_QUERY, variables: { id } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: 'TWITCH_GQL_FAILED' }));
      return;
    }
    const payload = (await upstream.json()) as {
      data?: {
        video?: {
          id?: string;
          lengthSeconds?: number;
          title?: string | null;
          game?: { displayName?: string | null } | null;
        } | null;
      };
    };
    const video = payload?.data?.video;
    if (!video || typeof video.lengthSeconds !== 'number' || !Number.isFinite(video.lengthSeconds)) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'VOD_NOT_FOUND' }));
      return;
    }
    res.statusCode = 200;
    res.end(
      JSON.stringify({
        id: String(video.id ?? id),
        lengthSeconds: Math.max(0, Math.round(video.lengthSeconds)),
        title: video.title ?? null,
        game: video.game?.displayName ?? null,
      }),
    );
  } catch {
    res.statusCode = 502;
    res.end(JSON.stringify({ error: 'TWITCH_GQL_UNAVAILABLE' }));
  }
}

const twitchVodPlugin = {
  name: 'vanta-twitch-vod-meta',
  configureServer(server: { middlewares: { use: (handler: typeof twitchVodMeta) => void } }) {
    server.middlewares.use(twitchVodMeta);
  },
  configurePreviewServer(server: { middlewares: { use: (handler: typeof twitchVodMeta) => void } }) {
    server.middlewares.use(twitchVodMeta);
  },
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // Local PC / ngrok worker URL. When set it wins over AI_REFEREE_URL, so blank
  // RunPod secrets connect straight to the direct worker (same-origin via this proxy).
  const directWorkerUrl = String(env.AI_VISION_WORKER_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const refereeTarget = directWorkerUrl || env.AI_REFEREE_URL || 'http://127.0.0.1:8000';
  const workerSecret = String(env.AI_WORKER_SECRET ?? '').trim();
  const refereeProxy = {
    target: refereeTarget,
    changeOrigin: true,
    configure(proxyServer: {
      on: (
        event: 'error',
        listener: (err: Error, req: unknown, res: { writeHead?: (code: number, headers: Record<string, string>) => void; end?: (body: string) => void; headersSent?: boolean } | unknown) => void,
      ) => void;
    }) {
      // Skip the ngrok free-tier browser warning for proxied JSON API calls.
      const events = proxyServer as unknown as {
        on: (
          event: string,
          listener: (proxyReq: {
            setHeader: (name: string, value: string) => void;
            removeHeader?: (name: string) => void;
          }) => void,
        ) => void;
      };
      events.on('proxyReq', (proxyReq) => {
        proxyReq.setHeader('ngrok-skip-browser-warning', 'true');
        // Never trust a client-supplied worker secret; overwrite with the server value.
        proxyReq.removeHeader?.('x-vanta-worker-secret');
        // Server-side only: never expose AI_WORKER_SECRET through a VITE_ variable.
        if (workerSecret) proxyReq.setHeader('X-VANTA-WORKER-SECRET', workerSecret);
      });
      // Referee offline: answer with a quiet 503 JSON so the feed can fall back to its demo simulation
      // and the AI Stream Sandbox can show its offline state.
      proxyServer.on('error', (_err, _req, res) => {
        const response = res as {
          writeHead?: (code: number, headers: Record<string, string>) => void;
          end?: (body: string) => void;
          headersSent?: boolean;
        };
        if (response?.writeHead && response.end && !response.headersSent) {
          response.writeHead(503, { 'Content-Type': 'application/json' });
          response.end('{"error":"AI_REFEREE_OFFLINE"}');
        }
      });
    },
  };
  const proxy = {
    '/wager': refereeProxy,
    '/clip-review': refereeProxy,
    '/vision': refereeProxy,
    '/gatekeeper': refereeProxy,
    '/start-wager': refereeProxy,
    '/stream/start': refereeProxy,
    '/healthz': refereeProxy,
    '/health': refereeProxy,
  };
  return {
    plugins: [react(), twitchVodPlugin],
    server: {
      host: '0.0.0.0',
      port: 3000,
      strictPort: true,
      proxy,
    },
    preview: {
      host: '0.0.0.0',
      port: 3000,
      proxy,
    },
  };
});
