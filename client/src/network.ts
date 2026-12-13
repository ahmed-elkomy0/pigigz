// PiGigz runs as two fully separated deployments — one Pi app per network
// (Pi app network cannot change): Testnet gigs/orders/wallet live on the
// Testnet deployment + DB, Mainnet data on the Mainnet deployment + DB.
// The in-app toggle therefore navigates to the other network's deployment,
// which also keeps Pi SDK auth/payments bound to the correct Pi app.
export type PiNetworkMode = "testnet" | "mainnet";

export const NETWORK_URLS: Record<PiNetworkMode, string> = {
  testnet: "https://pigigz-pqzk.vercel.app",
  mainnet: "https://pigigz-mainnet.vercel.app",
};

export function detectNetworkMode(hostname: string): PiNetworkMode {
  const host = hostname.toLowerCase();
  if (host.includes("mainnet") || host === "app9242.pinet.com") return "mainnet";
  // Testnet deployment, Pi Sandbox, local dev, and anything unknown default
  // to Testnet so real Pi is never touched by accident.
  return "testnet";
}

export function otherNetwork(mode: PiNetworkMode): PiNetworkMode {
  return mode === "mainnet" ? "testnet" : "mainnet";
}

export function networkSwitchUrl(mode: PiNetworkMode, lang: string): string {
  return `${NETWORK_URLS[mode]}/?lang=${encodeURIComponent(lang)}`;
}
