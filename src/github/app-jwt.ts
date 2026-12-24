import { createSign } from 'node:crypto'

/** Backdated `iat` tolerates small clock drift between this host and GitHub. */
export const APP_JWT_BACKDATE_SECONDS = 60
/** GitHub rejects App JWTs valid for more than 10 minutes; stay well below. */
export const APP_JWT_LIFETIME_SECONDS = 540

const base64UrlJson = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/** Signs an RS256 GitHub App JWT (`iat = now - 60s`, `exp = now + 9m`, `iss = appId`). */
export function createAppJwt(appId: number, privateKeyPem: string, nowMs: number): string {
  const nowSeconds = Math.floor(nowMs / 1000)
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' })
  const payload = base64UrlJson({
    iat: nowSeconds - APP_JWT_BACKDATE_SECONDS,
    exp: nowSeconds + APP_JWT_LIFETIME_SECONDS,
    iss: appId
  })
  const signingInput = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  return `${signingInput}.${signer.sign(privateKeyPem).toString('base64url')}`
}
