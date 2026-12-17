import { Asset, Networks } from '@stellar/stellar-sdk'

/** The Stellar networks x402 names, and what reading each one needs. */
export interface StellarNetwork {
  /** The label nostro stores movements under. */
  readonly label: string
  readonly passphrase: string
  readonly horizonUrl: string
  /** Circle's USDC, the asset x402 charges in by default. */
  readonly usdc: string
}

const NETWORKS: Readonly<Record<string, StellarNetwork>> = {
  'stellar:testnet': {
    label: 'testnet',
    passphrase: Networks.TESTNET,
    horizonUrl: 'https://horizon-testnet.stellar.org',
    usdc: 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  },
  'stellar:pubnet': {
    label: 'pubnet',
    passphrase: Networks.PUBLIC,
    horizonUrl: 'https://horizon.stellar.org',
    usdc: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  },
}

export function isKnownNetwork(network: string): boolean {
  return Object.hasOwn(NETWORKS, network)
}

export function stellarNetwork(network: string): StellarNetwork {
  const found = isKnownNetwork(network) ? NETWORKS[network] : undefined
  if (found === undefined) throw new Error(`unknown Stellar network: ${network}`)
  return found
}

/**
 * The contract address of a classic asset (`native` or `CODE:ISSUER`).
 * x402 names assets by contract; Horizon names them by code and issuer.
 */
export function contractOf(asset: string, network: StellarNetwork): string {
  if (asset === 'native') return Asset.native().contractId(network.passphrase)
  const [code, issuer, ...rest] = asset.split(':')
  if (!code || !issuer || rest.length > 0) throw new Error(`not an asset: ${asset} (expected native or CODE:ISSUER)`)
  return new Asset(code, issuer).contractId(network.passphrase)
}
