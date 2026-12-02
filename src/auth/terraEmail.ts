import { createHmac, randomInt } from 'node:crypto'
import { MongoServerError } from 'mongodb'
import { privateMailboxUrl } from '../issuerNetwork'
import { getMongoClient, socialDatabaseName } from '../utils/databaseHelpers'
import { RouteError } from '../utils/routeErrors'

const CODE_LIFETIME_MS = 5 * 60 * 1000
const RESEND_DELAY_MS = 60 * 1000
const MAX_ATTEMPTS = 5

interface Challenge {
  _id: string
  subject: string
  digest: string
  expiresAt: Date
  resendAfter: Date
  attempts: number
}

async function challenges() {
  return (await getMongoClient()).db(socialDatabaseName()).collection<Challenge>('testEmailChallenges')
}

export async function initializeTestEmail(): Promise<void> {
  await (await challenges()).createIndex({expiresAt: 1}, {expireAfterSeconds: 0})
}

function codeDigest(subject: string, email: string, code: string): string {
  return createHmac('sha256', process.env.SOCIALCERT_TEST_CODE_KEY as string)
    .update(JSON.stringify([subject, email, code])).digest('hex')
}

export async function sendTestEmail(subject: string, email: string): Promise<void> {
  const code = String(randomInt(100000, 1000000))
  const digest = codeDigest(subject, email, code)
  const now = Date.now()
  const inbox = await challenges()
  try {
    await inbox.updateOne({
      _id: email,
      $or: [{subject, resendAfter: {$lte: new Date(now)}}, {expiresAt: {$lte: new Date(now)}}]
    }, {$set: {
      subject, digest, expiresAt: new Date(now + CODE_LIFETIME_MS), resendAfter: new Date(now + RESEND_DELAY_MS), attempts: 0
    }}, {upsert: true})
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) throw new RouteError(429, 'ERR_RATE_LIMIT', 'Wait before requesting another code.')
    throw error
  }

  try {
    const response = await fetch(`${privateMailboxUrl}/api/v1/send`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${Buffer.from(`socialcert:${process.env.SOCIALCERT_TEST_MAILBOX_PASSWORD}`).toString('base64')}`
      },
      body: JSON.stringify({From: {Email: 'socialcert@terra.invalid'}, To: [{Email: email}], Subject: 'Your SocialCert test code', Text: `Your code is ${code}. It expires in five minutes.`})
    })
    if (!response.ok) throw new Error('QA mailbox rejected delivery')
  } catch (error) {
    await inbox.deleteOne({_id: email, digest})
    throw error
  }
}

export async function verifyTestEmail(subject: string, email: string, code: string): Promise<boolean> {
  if (!/^\d{6}$/.test(code)) return false
  const inbox = await challenges()
  const active = { _id: email, subject, expiresAt: {$gt: new Date()}, attempts: {$lt: MAX_ATTEMPTS} }
  const match = await inbox.updateOne({...active, digest: codeDigest(subject, email, code)}, {
    $set: {attempts: MAX_ATTEMPTS}
  })
  if (match.matchedCount === 1) return true
  await inbox.updateOne(active, {$inc: {attempts: 1}})
  return false
}
