// ABOUTME: Regression tests for the public names.divine.video landing page and retired reservation routes
// ABOUTME: Confirms no invite-code or public reservation endpoints/UI remain on names.divine.video

import { describe, expect, it } from 'vitest'
import worker from '../index'
import publicRoutes from './public'
import { createExecutionContext } from '../db/test-helpers'

const emptyEnv = {
  DB: {} as D1Database,
  ASSETS: {} as Fetcher,
}

describe('public routes on names.divine.video', () => {
  it('renders username search without invite-code or public reservation inputs', async () => {
    const res = await publicRoutes.fetch(new Request('https://names.divine.video/'))
    expect(res.status).toBe(200)

    const html = await res.text()
    expect(html).toContain('id="name-input"')
    expect(html).toContain('/api/username/check/')
    expect(html).not.toMatch(/invite[-_ ]?code/i)
    expect(html).not.toContain('id="invite-input"')
    expect(html).not.toContain('id="reserve-form"')
    expect(html).not.toContain('/api/username/reserve')
    expect(html).not.toContain('Reserve Name')
  })

  it('returns 404 for the retired HTML /confirm route', async () => {
    const res = await publicRoutes.fetch(new Request('https://names.divine.video/confirm?token=test-token'))
    expect(res.status).toBe(404)
  })
})

describe('full worker routing after reservation retirement', () => {
  it('serves the public landing page on names.divine.video and service info JSON on non-public hostnames', async () => {
    const publicRes = await worker.fetch(new Request('https://names.divine.video/'), emptyEnv, createExecutionContext())
    expect(publicRes.status).toBe(200)
    expect(publicRes.headers.get('content-type')).toContain('text/html')

    const serviceRes = await worker.fetch(new Request('https://divine.video/'), emptyEnv, createExecutionContext())
    expect(serviceRes.status).toBe(200)
    const json = await serviceRes.json() as { service: string; version: string }
    expect(json.service).toBe('divine-name-server')
  })

  it('returns 404 for retired /confirm, /api/username/reserve, and /api/username/confirm routes', async () => {
    const confirmHtmlRes = await worker.fetch(
      new Request('https://names.divine.video/confirm?token=test-token'),
      emptyEnv,
      createExecutionContext(),
    )
    expect(confirmHtmlRes.status).toBe(404)

    const reserveRes = await worker.fetch(
      new Request('https://names.divine.video/api/username/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'alice', email: 'alice@example.com' }),
      }),
      emptyEnv,
      createExecutionContext(),
    )
    expect(reserveRes.status).toBe(404)

    const confirmApiRes = await worker.fetch(
      new Request('https://names.divine.video/api/username/confirm?token=test-token'),
      emptyEnv,
      createExecutionContext(),
    )
    expect(confirmApiRes.status).toBe(404)
  })
})
