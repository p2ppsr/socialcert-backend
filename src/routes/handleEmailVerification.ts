import { randomUUID } from 'node:crypto'
import twilio from 'twilio'
import RequestClient from 'twilio/lib/base/RequestClient'
import type { CertifierRoute } from '../CertifierServer'
import { certificateType } from '../certificates/emailcert'
import { PROVIDER_TIMEOUT_MS, validAttributes } from '../certifier'
import { writeVerifiedAttributes } from '../utils/databaseHelpers'
import { requireSubject, requireString, respondError, RouteError } from '../utils/routeErrors'
import { sendTestEmail, verifyTestEmail } from '../auth/terraEmail'
import { terraAttemptId } from './terraCertificateReceipt'

const defaultProvider = () => twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN, { httpClient: new RequestClient({ timeout: PROVIDER_TIMEOUT_MS }) })

export function createEmailVerification(dependencies = { provider: defaultProvider, writeVerifiedAttributes, verifyTestEmail }): CertifierRoute {
  return {
    type: 'post', path: '/handleEmailVerification', summary: 'Verify access to a mailbox.',
    exampleResponse: { verificationStatus: true, certType: certificateType },
    func: async (req, res, server) => {
      try {
        const subject = requireSubject(req)
        const action = req.body?.funcAction
        if (action !== 'sendEmail' && action !== 'verifyCode') throw new RouteError(400, 'ERR_ACTION', 'Choose a supported Email action.')
        const email = requireString(action === 'sendEmail' ? req.body.email : req.body.verifyEmail, 'email address', 254)
        if (!validAttributes(certificateType, { email })) throw new RouteError(400, 'ERR_INPUT', 'A valid email address is required.')
        if (server?.network === 'ttn' && !server.testEmailRecipients?.has(email.toLowerCase())) {
          throw new RouteError(403, 'ERR_TEST_RECIPIENT', 'This test service can verify only configured QA inboxes.')
        }
        const privateMailbox = server?.network === 'ttn' && process.env.SOCIALCERT_TEST_MAILBOX_URL
        if (action === 'sendEmail') {
          if (privateMailbox) await sendTestEmail(subject, email)
          else {
            const result = await dependencies.provider().verify.v2.services(process.env.TWILIO_SERVICE_SID).verifications.create({ to: email, channel: 'email' })
            if (result.status !== 'pending' || result.to !== email) throw new RouteError(502, 'ERR_DELIVERY', 'The provider did not accept email delivery. Try again.')
          }
          return res.status(200).json({ emailSentStatus: true, sentEmail: email })
        }
        const code = requireString(req.body.verificationCode, 'verification code', 16)
        const attemptId = server?.network === 'ttn' ? terraAttemptId(req.body.attemptId ?? randomUUID()) : undefined
        if (privateMailbox) {
          if (!await dependencies.verifyTestEmail(subject, email, code)) return res.status(200).json({ verificationStatus: false })
        } else {
          const result = await dependencies.provider().verify.v2.services(process.env.TWILIO_SERVICE_SID).verificationChecks.create({ to: email, code })
          if (result.status !== 'approved' || result.to !== email) return res.status(200).json({ verificationStatus: false })
        }
        if (attemptId) await dependencies.writeVerifiedAttributes(subject, certificateType, { email }, attemptId)
        else await dependencies.writeVerifiedAttributes(subject, certificateType, { email })
        return res.status(200).json({ verificationStatus: true, certType: certificateType, ...(attemptId ? { attemptId } : {}) })
      } catch (error) { return respondError(res, error) }
    }
  }
}

export const checkEmailVerification = createEmailVerification()
