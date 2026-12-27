// ABOUTME: Public-facing routes for names.divine.video
// ABOUTME: Landing page with real-time username availability search (hostname-guarded)

import { Hono } from 'hono'
import { landingPage } from '../templates/landing'

const ALLOWED_HOSTNAMES = ['names.divine.video', 'localhost', '127.0.0.1']

const publicRoutes = new Hono()

// Landing page (hostname-guarded to names.divine.video and local dev)
publicRoutes.get('/', async (c, next) => {
  const url = new URL(c.req.url)
  if (!ALLOWED_HOSTNAMES.includes(url.hostname)) {
    return next() // Let other routes handle it
  }

  return c.html(landingPage())
})

export default publicRoutes
