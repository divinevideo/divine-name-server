// ABOUTME: Builds real, signed NIP-98 Authorization headers for tests.
// ABOUTME: Lets route tests exercise signature, URL, method and payload checks instead of mocking them.

import { getPublicKey, schnorr, utils } from '@noble/secp256k1'

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
}

export interface TestSigner {
  secretKey: Uint8Array
  /** x-only public key, lowercase hex. */
  pubkey: string
}

export function createTestSigner(): TestSigner {
  const secretKey = utils.randomSecretKey()
  return { secretKey, pubkey: toHex(getPublicKey(secretKey, true)).slice(2) }
}

/**
 * `Authorization` header value for one request. `body` adds the payload tag;
 * pass `omitPayloadTag` to sign a request with a body but without committing to it.
 */
export async function nip98Header(
  signer: TestSigner,
  method: string,
  url: string,
  options: { body?: string; omitPayloadTag?: boolean; createdAt?: number } = {}
): Promise<string> {
  const tags: string[][] = [['u', url], ['method', method]]
  if (options.body !== undefined && !options.omitPayloadTag) {
    tags.push(['payload', await sha256Hex(options.body)])
  }
  const createdAt = options.createdAt ?? Math.floor(Date.now() / 1000)
  const id = await sha256Hex(JSON.stringify([0, signer.pubkey, createdAt, 27235, tags, '']))
  const bytes = new Uint8Array(id.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16)
  const sig = toHex(await schnorr.signAsync(bytes, signer.secretKey))
  const event = { id, pubkey: signer.pubkey, created_at: createdAt, kind: 27235, tags, content: '', sig }
  return `Nostr ${btoa(JSON.stringify(event))}`
}
