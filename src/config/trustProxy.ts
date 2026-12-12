export type TrustProxySetting = boolean | number | string;

/**
 * TRUST_PROXY examples: "0" (default), "1" (one reverse proxy such as Render/nginx),
 * or a comma-separated list of trusted proxy addresses/CIDRs.
 * "true" is rejected because it lets any client spoof its IP via X-Forwarded-For.
 */
export function resolveTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? '0').trim();
  const lower = value.toLowerCase();

  if (lower === '' || lower === '0' || lower === 'false') return false;

  if (lower === 'true') {
    throw new Error(
      'TRUST_PROXY=true trusts every client-supplied X-Forwarded-For header. Use a hop count (e.g. 1) or a list of trusted proxy addresses.',
    );
  }

  if (/^\d+$/.test(value)) return Number(value);

  return value;
}