// Minimal Deno global declarations for typechecking Edge Functions with `tsc`.
// The runtime (Deno / Supabase Edge Runtime) provides the real implementation.

declare namespace Deno {
  function serve(
    handler: (req: Request, info?: { remoteAddr?: { hostname?: string; port?: number } }) => Response | Promise<Response>,
    options?: { port?: number; hostname?: string; onListen?: (addr: { hostname: string; port: number }) => void },
  ): unknown;

  const env: {
    get(name: string): string | undefined;
  };
}
