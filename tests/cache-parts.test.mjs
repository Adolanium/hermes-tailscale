// A status larger than the desktop reader's 512 KB limit (issue #17).
//
// The reader reports such a file as truncated, so the plugin splits the cache
// into parts on line boundaries, reads each part and joins them. The POSIX
// tests run the production loadSnapshot with the plugin's own command text
// executed by a real sh against a fake `tailscale` CLI and real files; only
// the SDK and the desktop reader (with its real limit) are stand-ins.

import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadHelpers, source } from './helpers.mjs'

const h = loadHelpers()
const posixTest = process.platform !== 'win32' ? test : test.skip
const READ_LIMIT = 512 * 1024
const OUT = '/plugins/hermes-tailscale/status-cache.json'

// Pretty-printed like the real CLI, with the fields that make a Mullvad
// tailnet large and place names that are not ASCII.
function bigStatus(peers, { pretty = true } = {}) {
  const cities = ['São Paulo', 'Zürich', 'Malmö', '東京', 'Kraków']
  const Peer = {}
  for (let i = 0; i < peers; i += 1) {
    Peer[`nodekey:${String(i).padStart(64, '0')}`] = {
      ID: `n${i}`,
      HostName: `exit-${i}`,
      DNSName: `exit-${i}.mullvad.ts.net.`,
      OS: 'linux',
      UserID: 1,
      TailscaleIPs: [`100.64.${i >> 8}.${i & 255}`, `fd7a:115c:a1e0::${i.toString(16)}`],
      AllowedIPs: [`100.64.${i >> 8}.${i & 255}/32`, '0.0.0.0/0', '::/0'],
      Location: { Country: 'Somewhere', City: cities[i % cities.length], Priority: i },
      CapMap: { 'cap/one': null, 'cap/two': null, 'cap/three': null },
      Created: '2026-01-01T00:00:00Z',
      LastWrite: '0001-01-01T00:00:00Z',
      LastHandshake: '0001-01-01T00:00:00Z',
      Online: i % 2 === 0,
      ExitNodeOption: true
    }
  }
  const status = {
    Version: '1.106.4',
    BackendState: 'Running',
    MagicDNSSuffix: 'tail52478.ts.net',
    Self: { ID: 'nSELF', HostName: 'Overseer', DNSName: 'main.tail52478.ts.net.', OS: 'macOS', UserID: 1, Online: true },
    Peer,
    User: { 1: { LoginName: 'alice@example.com' } }
  }
  return pretty ? `${JSON.stringify(status, null, 2)}\n` : JSON.stringify(status)
}

function scratch(t) {
  const work = mkdtempSync(join(tmpdir(), 'hermes-tailscale-parts-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  return work
}

// `status --json` prints the fixture; `--peers=false` prints this device only.
function fakeCli(work, text) {
  const bin = join(work, 'tailscale')
  const src = join(work, 'status.json')
  const self = join(work, 'self.json')
  writeFileSync(src, text)
  writeFileSync(self, JSON.stringify({ BackendState: 'Running', Self: { ID: 'nSELF', HostName: 'Overseer' } }))
  writeFileSync(
    bin,
    `#!/bin/sh\ncase "$*" in\n  "status --json --peers=false") cat '${self}' ;;\n  "status --json") cat '${src}' ;;\n  "switch --list --json") printf '[]' ;;\n  *) printf '{}' ;;\nesac\n`
  )
  chmodSync(bin, 0o755)
  return bin
}

const sh = command =>
  new Promise(resolve => {
    execFile('sh', ['-c', command], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code || 1 : 0, stdout: String(stdout).slice(-4000), stderr: String(stderr) })
    })
  })

// The desktop reader: whole files up to the limit, `truncated` above it.
function limitedReader(reads, tamper) {
  return async path => {
    const size = statSync(path).size
    reads.push({ path, size })
    if (size > READ_LIMIT) return { text: readFileSync(path, 'utf8').slice(0, 1024), truncated: true, byteSize: size }
    const text = readFileSync(path, 'utf8')
    return { text: tamper ? tamper(path, text) : text }
  }
}

// The production cache orchestration with only the SDK and IPC replaced.
function runtime({ bin, outPath, request, read, navigator }) {
  const commands = []
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    navigator,
    host: {
      state: { gateway: { get: () => 'open' }, connectionId: { get: () => 'local' } },
      request: async (method, { command }) => {
        assert.equal(method, 'shell.exec')
        commands.push(command)
        return request(command)
      }
    },
    window: { hermesDesktop: { readFileText: read } }
  })
  const start = source.indexOf('const TAILDROP = {')
  const end = source.indexOf('async function refresh()')
  assert.ok(start >= 0 && end > start)
  vm.runInContext(`
    const TAILDROP_AVAILABLE = 1;
    let cachedBin = { path: ${JSON.stringify(bin)} };
    let cachedOutPath = ${JSON.stringify(outPath)};
    ${source.slice(start, end)}
    globalThis.runtime = { loadSnapshot };
  `, context)
  return { ...context.runtime, commands }
}

