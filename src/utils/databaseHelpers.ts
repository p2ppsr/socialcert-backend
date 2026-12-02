import { MongoClient, MongoServerError } from 'mongodb'
import type { WalletCertificate } from '@bsv/sdk'
import { validAttributes, VERIFICATION_MAX_AGE_MS } from '../certifier'

let mongoClient: MongoClient | null = null
let connecting: Promise<MongoClient> | undefined
export const socialDatabaseName = (): string => `${process.env.NODE_ENV || 'development'}_socialcert`

export async function getMongoClient(): Promise<MongoClient> {
  if (mongoClient) return mongoClient
  if (!connecting) {
    connecting = (async () => {
      if (!process.env.SIGNIA_DB_CONNECTION) throw new Error('Database not configured')
      const client = new MongoClient(process.env.SIGNIA_DB_CONNECTION, {
        serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000, socketTimeoutMS: 10000
      })
      try {
        await client.connect()
        mongoClient = client
        return client
      } catch (error) {
        await client.close().catch(() => undefined)
        throw error
      }
    })()
  }
  try { return await connecting } finally { connecting = undefined }
}

export async function connectToMongoDB(): Promise<void> { await getMongoClient() }

export async function writeVerifiedAttributes(identityKey: string, type: string, verifiedAttributes: Record<string, string>, attemptId?: string): Promise<void> {
  if (!identityKey || !validAttributes(type, verifiedAttributes)) throw new Error('Invalid verification decision')
  const client = await getMongoClient()
  await client.db(socialDatabaseName()).collection('verifications').updateOne(
    { identityKey, type },
    { $set: { identityKey, type, verifiedAttributes, createdAt: new Date(), ...(attemptId ? { attemptId } : {}) } },
    { upsert: true }
  )
}

export async function findVerifiedAttributes(identityKey: string, type: string): Promise<any> {
  const client = await getMongoClient()
  return await client.db(socialDatabaseName()).collection('verifications').findOne({
    identityKey, type, createdAt: { $gte: new Date(Date.now() - VERIFICATION_MAX_AGE_MS) }
  }, { sort: { createdAt: -1 } })
}

export async function writeSignedCertificate(identityKey: string, serialNumber: string, signedCertificate: any): Promise<void> {
  const client = await getMongoClient()
  await client.db(socialDatabaseName()).collection('certifications').updateOne(
    { identityKey, serialNumber },
    { $set: { identityKey, serialNumber, signedCertificate, createdAt: new Date() } },
    { upsert: true }
  )
}

interface TerraReceiptBinding {
  attemptId: string
  identityKey: string
  type: string
}

interface TerraReceipt {
  _id: string
  identityKey: string
  type: string
  requestId: string
  signedCertificate: WalletCertificate
  serverNonce: string
  encryptedKeyring: Record<string, string>
  createdAt: Date
}

async function terraReceipts() {
  const client = await getMongoClient()
  return client.db(socialDatabaseName()).collection<TerraReceipt>('certifications')
}

export async function getTerraReceipt(binding: TerraReceiptBinding): Promise<TerraReceipt | null> {
  return await (await terraReceipts()).findOne({ _id: binding.attemptId, identityKey: binding.identityKey, type: binding.type })
}

export async function getTerraReceiptByRequest(identityKey: string, type: string, requestId: string): Promise<TerraReceipt | null> {
  return await (await terraReceipts()).findOne({ identityKey, type, requestId })
}

export async function saveTerraReceipt(binding: TerraReceiptBinding, requestId: string,
  certificate: WalletCertificate, serverNonce: string, encryptedKeyring: Record<string, string>): Promise<TerraReceipt | null> {
  const receipts = await terraReceipts()
  const receipt: TerraReceipt = {
    _id: binding.attemptId, identityKey: binding.identityKey, type: binding.type, requestId,
    signedCertificate: certificate, serverNonce, encryptedKeyring, createdAt: new Date()
  }
  try {
    const existing = await receipts.findOneAndUpdate({ _id: receipt._id }, { $setOnInsert: receipt },
      { upsert: true, returnDocument: 'after' })
    return existing.value?.identityKey === binding.identityKey && existing.value.type === binding.type ? existing.value : null
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return await getTerraReceipt(binding)
    throw error
  }
}

// Existing request nonce/payload identifies a legacy attempt, with no new wire member.
export async function getIssuance(id: string): Promise<any> {
  const client = await getMongoClient()
  return await client.db(socialDatabaseName()).collection('issuanceOperations').findOne({ _id: id as any })
}

export async function beginIssuance(id: string): Promise<any> {
  const client = await getMongoClient()
  const operations = client.db(socialDatabaseName()).collection('issuanceOperations')
  const result = await operations.updateOne(
    { _id: id as any }, { $setOnInsert: { state: 'pending', createdAt: new Date() } }, { upsert: true }
  )
  if (result.upsertedCount === 1) return { state: 'new' }
  return await operations.findOne({ _id: id as any })
}

export async function completeIssuance(id: string, response: any): Promise<void> {
  const client = await getMongoClient()
  const result = await client.db(socialDatabaseName()).collection('issuanceOperations').updateOne(
    { _id: id as any, state: 'pending' },
    { $set: { state: 'completed', response, completedAt: new Date() } }
  )
  if (result.matchedCount !== 1) throw new Error('Issuance operation could not be completed')
}

export async function deleteUserData(identityKey: string): Promise<void> {
  const client = await getMongoClient()
  await client.db(socialDatabaseName()).collection('certifications').deleteMany({ identityKey })
}

export async function loadCertificate(identityKey: string): Promise<any[]> {
  const client = await getMongoClient()
  return await client.db(socialDatabaseName()).collection('certifications')
    .find({ identityKey }).project({ signedCertificate: 1 }).toArray()
}
