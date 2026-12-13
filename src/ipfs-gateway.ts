export const DEFAULT_IPFS_GATEWAY_URL = "https://ipfs.fabrica.land";
const SAFE_HOSTNAME_RE = /^[A-Za-z0-9.-]+$/;

/**
 * Normalizes an IPFS gateway base URL: https only, hostname restricted to
 * `[A-Za-z0-9.-]`, no credentials, query, or hash, with trailing slashes and
 * trailing `/ipfs` stripped. Empty or invalid values fall back to
 * DEFAULT_IPFS_GATEWAY_URL.
 */
export function normalizeIpfsGatewayUrl(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_IPFS_GATEWAY_URL;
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
      return DEFAULT_IPFS_GATEWAY_URL;
    }
    const path = parsed.pathname.replace(/\/+$/, "").replace(/\/ipfs$/i, "").replace(/\/+$/, "");
    return `${parsed.origin}${path}`;
  } catch {
    return DEFAULT_IPFS_GATEWAY_URL;
  }
}

export function ipfsGatewayPrefix(baseUrl: string): string {
  return `${normalizeIpfsGatewayUrl(baseUrl)}/ipfs/`;
}

export function ipfsGatewayOrigin(baseUrl: string): string {
  return new URL(normalizeIpfsGatewayUrl(baseUrl)).origin;
}

export function ipfsGatewayHostname(baseUrl: string): string {
  return new URL(normalizeIpfsGatewayUrl(baseUrl)).hostname;
}