const cacheFiles = outPath => readdirSync(dirname(outPath)).sort()

test('part names, sizes and commands are what the shell expects', () => {
  assert.equal(h.cachePartPrefix(OUT, 'T1'), `${OUT}.part-T1-`)
  assert.equal(h.cachePartSuffix(0), 'aa')
  assert.equal(h.cachePartSuffix(25), 'az')
  assert.equal(h.cachePartSuffix(26), 'ba')
  assert.equal(h.cachePartSuffix(675), 'zz')
  assert.equal(h.cachePartSuffix(676), '')
  assert.equal(h.cachePartSuffix(-1), '')

  assert.equal(h.cacheMeasureCommand(OUT), `wc -l < '${OUT}' && wc -c < '${OUT}'`)
  // BSD wc pads its numbers.
  assert.deepEqual({ ...h.parseCacheMeasure('   30112\n  828514\n') }, { lines: 30112, bytes: 828514 })
  assert.equal(h.parseCacheMeasure('30112\n'), null)
  assert.equal(h.parseCacheMeasure('wc: no such file\n1\n'), null)

  assert.equal(
    h.cacheSplitCommand(OUT, `${OUT}.part-T1-`, 9000),
    `umask 077 && split -l 9000 '${OUT}' '${OUT}.part-T1-' && cat '${OUT}.part-T1-'* | wc -c`
  )
  assert.equal(h.cacheSplitCommand(OUT, `${OUT}.part-T1-`, 0), '')
  assert.equal(h.cacheSplitCommand(OUT, `${OUT}.part-T1-`, '9; rm -rf /'), '')
  assert.equal(h.parseCacheSplit('  828514\n'), 828514)
  assert.equal(h.parseCacheSplit(''), -1)
  assert.equal(h.parseCacheSplit('cat: nope'), -1)
  assert.equal(h.removeCachePartsCommand(`${OUT}.part-T1-`), `rm -f '${OUT}.part-T1-'*`)
})

test('lines per part aim at half the reader limit and refuse what cannot be split', () => {
  // 809 KB over 30,000 lines: about 256 KB a part.
  const per = h.cachePartLines(30000, 809 * 1024)
  assert.ok(per > 0)
  assert.ok((per * 809 * 1024) / 30000 <= 256 * 1024)
  // one long line, an empty file, more than the plugin joins, lines too long
  assert.equal(h.cachePartLines(1, 900 * 1024), 0)
  assert.equal(h.cachePartLines(0, 0), 0)
  assert.equal(h.cachePartLines(400000, 9 * 1024 * 1024), 0)
  assert.equal(h.cachePartLines(20, 900 * 1024), 0)
  assert.equal(h.cachePartLines(NaN, 100), 0)
})

test('a path with a quote stays one shell word in every part command', () => {
  const odd = "/home/o'brien/plugins/hermes-tailscale/status-cache.json"
  const quoted = "'/home/o'\\''brien/plugins/hermes-tailscale/status-cache.json"
  assert.ok(h.cacheMeasureCommand(odd).includes(`< ${quoted}'`))
  assert.ok(h.cacheSplitCommand(odd, `${odd}.part-T-`, 10).includes(`${quoted}.part-T-'*`))
  assert.ok(h.removeCachePartsCommand(`${odd}.part-T-`).endsWith(`${quoted}.part-T-'*`))
})

posixTest('a status over 512 KB loads every peer through parts and leaves none behind', async t => {
  const work = scratch(t)
  const text = bigStatus(900)
  assert.ok(Buffer.byteLength(text) > READ_LIMIT, `fixture is ${Buffer.byteLength(text)} bytes`)
  const bin = fakeCli(work, text)
  const outPath = join(work, 'desktop-plugins', 'hermes-tailscale', 'status-cache.json')
  const reads = []
  const r = runtime({ bin, outPath, request: sh, read: limitedReader(reads) })

  const snap = await r.loadSnapshot()

  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, undefined)
  assert.equal(snap.status.rows.filter(row => !row.isSelf).length, 900)
  const parts = reads.filter(read => read.path.includes('.part-'))
  assert.ok(parts.length >= 2, `${parts.length} parts`)
  assert.ok(parts.every(part => part.size <= READ_LIMIT), 'every part fits the reader')
  assert.equal(parts.reduce((sum, part) => sum + part.size, 0), Buffer.byteLength(text), 'parts add up to the file')
  assert.ok(!r.commands.some(c => c.includes('--peers=false')), 'no self-only fallback')
  assert.deepEqual(cacheFiles(outPath), ['status-cache.json'], 'parts are removed after the read')
  assert.equal(readFileSync(outPath, 'utf8'), text)
})

