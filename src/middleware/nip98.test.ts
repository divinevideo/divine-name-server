// ABOUTME: Tests for NIP-98 HTTP authentication verification
// ABOUTME: Validates Nostr event signatures on HTTP requests

import { describe, it, expect } from 'vitest'
import { verifyNip98Event } from './nip98'
import { createTestSigner, nip98Header } from './nip98-test-helpers'

describe('verifyNip98Event', () => {
  it('should reject if Authorization header missing', async () => {
    const headers = new Headers()
    await expect(verifyNip98Event(headers, 'GET', 'https://example.com/api'))
      .rejects.toThrow('Missing Authorization header')
  })

  it('should reject if not Nostr auth scheme', async () => {
    const headers = new Headers()
    headers.set('Authorization', 'Bearer token123')
    await expect(verifyNip98Event(headers, 'GET', 'https://example.com/api'))
      .rejects.toThrow('Invalid Authorization scheme')
  })

  it('should accept optional body parameter for POST requests', async () => {
    const headers = new Headers()
    headers.set('Authorization', 'Nostr invalidbase64')
    // This will fail on JSON parsing, but it shows the signature accepts body parameter
    await expect(verifyNip98Event(headers, 'POST', 'https://example.com/api', '{"test":"data"}'))
      .rejects.toThrow('Invalid base64 or JSON')
  })

  // More comprehensive tests would require generating valid Nostr events
  // For now, we verify the basic structure works
})

describe('verifyNip98Event with a signed event', () => {
  const url = 'https://example.com/api/thing'
  const body = '{"value":1}'

  it('returns the signer pubkey for a valid request', async () => {
    const signer = createTestSigner()
    const headers = new Headers({ Authorization: await nip98Header(signer, 'PUT', url, { body }) })
    expect(await verifyNip98Event(headers, 'PUT', url, body)).toBe(signer.pubkey)
  })

  it('rejects a body that differs from the signed payload hash', async () => {
    const signer = createTestSigner()
    const headers = new Headers({ Authorization: await nip98Header(signer, 'PUT', url, { body }) })
    await expect(verifyNip98Event(headers, 'PUT', url, '{"value":2}')).rejects.toThrow('Payload hash mismatch')
  })

  it('accepts a body with no payload tag by default', async () => {
    const signer = createTestSigner()
    const headers = new Headers({
      Authorization: await nip98Header(signer, 'PUT', url, { body, omitPayloadTag: true }),
    })
    expect(await verifyNip98Event(headers, 'PUT', url, body)).toBe(signer.pubkey)
  })

  it('rejects a missing payload tag when the caller requires one', async () => {
    const signer = createTestSigner()
    const headers = new Headers({
      Authorization: await nip98Header(signer, 'PUT', url, { body, omitPayloadTag: true }),
    })
    await expect(verifyNip98Event(headers, 'PUT', url, body, 60, { requirePayload: true }))
      .rejects.toThrow('Payload tag is required')
  })

  it('accepts a matching payload tag when the caller requires one', async () => {
    const signer = createTestSigner()
    const headers = new Headers({ Authorization: await nip98Header(signer, 'PUT', url, { body }) })
    expect(await verifyNip98Event(headers, 'PUT', url, body, 60, { requirePayload: true })).toBe(signer.pubkey)
  })

  it('rejects a request signed for a different URL', async () => {
    const signer = createTestSigner()
    const headers = new Headers({ Authorization: await nip98Header(signer, 'PUT', url + '/other', { body }) })
    await expect(verifyNip98Event(headers, 'PUT', url, body)).rejects.toThrow('URL tag mismatch')
  })
})
