/**
 * @vitest-environment node
 *
 * fork: staging the files an import brings over (M3): only https links that pass the webhook address
 * checks, redirects checked again, the upload route's content types and size cap, written inside the
 * connection's staging folder whatever the id says.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFileStager,
  MAX_STAGED_FILE_BYTES,
  uploadedFileUrl,
} from '@/integrations/shopmonkey/extract/files'

function answer(
  status: number,
  body: string,
  headers: Record<string, string> = {}
): IncomingMessage {
  const stream = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
  stream.statusCode = status
  stream.headers = headers
  return stream
}

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sm-files-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function stager(responses: IncomingMessage[], allowed = true) {
  const open = vi.fn(async (_url: URL, _signal: AbortSignal) => {
    const next = responses.shift()
    if (!next) throw new Error('no more answers')
    return next
  })
  const check = vi.fn(async (url: string) => ({ ok: allowed && !url.includes('internal') }))
  return { files: createFileStager({ connectionId: 'conn-1', root, open, check }), open, check }
}

describe('a file that came without a link', () => {
  const owner = { companyId: 'syn_com_1', locationId: 'syn_loc_1' }
  const base = 'https://sm-production-static-cdn.shopmonkey.cloud/syn_com_1/syn_loc_1'

  it('is where the shop’s uploads are, under its id and its name’s own extension', () => {
    expect(uploadedFileUrl({ id: '17-AB', fileName: 'IMG 1.JPEG' }, owner)).toBe(
      `${base}/17-AB.JPEG`
    )
    expect(uploadedFileUrl({ id: '17-AB', fileName: 'scan' }, owner)).toBe(`${base}/17-AB`)
  })

  it('has no link when the record doesn’t say whose it is, or an id isn’t one', () => {
    expect(uploadedFileUrl({ id: '17-AB', fileName: 'a.jpg' }, { companyId: 'c' })).toBeNull()
    expect(uploadedFileUrl({ id: '../x', fileName: 'a.jpg' }, owner)).toBeNull()
  })
})

describe('a linked file', () => {
  it('is downloaded into the connection’s staging folder, with its size and hash', async () => {
    const { files } = stager([answer(200, 'JPEGDATA', { 'content-type': 'image/jpeg' })])
    const staged = await files.fetchUrl(
      'order_file',
      'syn_ofl_1',
      'https://files.example.test/a.jpg'
    )
    expect(staged).toEqual({
      path: 'shopmonkey-staging/conn-1/order_file/syn_ofl_1.jpg',
      bytes: 8,
      sha256: createHash('sha256').update('JPEGDATA').digest('hex'),
      contentType: 'image/jpeg',
    })
    expect(await readFile(path.join(root, (staged as { path: string }).path), 'utf-8')).toBe(
      'JPEGDATA'
    )
  })

  it('is refused unless it is https and passes the address checks, before any request', async () => {
    const plain = stager([])
    expect(
      await plain.files.fetchUrl('order_file', 'f', 'http://files.example.test/a.jpg')
    ).toEqual({
      skipped: 'refused_url',
    })
    const blocked = stager([])
    expect(await blocked.files.fetchUrl('order_file', 'f', 'https://internal.test/a.jpg')).toEqual({
      skipped: 'refused_url',
    })
    expect(plain.open).not.toHaveBeenCalled()
    expect(blocked.open).not.toHaveBeenCalled()
  })

  it('follows a redirect only where the checks allow', async () => {
    const { files, check } = stager([answer(302, '', { location: 'https://internal.test/a.jpg' })])
    expect(await files.fetchUrl('order_file', 'f', 'https://files.example.test/a.jpg')).toEqual({
      skipped: 'refused_url',
    })
    expect(check).toHaveBeenLastCalledWith('https://internal.test/a.jpg')
  })

  it('is left out when its type isn’t one the app takes, or it is too large', async () => {
    const { files } = stager([
      answer(200, '<html>', { 'content-type': 'text/html' }),
      answer(200, 'x', {
        'content-type': 'video/mp4',
        'content-length': String(MAX_STAGED_FILE_BYTES + 1),
      }),
    ])
    expect(await files.fetchUrl('order_file', 'a', 'https://files.example.test/a')).toEqual({
      skipped: 'content_type',
    })
    expect(await files.fetchUrl('order_file', 'b', 'https://files.example.test/b')).toEqual({
      skipped: 'too_large',
    })
  })

  it('is noted as gone on a 404, and retried later on a 5xx', async () => {
    const { files } = stager([answer(404, ''), answer(503, '')])
    expect(await files.fetchUrl('order_file', 'a', 'https://files.example.test/a')).toEqual({
      skipped: 'not_found',
    })
    await expect(files.fetchUrl('order_file', 'b', 'https://files.example.test/b')).rejects.toThrow(
      '503'
    )
  })
})

describe('bytes in hand', () => {
  it('are written under a name made from the id alone', async () => {
    const { files } = stager([])
    const staged = await files.write(
      'invoice_pdf',
      '../../etc/passwd',
      Buffer.from('%PDF'),
      'application/pdf'
    )
    expect(staged).toMatchObject({
      path: 'shopmonkey-staging/conn-1/invoice_pdf/______etc_passwd.pdf',
    })
    expect(await readFile(path.join(root, (staged as { path: string }).path), 'utf-8')).toBe('%PDF')
  })

  it('are left out when over the cap or of a type the app doesn’t take', async () => {
    const { files } = stager([])
    expect(await files.write('invoice_pdf', 'a', null, 'application/pdf')).toEqual({
      skipped: 'too_large',
    })
    expect(await files.write('invoice_pdf', 'b', Buffer.from('x'), 'text/html')).toEqual({
      skipped: 'content_type',
    })
  })
})

describe('a link that fails for now', () => {
  it('is tried again later: a 401 or 403 (an expired signed link), a 5xx, a name that did not resolve, a dropped connection', async () => {
    const { TransientDownloadError } = await import('@/integrations/shopmonkey/extract/files')
    const signed = stager([answer(403, ''), answer(401, ''), answer(502, '')])
    for (let i = 0; i < 3; i++) {
      await expect(
        signed.files.fetchUrl('order_file', `f${i}`, 'https://files.example.test/a')
      ).rejects.toBeInstanceOf(TransientDownloadError)
    }
    const dns = createFileStager({
      connectionId: 'conn-1',
      root,
      open: vi.fn(),
      check: async () => ({ ok: false, reason: 'dns_resolution_failed' }),
    })
    await expect(
      dns.fetchUrl('order_file', 'f', 'https://nowhere.example.test/a')
    ).rejects.toBeInstanceOf(TransientDownloadError)
    const dropped = createFileStager({
      connectionId: 'conn-1',
      root,
      open: async () => {
        throw Object.assign(new Error('socket hang up near files.example.test'), { name: 'Error' })
      },
      check: async () => ({ ok: true }),
    })
    const error = await dropped
      .fetchUrl('order_file', 'f', 'https://files.example.test/a')
      .catch((e) => e)
    expect(error).toBeInstanceOf(TransientDownloadError)
    expect(error.message).not.toContain('files.example.test')
  })

  it('is refused for good when it is not a link at all, or Shopmonkey says no for another reason', async () => {
    const { files } = stager([answer(400, '')])
    expect(await files.fetchUrl('order_file', 'a', 'not a link')).toEqual({
      skipped: 'refused_url',
    })
    expect(await files.fetchUrl('order_file', 'b', 'https://files.example.test/b')).toEqual({
      skipped: 'refused_url',
    })
  })
})
