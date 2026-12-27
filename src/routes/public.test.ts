// ABOUTME: Regression tests for the public names.divine.video landing page and retired /confirm route
// ABOUTME: Confirms no invite-code or public reservation form remains on names.divine.video

import { describe, expect, it } from 'vitest'
import publicRoutes from './public'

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
