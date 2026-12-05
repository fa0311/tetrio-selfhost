import { createHash } from 'node:crypto'
import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import * as oidc from 'openid-client'
import type { MockUser } from './api'

type OidcAccount = Pick<MockUser, 'id' | 'username'>

export interface OidcStore {
  list(scope: string): OidcAccount[]
  saveSession(scope: string, account: OidcAccount, tokenHash: string): void
  findSession(scope: string, tokenHash: string): OidcAccount | undefined
}

export interface OidcOptions {
  store?: OidcStore
  issuer: string
  clientId: string
  clientSecret?: string
  tokenEndpointAuthMethod?: 'client_secret_basic' | 'client_secret_post'
  /** Public URL of the /api/oidc/callback route. */
  redirectUri: string
}

const lifetime = 300

/** Name and message only: provider errors can carry the request and its code. */
const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'

function profileUsername(profile: Record<string, unknown>) {
  for (const value of [
    profile.preferred_username,
    profile.nickname,
    profile.name,
    profile.given_name,
  ]) {
    if (typeof value !== 'string') continue
    const username = value
      .normalize('NFKD')
      .replace(/\p{Mark}/gu, '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^[_-]+|[_-]+$/g, '')
      .slice(0, 20)
    if (username) return username
  }
  return ''
}

export function registerOidcRoutes(
  app: Hono,
  options: OidcOptions,
  readBody: (request: Request, form: boolean) => Promise<unknown>,
  users: MockUser[],
) {
  const issuer = new URL(options.issuer)
  const redirect = new URL(options.redirectUri)
  const loopback =
    redirect.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)
  if (
    issuer.protocol !== 'https:' ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash ||
    (!loopback && redirect.protocol !== 'https:') ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash ||
    redirect.pathname !== '/api/oidc/callback' ||
    !options.clientId.trim()
  ) {
    throw new Error(
      'OIDC requires an HTTPS issuer, a client ID, and a public /api/oidc/callback URL',
    )
  }

  const cookieName = loopback ? 'tetrio_oidc' : '__Host-tetrio_oidc'
  const cookie = {
    path: loopback ? '/api/oidc' : '/',
    httpOnly: true,
    secure: !loopback,
    sameSite: 'Lax',
  } satisfies Parameters<typeof setCookie>[3]
  const transactions = new Map<
    string,
    {
      browser: string
      verifier: string
      nonce: string
      expires: number
    }
  >()
  const scope = JSON.stringify([issuer.href, options.clientId, redirect.origin])
  const accounts = new Map<string, MockUser>()
  for (const account of options.store?.list(scope) ?? []) {
    const user: MockUser = { ...account, role: 'user', token: '' }
    accounts.set(user.id, user)
    users.push(user)
  }
  const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
  let configuration: Promise<oidc.Configuration> | undefined

  function discover() {
    const authenticate = options.clientSecret
      ? options.tokenEndpointAuthMethod === 'client_secret_post'
        ? oidc.ClientSecretPost(options.clientSecret)
        : oidc.ClientSecretBasic(options.clientSecret)
      : oidc.None()
    configuration ??= oidc
      .discovery(issuer, options.clientId, undefined, authenticate, {
        execute: [oidc.enableNonRepudiationChecks],
      })
      .catch((error: unknown) => {
        configuration = undefined
        throw error
      })
    return configuration
  }

  app.post('/oidc/start', async (c) => {
    c.header('Cache-Control', 'no-store')
    const origin = c.req.header('Origin')
    if (origin && origin !== redirect.origin) return c.json({ error: 'Invalid origin' }, 403)

    const form =
      c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() ===
      'application/x-www-form-urlencoded'
    const failure = (error: string, status: 400 | 502 | 503) =>
      form ? c.text(error, status) : c.json({ error }, status)
    const body = await readBody(c.req.raw, form).catch(() => undefined)
    if (c.req.raw.body && body === undefined) return failure('Invalid request body', 400)
    const email = body && typeof body === 'object' && 'email' in body ? body.email : undefined
    if (
      email != null &&
      (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email))
    ) {
      return failure('Enter a valid email address', 400)
    }

    try {
      const config = await discover()
      const verifier = oidc.randomPKCECodeVerifier()
      const challenge = await oidc.calculatePKCECodeChallenge(verifier)
      const state = oidc.randomState()
      const nonce = oidc.randomNonce()
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirect.href,
        response_type: 'code',
        scope: 'openid profile email',
        ...(typeof email === 'string' ? { login_hint: email } : {}),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      })

      const now = Date.now()
      const previous = getCookie(c, cookieName)
      for (const [key, transaction] of transactions) {
        if (transaction.expires <= now || transaction.browser === previous) transactions.delete(key)
      }
      if (transactions.size >= 1024) return failure('Try again shortly', 503)
      const browser = oidc.randomState()
      transactions.set(state, { browser, verifier, nonce, expires: now + lifetime * 1000 })
      setCookie(c, cookieName, browser, { ...cookie, maxAge: lifetime })
      if (!form) return c.json({ authorizationUrl: url.href })
      const scriptNonce = oidc.randomNonce()
      const destination = JSON.stringify(url.href).replaceAll('<', '\\u003c')
      c.header('Referrer-Policy', 'no-referrer')
      c.header(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'nonce-${scriptNonce}'; frame-ancestors 'none'; base-uri 'none'`,
      )
      return c.html(`<!doctype html><meta charset="utf-8"><title>Connecting</title>
        <p>Connecting to the sign-in server…</p>
        <script nonce="${scriptNonce}">location.replace(${destination})</script>
        <noscript>Enable JavaScript to sign in.</noscript>`)
    } catch (error) {
      console.error('OIDC sign-in could not start:', describe(error))
      return failure('OIDC server unavailable', 502)
    }
  })

  app.get('/oidc/callback', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    const scriptNonce = oidc.randomNonce()
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${scriptNonce}'; frame-ancestors 'none'; base-uri 'none'`,
    )
    const failure = () => c.html('<p>Sign-in failed. <a href="/">Try again</a>.</p>', 400)
    const state = c.req.query('state')
    const transaction = state && transactions.get(state)
    if (!state || !transaction || transaction.browser !== getCookie(c, cookieName)) return failure()
    transactions.delete(state)
    deleteCookie(c, cookieName, cookie)
    if (transaction.expires <= Date.now()) return failure()

    try {
      const callback = new URL(redirect)
      callback.search = new URL(c.req.url).search
      const config = await discover()
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.verifier,
      })
      const claims = tokens.claims()
      if (!claims?.sub) return failure()
      const identity = JSON.stringify([claims.iss, claims.sub])
      let name = profileUsername(claims)
      if (!name && config.serverMetadata().userinfo_endpoint) {
        const profile = await oidc
          .fetchUserInfo(config, tokens.access_token, claims.sub)
          .catch(() => undefined)
        if (profile) name = profileUsername(profile)
      }

      const id = createHash('sha256').update(identity).digest('hex').slice(0, 24)
      const existing = accounts.get(id)
      let username = existing?.username ?? `oidc-${id.slice(0, 10)}`
      if (
        (!existing || username === `oidc-${id.slice(0, 10)}` || username === `oidc-${id}`) &&
        name &&
        !users.some((user) => user.id !== id && user.username.toLowerCase() === name)
      )
        username = name
      if (!existing && users.some((user) => user.username.toLowerCase() === username))
        username = `oidc-${id}`

      const token = existing?.token || crypto.randomUUID()
      options.store?.saveSession(scope, { id, username }, hashToken(token))
      if (existing) {
        existing.username = username
      } else {
        const user: MockUser = { id, username, role: 'user', token: options.store ? '' : token }
        accounts.set(id, user)
        users.push(user)
      }
      return c.html(`<!doctype html><meta charset="utf-8"><title>Signing in</title>
        <script nonce="${scriptNonce}">
          localStorage.setItem('tetrio_userToken', ${JSON.stringify(token)})
          localStorage.setItem('tetrio_userID', ${JSON.stringify(id)})
          localStorage.setItem('tetrio_username', ${JSON.stringify(username)})
          location.replace('/')
        </script>
        <noscript>Enable JavaScript to sign in.</noscript>`)
    } catch (error) {
      // The browser only sees a generic failure; the cause belongs in the log.
      console.error('OIDC callback failed:', describe(error))
      return failure()
    }
  })
  return (token: string): MockUser | undefined => {
    if (options.store) {
      const account = options.store.findSession(scope, hashToken(token))
      return account && { ...account, role: 'user', token: '' }
    }
    return users.find((user) => user.token === token)
  }
}
