// The browser webapp on a local gateway (issue #20).
//
// There is no window.hermesDesktop outside the Electron shell, so there is no
// plugins folder to write the status cache to and no reader for it. shell.exec
// still works, so the full status is read in chunks the way a remote POSIX
// gateway does. These tests run the production loadSnapshot with the plugin's
// own command text executed by a real sh against a fake `tailscale` CLI; only
// the SDK is a stand-in and there is no desktop bridge at all.

import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { source } from './helpers.mjs'

const posixTest = process.platform !== 'win32' ? test : test.skip

function status(peers) {
  const Peer = {}
  for (let i = 0; i < peers; i += 1) {
    Peer[`nodekey:${String(i).padStart(64, '0')}`] = {
      ID: `n${i}`,
      HostName: `peer-${i}`,
      DNSName: `peer-${i}.tail52478.ts.net.`,
      OS: 'linux',
      UserID: 1,
      TailscaleIPs: [`100.64.0.${i + 2}`],
      Online: true
    }
  }
  return `${JSON.stringify(
    {
      Version: '1.106.4',
      BackendState: 'Running',
      MagicDNSSuffix: 'tail52478.ts.net',
      Self: { ID: 'nSELF', HostName: 'v2linux', DNSName: 'v2linux.tail52478.ts.net.', OS: 'linux', UserID: 1, Online: true },
      Peer,
      User: { 1: { LoginName: 'alice@example.com' } }
    },
    null,
    2
  )}\n`
}

function scratch(t) {
  const work = mkdtempSync(join(tmpdir(), 'hermes-tailscale-webapp-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  return work
}

// `status --json` prints the fixture (or fails); `--peers=false` prints this
// device only.
function fakeCli(work, text, { fullFails = false } = {}) {
  const bin = join(work, 'tailscale')
  const src = join(work, 'status.json')
  const self = join(work, 'self.json')
  writeFileSync(src, text)
  writeFileSync(self, JSON.stringify({ BackendState: 'Running', Self: { ID: 'nSELF', HostName: 'v2linux' } }))
  const full = fullFails ? `echo 'boom' >&2; exit 1` : `cat '${src}'`
  writeFileSync(
    bin,
    `#!/bin/sh\ncase "$*" in\n  "status --json --peers=false") cat '${self}' ;;\n  "status --json") ${full} ;;\n  "switch --list --json") printf '[]' ;;\n  *) printf '{}' ;;\nesac\n`
  )
  chmodSync(bin, 0o755)
  return bin
}

// shell.exec keeps only the last 4,000 characters of stdout. Temp files go to
// the test's own folder.
function shIn(tmp) {
  return command =>
    new Promise(resolve => {
      execFile('sh', ['-c', command], { env: { ...process.env, TMPDIR: tmp }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({ code: error ? error.code || 1 : 0, stdout: String(stdout).slice(-4000), stderr: String(stderr) })
      })
    })
}

// The production loadSnapshot with only the SDK replaced and no desktop bridge.
function runtime({ bin, request }) {
  const commands = []
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    host: {
      state: { gateway: { get: () => 'open' }, connectionId: { get: () => 'local' } },
      request: async (method, { command }) => {
        assert.equal(method, 'shell.exec')
        commands.push(command)
        return request(command)
      }
    },
    window: {}
  })
  const start = source.indexOf('const TAILDROP = {')
  const end = source.indexOf('async function refresh()')
  assert.ok(start >= 0 && end > start)
  vm.runInContext(`
    const TAILDROP_AVAILABLE = 1;
    let cachedBin = { path: ${JSON.stringify(bin)} };
    let cachedOutPath = null;
    let cachedRoot = '';
    ${source.slice(start, end)}
    globalThis.runtime = { loadSnapshot };
  `, context)
  return { ...context.runtime, commands }
}

posixTest('webapp on a local gateway lists every peer without the desktop bridge', async t => {
  const work = scratch(t)
  const tmp = join(work, 'tmp')
  await shIn(work)(`mkdir -p '${tmp}'`)
  // Bigger than one 4 KB shell response, so only the chunked read gets it whole.
  const text = status(40)
  assert.ok(Buffer.byteLength(text) > 8000, `fixture is ${Buffer.byteLength(text)} bytes`)
  const r = runtime({ bin: fakeCli(work, text), request: shIn(tmp) })

  const snap = await r.loadSnapshot()

  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, undefined)
  assert.equal(snap.status.rows.filter(row => !row.isSelf).length, 40)
  assert.ok(r.commands.some(c => c.includes('hermes-tailscale-status.XXXXXX')), 'chunked read was used')
  assert.ok(!r.commands.some(c => c.includes('--peers=false')), 'no self-only fallback')
  assert.ok(!r.commands.some(c => c.includes('status-cache.json')), 'no desktop cache path')
  assert.deepEqual(readdirSync(tmp), [], 'temp file is removed after the read')
})

posixTest('webapp falls back to this device when the full status cannot be read', async t => {
  const work = scratch(t)
  const tmp = join(work, 'tmp')
  await shIn(work)(`mkdir -p '${tmp}'`)
  const r = runtime({ bin: fakeCli(work, status(3), { fullFails: true }), request: shIn(tmp) })

  const snap = await r.loadSnapshot()

  assert.equal(snap.kind, 'ready')
  assert.equal(snap.status.peersUnavailable, 'cache')
  assert.equal(r.commands.filter(c => c.includes('--peers=false')).length, 1)
  assert.deepEqual(readdirSync(tmp), [], 'temp file is removed after the failed read')
})

test('a local gateway with no bridge only tries the chunked read on a POSIX shell host', () => {
  const branch = source.slice(source.indexOf('async function loadSnapshot()'), source.indexOf('async function refresh()'))
  assert.match(branch, /\} else if \(kind !== 'windows'\) \{[\s\S]*?readChunkedPosixStatus\(probed\.bin, kind\)/)
})
