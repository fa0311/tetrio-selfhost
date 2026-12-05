import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { createApi, type ApiOptions } from './api'

export type { OidcOptions } from './oidc'
export { createApi, type ApiOptions } from './api'
export { createRibbonServer, type RibbonSocketData } from './ribbon'

/** Mount middleware at /api/* and share its user store with Ribbon. */
export function createCompatibleApi(options: ApiOptions) {
  const api = createApi(options)
  const router = new Hono().route('/api', api)
  const middleware: MiddlewareHandler = async (context) =>
    router.fetch(context.req.raw, context.env)
  return { middleware, findUserByToken: api.findUserByToken }
}
