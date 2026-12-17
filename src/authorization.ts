import { Address, FeeBumpTransaction, scValToNative, TransactionBuilder, type xdr } from '@stellar/stellar-sdk'
import type { StellarNetwork } from './networks.js'

/**
 * A token transfer the buyer signed for.
 *
 * The nonce is what makes this useful. Stellar refuses to use an address's
 * nonce twice, and whoever submits the transaction cannot change it without
 * breaking the signature. So `payer` and `nonce` identify one payment, both in
 * the request the seller received and in the transaction on the ledger,
 * whatever the facilitator says about it.
 */
export interface Authorization {
  /** `payer:nonce`. */
  readonly id: string
  readonly payer: string
  readonly nonce: string
  /** The last ledger the signature is valid in. After it, this payment can never settle. */
  readonly expirationLedger: number
}

/** Every token transfer authorised by a signed nonce in a transaction envelope. */
export function authorizationsIn(envelopeXdr: string, network: StellarNetwork): Authorization[] {
  const parsed = TransactionBuilder.fromXdr(envelopeXdr, network.passphrase)
  const transaction = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed
  const found: Authorization[] = []
  for (const operation of transaction.operations) {
    if (operation.type !== 'invokeHostFunction') continue
    for (const entry of operation.auth ?? []) {
      const credentials = addressCredentials(entry.credentials)
      if (credentials === null || !isTransferBy(entry, credentials)) continue
      const payer = Address.fromScAddress(credentials.address).toString()
      const nonce = credentials.nonce.toString()
      found.push({ id: `${payer}:${nonce}`, payer, nonce, expirationLedger: credentials.signatureExpirationLedger })
    }
  }
  return found
}

/** The authorisation inside an x402 `exact` payment payload for Stellar. */
export function readPayment(payload: Readonly<Record<string, unknown>>, network: StellarNetwork): Authorization {
  const { transaction } = payload
  if (typeof transaction !== 'string') throw new Error('the payment payload has no transaction')
  const [authorization, ...others] = authorizationsIn(transaction, network)
  if (authorization === undefined) throw new Error('the payment has no signed token transfer')
  if (others.length > 0) throw new Error('the payment has more than one signed token transfer')
  return authorization
}

function addressCredentials(credentials: xdr.SorobanCredentials): xdr.SorobanAddressCredentials | null {
  switch (credentials.type) {
    case 'sorobanCredentialsAddress':
      return credentials.address
    case 'sorobanCredentialsAddressV2':
      return credentials.addressV2
    case 'sorobanCredentialsAddressWithDelegates':
      return credentials.addressWithDelegates.addressCredentials
    case 'sorobanCredentialsSourceAccount':
      return null // Authorised by the transaction's own signature; there is no nonce.
  }
}

/** True when the entry is `transfer(from, …)` and `from` is the address that signed. */
function isTransferBy(entry: xdr.SorobanAuthorizationEntry, credentials: xdr.SorobanAddressCredentials): boolean {
  const invoked = entry.rootInvocation.function
  if (invoked.type !== 'sorobanAuthorizedFunctionTypeContractFn') return false
  const { functionName, args } = invoked.contractFn
  const from = args[0]
  if (String(functionName) !== 'transfer' || from === undefined) return false
  return scValToNative(from) === Address.fromScAddress(credentials.address).toString()
}
