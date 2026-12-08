import * as dotenv from 'dotenv'
import { CertifierServer, CertifierServerOptions } from './CertifierServer'
import { Setup } from '@bsv/wallet-toolbox'
import { getMongoClient, socialDatabaseName } from './utils/databaseHelpers'
import { MongoSessionManager } from './auth/MongoSessionManager'
import { issuerNetwork, requireTerraWallet, terraEmailRecipients } from './issuerNetwork'
import { initializeTestEmail } from './auth/terraEmail'

dotenv.config()

// Load environment variables
const {
  BSV_NETWORK = 'main',
  HTTP_PORT = 8080,
  SERVER_PRIVATE_KEY,
  WALLET_STORAGE_URL
} = process.env

async function setupCertifierServer(): Promise<{
  server: CertifierServer
}> {
  try {
    if (SERVER_PRIVATE_KEY === undefined) {
      throw new Error('SERVER_PRIVATE_KEY must be set')
    }

    const network = issuerNetwork(BSV_NETWORK)
    const testEmailRecipients = network === 'ttn' ? terraEmailRecipients(process.env) : undefined
    const wallet = await Setup.createWalletClientNoEnv({
      chain: network,
      rootKeyHex: SERVER_PRIVATE_KEY,
      storageUrl: WALLET_STORAGE_URL
    })
    if (network === 'ttn') await requireTerraWallet(wallet)

    const mongo = await getMongoClient()
    const sessionManager = new MongoSessionManager(mongo.db(socialDatabaseName()))
    await sessionManager.initialize()
    if (network === 'ttn' && process.env.SOCIALCERT_TEST_MAILBOX_URL) await initializeTestEmail()
    // Set up server options only after shared state is available.
    const serverOptions: CertifierServerOptions = {
      port: Number(HTTP_PORT),
      wallet,
      network,
      testEmailRecipients,
      sessionManager,
      checkAuthStore: () => sessionManager.ready(),
      monetize: false,
      calculateRequestPrice: async () => {
        return 0 // Monetize your server here! Price is in satoshis.
      }
    }
    const server = new CertifierServer({}, serverOptions)

    return {
      server
    }
  } catch (error) {
    console.error('Issuer wallet setup failed')
    throw error
  }
}

// Main function to start the server
(async () => {
  try {
    const context = await setupCertifierServer()
    context.server.start()
  } catch (error) {
    console.error('Certifier server startup failed')
    process.exitCode = 1
    process.exit(1)
  }
})().catch(() => console.error('Certifier server startup failed'))
