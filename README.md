# SocialCert Backend

SocialCert Key Registry Certificate Issuance Server

The Terra Testnet QA frontend and backend use `staging.socialcert.net` and `staging-backend.socialcert.net`.

Having a SocialCert certificate allows you to register your MetaNet Identity with the key registry.

[UI for interacting with SocialCert](https://github.com/p2ppsr/socialcert-ui) as well.

## The SocialCert Certificate

## License

The license for the code in this repository is the Open BSV License.
# Shared authentication sessions

Production authentication uses `authSessions` and `authInitialNonces` in the
existing `${NODE_ENV}_socialcert` Mongo database via `SIGNIA_DB_CONNECTION`.
Startup creates additive indexes before accepting requests; `/readyz` checks
the store while `/healthz` remains process liveness. Database failures do not
fall back to local sessions. Session and claim writes require journaled majority
acknowledgment; no wallet key is stored in these collections.

Sessions expire after 30 minutes idle or 24 hours absolute lifetime. Signed
nonce claims are atomic and retained inside their session for its whole lifetime,
with 4,096 claims per session. Initial nonce claims are bounded to 256 per
identity in a sliding 30-minute window. Clients must establish a new session
after expiry/capacity. Mongo TTL cleanup is eventual; reads and updates enforce
expiry themselves. Concurrent updates cannot weaken authentication flags, change
established identities, or erase newer policy state.

Run the real Mongo integration suite with
`SOCIALCERT_TEST_MONGO_URL=mongodb://127.0.0.1:27017 npm test`. It uses disposable
test databases, synthetic wallets and unsupported provider actions, and performs
no email delivery, wallet transactions or real certificate issuance. CI supplies
an isolated Mongo service; offline image-build tests skip this integration suite.
The deployment workflow supports `candidate_only=true` for amd64 build and push
before operator canary qualification. Ordinary master pushes deploy production.

## Terra Testnet QA

Use `BSV_NETWORK=ttn`, `NODE_ENV=staging`, the Terra Wallet Storage endpoint, and a dedicated server identity and `staging_socialcert` database principal. Startup checks the issuer against a Terra block. The metadata tells the frontend how to distinguish Terra from another wallet that also reports `testnet` under BRC-100.

Terra supports private Email certificates for configured QA inboxes. X, Discord and public attribute sharing are unavailable in this environment. QA may use a dedicated Twilio Verify service or the cluster-private QA mailbox. The latter accepts only configured `.invalid` addresses and supports short-lived, single-use codes bound to the authenticated wallet. Keep all mailbox, issuer and Mongo credentials in Network Ops custody.

The native macOS wallet origin `tauri://localhost` can call the BRC-103 handshake and the UUID-scoped signing route. These requests use BRC-103 authentication and the original one-use verification evidence. Email-code and receipt requests use the Terra frontend origin. CORS does not carry or authorize cookies.

### Recover a Terra email certificate

Terra email verification accepts an opaque attempt ID. The authenticated wallet uses that ID in the signing path. The issuer stores one complete certificate receipt and returns the same response to a repeat of the identical signing request. A different signing request for that attempt can read the original receipt through the authenticated recovery endpoint.

Only the original wallet can read the recovery record. The response carries the signed certificate and its encrypted field keyring so the wallet can check its storage or explicitly save the original certificate. Verification codes and plaintext email addresses are absent from the recovery record.
