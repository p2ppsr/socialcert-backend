import type { WalletInterface } from '@bsv/sdk'
import type { AsyncSessionManager } from '@bsv/sdk/auth'
import express, { Request, Response } from 'express'
import { AuthMiddlewareOptions, createAuthMiddleware } from '@bsv/auth-express-middleware'
import { createPaymentMiddleware } from '@bsv/payment-express-middleware'
import * as routes from './routes'
import { issuerMetadata } from './routes/metadata'
import { isTerraAttemptId, terraCertificateReceipt } from './routes/terraCertificateReceipt'
import { AuthRequest } from '@bsv/auth-express-middleware'
import { issuerNetwork, IssuerNetwork } from './issuerNetwork'

export interface CertifierServerOptions {
  port: number
  wallet: WalletInterface
  network?: IssuerNetwork
  testEmailRecipients?: ReadonlySet<string>
  sessionManager: AsyncSessionManager
  checkAuthStore?: () => Promise<void>
  monetize: boolean
  calculateRequestPrice?: (req: Request) => number | Promise<number>
}

export interface CertifierRoute {
  type: 'post' | 'get'
  path: string
  summary: string
  parameters?: object
  exampleBody?: object
  exampleResponse: object
  func: (req: AuthRequest, res: Response, server: CertifierServer) => Promise<any>
}

const terraFrontendOrigin = 'https://staging.socialcert.net'
const terraDesktopOrigin = 'tauri://localhost'

function isTerraIssuanceRequest(req: Request): boolean {
  const method = req.method === 'OPTIONS' ? req.get('Access-Control-Request-Method') : req.method
  if (method !== 'POST') return false
  if (req.path === '/.well-known/auth') return true
  const [, route, attemptId, action, ...extra] = req.path.split('/')
  return route === 'terraAttempts' && isTerraAttemptId(attemptId) && action === 'signCertificate' && extra.length === 0
}

export class CertifierServer {
  private readonly app = express()
  private readonly port: number
  wallet: WalletInterface
  readonly network: IssuerNetwork
  readonly testEmailRecipients?: ReadonlySet<string>
  private readonly monetize: boolean
  private readonly calculateRequestPrice?: (req: Request) => number | Promise<number>
  private readonly sessionManager: AsyncSessionManager
  private readonly checkAuthStore?: () => Promise<void>

  constructor(storage: any, options: CertifierServerOptions) {
    this.port = options.port
    this.wallet = options.wallet
    this.network = options.network ?? issuerNetwork(process.env.BSV_NETWORK || 'main')
    this.testEmailRecipients = options.testEmailRecipients
    if (this.network === 'ttn' && !this.testEmailRecipients?.size) throw new Error('Missing test recipient policy')
    this.monetize = options.monetize
    this.calculateRequestPrice = options.calculateRequestPrice
    if (!options.sessionManager) throw new Error('Shared authentication sessions are required')
    this.sessionManager = options.sessionManager
    this.checkAuthStore = options.checkAuthStore

    this.setupRoutes()
  }

  private setupRoutes(): void {
    this.app.use(express.json({ limit: '30mb' }))

    this.app.use((req, res, next) => {
      const terra = this.network === 'ttn'
      // Native wallets acquire certificates from their own origins. The
      // handshake and sign request use BRC-103 with no credentialed CORS.
      const nativeIssuance = terra && isTerraIssuanceRequest(req)
      const desktop = nativeIssuance && req.get('Origin') === terraDesktopOrigin
      res.header('Access-Control-Allow-Origin', terra ? (desktop ? terraDesktopOrigin : terraFrontendOrigin) : '*')
      res.header('Access-Control-Allow-Headers', '*')
      res.header('Access-Control-Allow-Methods', desktop ? 'POST' : '*')
      if (nativeIssuance) res.vary('Origin')
      if (terra && req.method === 'OPTIONS') res.vary('Access-Control-Request-Method')
      res.header('Access-Control-Expose-Headers', '*')
      res.header('Access-Control-Allow-Private-Network', 'true')
      if (req.method === 'OPTIONS') {
        // Handle CORS preflight requests to allow cross-origin POST/PUT requests
        res.sendStatus(200)
      } else {
        next()
      }
    })

    this.app.use(express.static('public'));

    this.app.get('/healthz', (req: Request, res: Response) => {
      res.status(200).json({ status: 'ok' })
    })
    this.app.get('/readyz', async (_req: Request, res: Response) => {
      try { await this.checkAuthStore?.(); res.status(200).json({ status: 'ok' }) }
      catch { res.status(503).json({ status: 'error', code: 'ERR_AUTH_STORE_UNAVAILABLE' }) }
    })

    this.app.get('/metadata', async (_req: Request, res: Response) => {
      try {
        res.setHeader('Cache-Control', 'no-store')
        res.status(200).json(await issuerMetadata(this.wallet, this.network))
      } catch {
        res.status(503).json({ status: 'error', code: 'ERR_ISSUER_UNAVAILABLE', description: 'Issuer information is unavailable. Try again later.' })
      }
    })

    // Configure the auth and payment middleware
    this.app.use(createAuthMiddleware({
      wallet: this.wallet,
      sessionManager: this.sessionManager,
      logger: Object.assign(Object.create(console), { error: () => console.error('Authentication request failed'), warn: () => {}, info: () => {}, debug: () => {}, log: () => {} }),
      logLevel: 'error'
    }))
    if (this.monetize) {
      this.app.use(
        createPaymentMiddleware({
          wallet: this.wallet,
          calculateRequestPrice: async (req) => {
            return 0 //temp
          }
        })
      )
    }

    // Setup the express routes for this server
    const theRoutes: CertifierRoute[] = [
      // routes.verifyAttributes,
      routes.signCertificate,
      routes.checkVerification,
      routes.checkEmailVerification,
      ...(this.network === 'ttn' ? [terraCertificateReceipt] : [routes.checkXVerification, routes.checkDiscordVerification])
      // routes.revokeCertificate
    ]

    if (this.network === 'ttn') {
      theRoutes.push({ ...routes.signCertificate, path: '/terraAttempts/:attemptId/signCertificate' })
    }

    for (const route of theRoutes) {
      this.app[route.type](`${route.path}`, async (req: Request, res: Response) => {
        try { return await route.func(req, res, this) }
        catch {
          if (!res.headersSent) return res.status(503).json({ status: 'error', code: 'ERR_DEPENDENCY', description: 'The service is temporarily unavailable.' })
        }
      })
    }
  }

  public start(): void {
    this.app.listen(this.port, () => {
      console.log(`CertifierServer listening at http://localhost:${this.port}`)
    })
  }

  /**
   * Helper function which checks the arguments for the certificate signing request
   * @param {object} args
   * @throws {Error} if any of the required arguments are missing
   */
  certifierSignCheckArgs(args: { clientNonce: string, type: string, fields: Record<string, string>, masterKeyring: Record<string, string> }): void {
    if (!args.clientNonce) {
      throw new Error('Missing client nonce!')
    }
    if (!args.type) {
      throw new Error('Missing certificate type!')
    }
    if (!args.fields) {
      throw new Error('Missing certificate fields to sign!')
    }
    if (!args.masterKeyring) {
      throw new Error('Missing masterKeyring to decrypt fields!')
    }
  }
}
