/**
 * The outbound proxy, from `API_ANYTHING_PROXY` (`host:port`, or a full URL when the proxy needs
 * credentials). Opt-in like ultra mode: unset means the machine's own connection. Shared by the
 * browser tiers and tier 1's ultra transport.
 */
export function proxyChoice(): { server: string } | undefined {
  const raw = process.env.API_ANYTHING_PROXY?.trim();
  if (!raw) return undefined;
  return { server: /^\w+:\/\//.test(raw) ? raw : `http://${raw}` };
}
