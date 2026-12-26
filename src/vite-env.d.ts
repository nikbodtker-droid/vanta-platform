/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Supabase project URL (public, safe for the browser). */
  readonly VITE_SUPABASE_URL?: string;
  /** Supabase publishable key (public, safe for the browser). */
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