posixTest('parts are user-only while they exist', async t => {
  const work = scratch(t)
  const outPath = join(work, 'status-cache.json')
  writeFileSync(outPath, bigStatus(900))
  const prefix = h.cachePartPrefix(outPath, 'T1')
  const split = await sh(h.cacheSplitCommand(outPath, prefix, 9000))
  assert.equal(split.code, 0)
  assert.equal(h.parseCacheSplit(split.stdout), statSync(outPath).size)
  const parts = cacheFiles(outPath).filter(name => name.includes('.part-T1-'))
  assert.ok(parts.length >= 2)
  assert.equal(parts[0], `status-cache.json.part-T1-${h.cachePartSuffix(0)}`)
  for (const name of parts) assert.equal(statSync(join(work, name)).mode & 0o777, 0o600)
  // No part ends inside a multi-byte character.
  for (const name of parts) assert.ok(!readFileSync(join(work, name), 'utf8').includes('\uFFFD'))
  await sh(h.removeCacheArtifactsCommand(outPath, 'linux'))
  assert.deepEqual(readdirSync(work), [])
})

posixTest('a part from another write is rejected and the page falls back to this device', async t => {
  const work = scratch(t)
  const bin = fakeCli(work, bigStatus(900))
  const outPath = join(work, 'hermes-tailscale', 'status-cache.json')
  const reads = []
  // The second part comes back shorter than the shell wrote it.
  const tamper = (path, text) => (path.endsWith('-ab') ? text.slice(0, -40) : text)
  const r = runtime({ bin, outPath, request: sh, read: limitedReader(reads, tamper) })

  const snap = await r.loadSnapshot()

  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, 'cache')
  assert.equal(r.commands.filter(c => c.includes('--peers=false')).length, 1)
  assert.deepEqual(cacheFiles(outPath), ['status-cache.json'], 'parts are removed after a failed read too')
})

posixTest('a missing part is rejected', async t => {
  const work = scratch(t)
  const bin = fakeCli(work, bigStatus(900))
  const outPath = join(work, 'hermes-tailscale', 'status-cache.json')
  const reads = []
  const base = limitedReader(reads)
  const read = async path => {
    if (path.endsWith('-ab')) throw new Error('ENOENT: no such file')
    return base(path)
  }
  const snap = await runtime({ bin, outPath, request: sh, read }).loadSnapshot()
  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, 'cache')
})

posixTest('a status on one long line cannot be split and falls back without trying', async t => {
  const work = scratch(t)
  const text = bigStatus(1800, { pretty: false })
  assert.ok(Buffer.byteLength(text) > READ_LIMIT)
  const bin = fakeCli(work, text)
  const outPath = join(work, 'hermes-tailscale', 'status-cache.json')
  const r = runtime({ bin, outPath, request: sh, read: limitedReader([]) })

  const snap = await r.loadSnapshot()

  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, 'cache')
  assert.ok(!r.commands.some(c => c.includes('split ')))
  assert.deepEqual(cacheFiles(outPath), ['status-cache.json'])
})

test('a status that fits is read in one piece, with no measuring or splitting', async () => {
  const status = JSON.stringify({ BackendState: 'Running', Peer: {}, User: {} })
  const r = runtime({
    bin: 'tailscale',
    outPath: OUT,
    request: async () => ({ code: 0, stdout: '{}' }),
    read: async () => ({ text: status })
  })
  assert.equal((await r.loadSnapshot()).kind, 'ready')
  assert.ok(!r.commands.some(c => /\bwc\b|\bsplit\b|\.part-/.test(c)))
})

test('Windows keeps the self-only fallback for a status over the limit', async () => {
  const self = JSON.stringify({ BackendState: 'Running', Self: { ID: 'nSELF' } })
  const r = runtime({
    bin: 'tailscale',
    outPath: 'C:\\plugins\\hermes-tailscale\\status-cache.json',
    navigator: { platform: 'Win32' },
    request: async command => ({ code: 0, stdout: command.includes('--peers=false') ? self : '{}' }),
    read: async () => ({ text: '{', truncated: true })
  })
  const snap = await r.loadSnapshot()
  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, 'cache')
  assert.ok(!r.commands.some(c => /\bwc\b|\bsplit\b|\.part-/.test(c)))
})

test('a gateway that goes away while reading parts keeps the gateway card', async () => {
  const r = runtime({
    bin: 'tailscale',
    outPath: OUT,
    request: async command => {
      if (command.startsWith('wc ')) throw new Error('gateway unavailable')
      return { code: 0, stdout: '{}' }
    },
    read: async () => ({ text: '{', truncated: true })
  })
  assert.equal((await r.loadSnapshot()).kind, 'gateway')
})
