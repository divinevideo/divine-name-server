// ABOUTME: Public-facing routes for names.divine.video
// ABOUTME: Landing page with real-time username availability search (hostname-guarded)

import { Hono } from 'hono'
import { landingPage } from '../templates/landing'

const ALLOWED_HOSTNAMES = ['names.divine.video', 'localhost', '127.0.0.1']

const publicRoutes = new Hono()

// Hostname guard: only activate on names.divine.video (and localhost for dev)
publicRoutes.use('*', async (c, next) => {
  const url = new URL(c.req.url)
  const hostname = url.hostname

  // Allow names.divine.video and local dev
  if (!ALLOWED_HOSTNAMES.includes(hostname)) {
    return next()
  }

  // Don't intercept API routes or admin routes
  if (url.pathname.startsWith('/api/')) {
    return next()
  }

  // Don't intercept .well-known
  if (url.pathname.startsWith('/.well-known/')) {
    return next()
  }

  await next()
})

// Landing page
publicRoutes.get('/', async (c, next) => {
  const url = new URL(c.req.url)
  if (!ALLOWED_HOSTNAMES.includes(url.hostname)) {
    return next() // Let other routes handle it
  }

  return c.html(landingPage())
})

export default publicRoutes
