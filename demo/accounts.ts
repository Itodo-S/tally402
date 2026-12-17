import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { HorizonError, type HorizonClient } from '@nostro-labs/nostro'
import { Asset, BASE_FEE, Horizon, Keypair, Operation, TransactionBuilder } from '@stellar/stellar-sdk'
import type { StellarNetwork } from '../src/networks.ts'

interface Balance {
  readonly asset_code?: string
  readonly asset_issuer?: string
  readonly balance: string
}

/** Make and prepare the testnet accounts the demo trades with. `asset` is `native` or `CODE:ISSUER`. */
export class Accounts {
  private readonly network: StellarNetwork
  private readonly horizon: HorizonClient
  private readonly asset: string

  constructor(network: StellarNetwork, horizon: HorizonClient, asset: string) {
    this.network = network
    this.horizon = horizon
    this.asset = asset
  }

  /** A new account with testnet XLM, able to hold the asset. */
  async open(account = Keypair.random()): Promise<Keypair> {
    await fundWithXlm(account.publicKey())
    if (this.asset !== 'native') await this.trust(account)
    return account
  }

  /** The account saved in `file`, or a new one saved there, so that faucet money is not lost between runs. */
  async openSaved(file: string): Promise<Keypair> {
    const secret = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    const account = secret === null ? Keypair.random() : Keypair.fromSecret(secret.trim())
    if (secret === null) await writeFile(file, `${account.secret()}\n`, { mode: 0o600, flag: 'wx' })
    return (await this.balance(account.publicKey())) === null ? this.open(account) : account
  }

  /** What the account holds of the asset, or `null` when it cannot hold any. */
  async balance(account: string): Promise<number | null> {
    const found = await this.horizon.get<{ balances: Balance[] }>(`/accounts/${account}`).catch((error: unknown) => {
      if (error instanceof HorizonError && error.status === 404) return null
      throw error
    })
    const held = found?.balances.find((line) => `${line.asset_code}:${line.asset_issuer}` === this.asset)
    return held === undefined ? null : Number(held.balance)
  }

  /** Stellar accounts must opt in to an asset before anyone can send it to them. */
  private async trust(account: Keypair): Promise<void> {
    const [code = '', issuer] = this.asset.split(':')
    const server = new Horizon.Server(this.network.horizonUrl)
    for (let attempt = 1; ; attempt++) {
      try {
        const transaction = new TransactionBuilder(await server.loadAccount(account.publicKey()), {
          fee: String(Number(BASE_FEE) * 100),
          networkPassphrase: this.network.passphrase,
        })
          .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
          .setTimeout(60)
          .build()
        transaction.sign(account)
        await server.submitTransaction(transaction)
        return
      } catch (error) {
        // Trusting the same asset twice changes nothing, so it is safe to try again.
        if (attempt === 5) throw new Error(`could not prepare a testnet account to hold ${code}`, { cause: error })
        await sleep(2_000 * attempt)
      }
    }
  }
}

async function fundWithXlm(account: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://friendbot.stellar.org?addr=${account}`).catch(() => null)
    if (response?.ok) return
    if (attempt === 5) throw new Error('Friendbot would not fund a testnet account; try again in a minute')
    await sleep(2_000 * attempt)
  }
}
