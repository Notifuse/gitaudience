/**
 * The address of the client for the limits by IP (model §5, P29; fiche 04,
 * threat 10): `TRUST_PROXY` is the number of proxy hops trusted in front of
 * the api. With 0, `X-Forwarded-For` is ignored and the address of the
 * connection is used; with n, the n-th address from the right of
 * `X-Forwarded-For` (the one the outermost trusted proxy saw), as Express
 * does with `trust proxy` set to a number.
 */
export function clientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: number,
): string {
  const direct = normalize(remoteAddress ?? 'unknown');
  if (trustProxy <= 0 || forwardedFor === undefined) return direct;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor)
    .split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop !== '');
  // The chain as the api sees it: the forwarded addresses, then the connection.
  const chain = [...hops, direct];
  const index = Math.max(0, chain.length - 1 - trustProxy);
  return normalize(chain[index] ?? direct);
}

/** An IPv4 address mapped in IPv6 (`::ffff:10.0.0.1`) counts as the IPv4 address. */
function normalize(address: string): string {
  return address.startsWith('::ffff:') && address.includes('.') ? address.slice('::ffff:'.length) : address;
}
