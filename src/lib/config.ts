/**
 * Runtime configuration from `.env` / `.env.example` / Hostinger env vars.
 * Secrets are only read on the server; NEXT_PUBLIC_* are available in the browser.
 */

function env(name: string): string | undefined {
  const value = process.env[name];
  if (value == null) return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function envFlag(name: string): boolean {
  return env(name)?.toLowerCase() === "true";
}

export function isSupabaseConfigured(): boolean {
  const url = env("NEXT_PUBLIC_SUPABASE_URL");
  const key = env("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  return Boolean(
    url &&
      key &&
      !url.includes("your-project") &&
      key !== "your-anon-key"
  );
}

function isUsableApiKey(value: string | undefined, placeholder: string): value is string {
  return Boolean(value && value !== placeholder && value.length > 20);
}

/**
 * Cloud AI key — Groq-compatible.
 * Prefer GROK_API_KEY (existing .env name), also accept GROQ_API_KEY.
 */
export function getCloudAiApiKey(): string | undefined {
  const grok = env("GROK_API_KEY");
  if (isUsableApiKey(grok, "gsk-your-key-here")) return grok;
  const groq = env("GROQ_API_KEY");
  if (isUsableApiKey(groq, "gsk-your-key-here")) return groq;
  // Legacy OpenAI key still accepted if present.
  const openai = env("OPENAI_API_KEY");
  if (isUsableApiKey(openai, "sk-your-key-here")) return openai;
  return undefined;
}

export function isOpenAIConfigured(): boolean {
  return Boolean(getCloudAiApiKey());
}

function usesGroqEndpoint(key: string): boolean {
  return Boolean(
    env("GROK_API_KEY") ||
      env("GROQ_API_KEY") ||
      key.startsWith("gsk_")
  );
}

/** Groq OpenAI-compatible API when using a GROK_/GROQ_/gsk_ key; otherwise OpenAI default. */
export function getCloudAiBaseUrl(): string | undefined {
  const key = getCloudAiApiKey();
  if (!key) return undefined;
  if (usesGroqEndpoint(key)) {
    return (
      env("GROK_BASE_URL") ||
      env("GROQ_BASE_URL") ||
      "https://api.groq.com/openai/v1"
    );
  }
  return env("OPENAI_BASE_URL");
}

export function isDemoMode(): boolean {
  // NEXT_PUBLIC_ keeps the browser auth form on the same path as the server.
  if (envFlag("LIFEPILOT_FORCE_DEMO") || envFlag("NEXT_PUBLIC_LIFEPILOT_FORCE_DEMO")) {
    return true;
  }
  return !isSupabaseConfigured();
}

function isUsingGroq(): boolean {
  const key = getCloudAiApiKey();
  return Boolean(key && (usesGroqEndpoint(key) || key.startsWith("gsk_")));
}

/** Primary chat model. Groq default: openai/gpt-oss-120b. */
export function getOpenAIModel(): string {
  return (
    env("GROK_MODEL") ||
    env("GROQ_MODEL") ||
    env("OPENAI_MODEL") ||
    (isUsingGroq() ? "openai/gpt-oss-120b" : "gpt-4o-mini")
  );
}

/**
 * Secondary model used automatically when the primary returns HTTP 404
 * (model missing), 413/TPM "request too large", 429, 5xx, or stream errors.
 * Groq default: openai/gpt-oss-20b.
 */
export function getOpenAIFallbackModel(): string | undefined {
  const explicit =
    env("GROK_FALLBACK_MODEL") ||
    env("GROQ_FALLBACK_MODEL") ||
    env("OPENAI_FALLBACK_MODEL");
  if (explicit) return explicit;
  if (!isUsingGroq()) return undefined;
  const primary = getOpenAIModel();
  const fallback = "openai/gpt-oss-20b";
  return primary === fallback ? undefined : fallback;
}

export function getSessionSecret(): string {
  return (
    env("LIFEPILOT_SESSION_SECRET") ||
    env("NEXT_PUBLIC_SUPABASE_ANON_KEY") ||
    "lifepilot-local-session-secret"
  );
}

/** Safe summary for /api/health — never includes secret values. */
export function getEnvStatus() {
  return {
    demoMode: isDemoMode(),
    forceDemo: envFlag("LIFEPILOT_FORCE_DEMO") || envFlag("NEXT_PUBLIC_LIFEPILOT_FORCE_DEMO"),
    supabase: isSupabaseConfigured(),
    openai: isOpenAIConfigured(),
    sessionSecretSet: Boolean(env("LIFEPILOT_SESSION_SECRET")),
    openaiModel: getOpenAIModel(),
  };
}

export const APP_NAME = "LifePilot";
export const DEFAULT_TIMEZONE = "Asia/Karachi";
export const DEMO_USER_ID = "demo-user-00000000-0000-4000-8000-000000000001";
export const DEMO_USER_EMAIL = "demo@lifepilot.local";
