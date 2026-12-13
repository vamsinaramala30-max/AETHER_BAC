export type TrustProxySetting = boolean | number | string;

/**
 * Decides Express's `trust proxy` setting, which controls what `req.ip` is.
 *
 * TRUST_PROXY examples: "0" (never trust), "1" (one reverse proxy such as Render/nginx),
 * or a comma-separated list of trusted proxy addresses/CIDRs.
 *
 * When TRUST_PROXY is not set at all and the app runs on Render (Render sets RENDER=true),
 * exactly one proxy sits in front of the app, so one hop is trusted. Without this every
 * visitor appears to come from Render's proxy IP and all users share one rate-limit counter.
 * An explicit "0" still turns trusting off.
 *
 * "true" is rejected because it lets any client spoof its IP via X-Forwarded-For.
 */
export function resolveTrustProxy(
  raw: string | undefined,
  runtimeEnv: Record<string, string | undefined> = process.env,
): TrustProxySetting {
  const value = (raw ?? '').trim();
  const lower = value.toLowerCase();

  if (value === '') {
    return runtimeEnv.RENDER === 'true' ? 1 : false;
  }

  if (lower === '0' || lower === 'false') return false;

  if (lower === 'true') {
    throw new Error(
      'TRUST_PROXY=true trusts every client-supplied X-Forwarded-For header. Use a hop count (e.g. 1) or a list of trusted proxy addresses.',
    );
  }

  if (/^\d+$/.test(value)) return Number(value);

  return value;
}