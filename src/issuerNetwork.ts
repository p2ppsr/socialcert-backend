import { Hash, Utils, WalletInterface } from '@bsv/sdk'

export type IssuerNetwork = 'main' | 'test' | 'ttn'
export const privateMailboxUrl = 'http://socialcert-qa-mailbox:8025'

// Terra block 35,000 as served by the staging ChainTracks service.
export const terraCheckpoint = {
  height: 35000,
  hash: '000000003aa3d93df736467e9db7386d56d0fd85fbe8f54fe087198c3de588d2'
} as const

export function issuerNetwork(value: string = 'main'): IssuerNetwork {
  if (value === 'main' || value === 'test' || value === 'ttn') return value
  throw new Error('Unsupported issuer network')
}

export function terraEmailRecipients(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  if (env.NODE_ENV !== 'staging' || env.WALLET_STORAGE_URL !== 'https://staging-storage.babbage.systems') {
    throw new Error('Terra issuance requires its isolated staging environment and wallet storage')
  }
  if (env.SOCIALCERT_TEST_MAILBOX_URL !== undefined) {
    if (env.SOCIALCERT_TEST_MAILBOX_URL !== privateMailboxUrl || !env.SOCIALCERT_TEST_MAILBOX_PASSWORD || !env.SOCIALCERT_TEST_CODE_KEY) {
      throw new Error('Terra verification requires the isolated QA mailbox and its credentials')
    }
  } else if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_SERVICE_SID) {
    throw new Error('Terra issuance requires staging email verification configuration')
  }
  const recipients = new Set(env.SOCIALCERT_TEST_EMAILS?.split(',').map(value => value.trim().toLowerCase()).filter(Boolean))
  if (recipients.size === 0 || [...recipients].some(value => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) {
    throw new Error('Terra issuance requires an explicit list of test recipients')
  }
  if (env.SOCIALCERT_TEST_MAILBOX_URL && [...recipients].some(value => !value.endsWith('.invalid'))) {
    throw new Error('Use non-routable test addresses with the isolated QA mailbox')
  }
  return recipients
}

export async function requireTerraWallet(wallet: WalletInterface): Promise<void> {
  const { network } = await wallet.getNetwork({})
  if (network !== 'testnet') throw new Error('Issuer wallet is not on Terra')
  const { header } = await wallet.getHeaderForHeight({ height: terraCheckpoint.height })
  if (!/^[a-f0-9]{160}$/i.test(header) || Utils.toHex(Hash.hash256(Utils.toArray(header, 'hex')).reverse()) !== terraCheckpoint.hash) {
    throw new Error('Issuer wallet does not match the Terra checkpoint')
  }
}
