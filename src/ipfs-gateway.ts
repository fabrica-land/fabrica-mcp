export const DEFAULT_IPFS_GATEWAY_URL = "https://ipfs.fabrica.land";
const SAFE_HOSTNAME_RE = /^[A-Za-z0-9.-]+$/;

function validateIpfsGatewayUrl(raw?: string | null): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      !SAFE_HOSTNAME_RE.test(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Normalizes an IPFS gateway base URL: https only, hostname restricted to
 * `[A-Za-z0-9.-]`, no credentials, query, or hash, with trailing slashes and
 * trailing `/ipfs` stripped. Empty or invalid values fall back to
 * DEFAULT_IPFS_GATEWAY_URL.
 */
export function normalizeIpfsGatewayUrl(raw?: string | null): string {
  const parsed = validateIpfsGatewayUrl(raw);
  if (!parsed) return DEFAULT_IPFS_GATEWAY_URL;
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\/ipfs$/i, "").replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

/**
 * Builds the `/ipfs/` prefix from an already-normalized gateway base URL
 * without stripping `/ipfs` again.
 */
export function ipfsGatewayPrefix(baseUrl: string): string {
  const parsed = validateIpfsGatewayUrl(baseUrl);
  if (!parsed) return `${DEFAULT_IPFS_GATEWAY_URL}/ipfs/`;
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}/ipfs/`;
}

export function ipfsGatewayOrigin(baseUrl: string): string {
  const parsed = validateIpfsGatewayUrl(baseUrl);
  return parsed ? parsed.origin : new URL(DEFAULT_IPFS_GATEWAY_URL).origin;
}

export function ipfsGatewayHostname(baseUrl: string): string {
  const parsed = validateIpfsGatewayUrl(baseUrl);
  return parsed ? parsed.hostname : new URL(DEFAULT_IPFS_GATEWAY_URL).hostname;
}
