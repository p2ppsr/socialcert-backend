import type { CertifierRoute } from '../CertifierServer'
import { certificateType } from '../certificates/emailcert'
import { findVerifiedAttributes, getTerraReceipt } from '../utils/databaseHelpers'
import { requireSubject, respondError, RouteError } from '../utils/routeErrors'

export function isTerraAttemptId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export function terraAttemptId(value: unknown): string {
  if (!isTerraAttemptId(value)) {
    throw new RouteError(400, 'ERR_INPUT', 'A valid certificate attempt is required.')
  }
  return value
}

export function createTerraCertificateReceipt(dependencies = { getTerraReceipt, findVerifiedAttributes }): CertifierRoute {
  return {
    type: 'post', path: '/terraCertificateReceipt', summary: 'Check a Terra certificate attempt for the authenticated wallet.',
    exampleResponse: { state: 'verified' },
    func: async (req, res, server) => {
      try {
        const identityKey = requireSubject(req)
        const attemptId = terraAttemptId(req.body?.attemptId)
        if (server.network !== 'ttn') throw new RouteError(404, 'ERR_NOT_FOUND', 'This receipt is unavailable.')
        res.setHeader('Cache-Control', 'no-store')
        const receipt = await dependencies.getTerraReceipt({ attemptId, identityKey, type: certificateType })
        if (receipt) {
          return res.status(200).json({
            state: 'issued', certificate: receipt.signedCertificate, encryptedKeyring: receipt.encryptedKeyring
          })
        }
        const verification = await dependencies.findVerifiedAttributes(identityKey, certificateType)
        const verified = verification?.identityKey === identityKey && verification.type === certificateType &&
          verification.attemptId === attemptId
        return res.status(200).json({ state: verified ? 'verified' : 'unavailable' })
      } catch (error) { return respondError(res, error) }
    }
  }
}

export const terraCertificateReceipt = createTerraCertificateReceipt()
