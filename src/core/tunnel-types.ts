/** Ephemeral tunnels: free tiers may hand out a different hostname on reconnect. */
export const EPHEMERAL_TUNNEL_PROVIDERS = ['cloudflare', 'pinggy', 'localhostrun', 'nport'] as const;
export type EphemeralTunnelProvider = typeof EPHEMERAL_TUNNEL_PROVIDERS[number];

/** Tailscale-backed tunnels expose a stable Tailscale HTTPS name. */
export const TAILSCALE_TUNNEL_PROVIDERS = ['tailscale', 'tailscale-serve'] as const;
export type TailscaleTunnelProvider = typeof TAILSCALE_TUNNEL_PROVIDERS[number];

export type TunnelProviderName = EphemeralTunnelProvider | TailscaleTunnelProvider;

export const TUNNEL_PROVIDER_NAMES: readonly TunnelProviderName[] = [
  ...EPHEMERAL_TUNNEL_PROVIDERS,
  ...TAILSCALE_TUNNEL_PROVIDERS,
];

export function isTunnelProviderName(value: string): value is TunnelProviderName {
  return (TUNNEL_PROVIDER_NAMES as readonly string[]).includes(value);
}

export function isStableTunnelProvider(provider: string | undefined): provider is TailscaleTunnelProvider {
  return provider === 'tailscale' || provider === 'tailscale-serve';
}
