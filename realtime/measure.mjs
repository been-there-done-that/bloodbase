// Measures 2,000 subscribers on one topic receiving 100 broadcasts/s for 10 s.
//   node realtime/measure.mjs --server both --port 8149
import net from 'node:net'
import { execSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileP = promisify(execFile)
const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1] }
const OURS_PORT = +arg('port', 8149)
const N = +arg('connections', 2000)
const RATE = +arg('rate', 100)
const SECONDS = +arg('seconds', 10)
const WHICH = arg('server', 'both')
const CONN_RATE = +arg('connect-rate', 0)
const ANON = process.env.ANON_KEY || execSync('docker exec bloodbase-dev-storage printenv ANON_KEY', { encoding: 'utf8' }).trim()
const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)))
const STATUS_OK = Buffer.from('"status":"ok"')
const enc = new TextEncoder()
const SEQ = Buffer.from('"seq":')

function frameText(text) {
  const b = Buffer.from(text)
  let h
  if (b.length < 126) h = Buffer.from([0x81, 0x80 | b.length])
  else if (b.length <= 65535) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 0x80 | 126; h.writeUInt16BE(b.length, 2) }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(b.length), 2) }
  const out = Buffer.allocUnsafe(h.length + 4 + b.length)
  h.copy(out, 0)
  out[h.length] = 0; out[h.length + 1] = 0; out[h.length + 2] = 0; out[h.length + 3] = 0
  b.copy(out, h.length + 4)
  return out
}

class LoadClient {
  constructor(server, topic, bench, index) {
    this.server = server; this.topic = topic; this.bench = bench; this.index = index
    this.buf = Buffer.alloc(0); this.up = false; this.joined = false; this.closed = false; this.accepted = false; this.sender = false
    this.socket = null
  }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.server.port, '127.0.0.1', () => {
        s.write(`GET ${this.server.wsPath}?apikey=${ANON}&vsn=2.0.0 HTTP/1.1\r\nHost: realtime-dev.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
      })
      this.socket = s
      s.setNoDelay(true)
      s.on('error', e => { this.closed = true; reject(e) })
      s.on('close', () => { this.closed = true })
      s.on('data', d => {
        if (!this.up) {
          this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
          const end = this.buf.indexOf('\r\n\r\n')
          if (end < 0) return
          const rest = this.buf.subarray(end + 4)
          this.buf = Buffer.alloc(0)
          const line = this.buf.toString('latin1')
          this.up = true
          resolve()
          if (rest.length) this.onData(rest)
        } else this.onData(d)
      })
    })
  }
  sendJoin() {
    this.socket.write(frameText(JSON.stringify(['1', '1', `realtime:${this.topic}`, 'phx_join', { config: { broadcast: { ack: false, self: false } } }])))
  }
  sendBroadcast(seq) {
    const text = `[null,"b",\"realtime:${this.topic}\",\"broadcast\",{\"type\":\"broadcast\",\"event\":\"load\",\"payload\":{\"seq\":${seq}}}]`
    this.socket.write(frameText(text))
  }
  onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    let at = 0
    const b = this.buf
    while (b.length - at >= 2) {
      const b1 = b[at + 1]
      let len = b1 & 0x7f, h = 2
      if (len === 126) { if (b.length - at < 4) break; len = b.readUInt16BE(at + 2); h = 4 }
      else if (len === 127) { if (b.length - at < 10) break; len = Number(b.readBigUInt64BE(at + 2)); h = 10 }
      if (b.length - at < h + len) break
      const op = b[at] & 0x0f
      if (op === 1) {
        const end = at + h + len
        if (!this.joined) {
          this.joined = true; this.bench.joined++
          if (b.indexOf('phx_reply', at + h, end) >= 0 && b.indexOf(STATUS_OK, at + h, end) >= 0) { this.bench.joinedOk++; this.accepted = true }
          else { this.bench.rejected++; if (this.bench.samples.length < 8) this.bench.samples.push(b.toString('latin1', at + h, at + h + Math.min(len, 200))) }
        } else if (this.accepted) {
          const si = b.indexOf(SEQ, at + h)
          if (si >= 0 && si + 6 <= end) {
            let j = si + 6
            while (j < end && b[j] === 32) j++
            let seq = 0
            while (j < end && b[j] >= 48 && b[j] <= 57) { seq = seq * 10 + (b[j] - 48); j++ }
            const now = performance.now()
            const idx = this.bench.count
            if (idx < this.bench.latencies.length) this.bench.latencies[idx] = now - this.bench.sendTimes[seq]
            this.bench.count++
            this.bench.clientCounts[this.index]++
          }
        }
      } else if (op === 8) {
        this.socket.end()
      }
      at += h + len
    }
    this.buf = at === b.length ? Buffer.alloc(0) : b.subarray(at)
  }
  close() { this.socket.destroy() }
}

function percentile(arr, count, p) {
  if (count <= 0) return 0
  const copy = Array.from(arr.subarray(0, count)).sort((a, b) => a - b)
  return copy[Math.min(count - 1, Math.floor(p * count))]
}

async function serverMemory(server) {
  try {
    if (server.name === 'ours') {
      if (!server.pid) {
        const out = execSync('ps -eo pid=,args=', { encoding: 'utf8' })
        for (const line of out.split('\n')) {
          if (line.includes(`/tmp/bloodbase-${server.port}`) && !line.includes('ps -eo')) { server.pid = +line.trim().split(/\s+/)[0]; break }
        }
      }
      const text = execSync(`cat /proc/${server.pid}/status`, { encoding: 'utf8' })
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(text)
      return m ? +m[1] / 1024 : 0
    }
    const { stdout } = await execFileP('docker', ['exec', 'realtime-dev.bloodbase-dev-realtime', 'cat', '/sys/fs/cgroup/memory.current'])
    return +stdout.trim() / 1048576
  } catch { return 0 }
}

async function serverCpu(server) {
  try {
    if (server.name === 'ours') {
      if (!server.pid) await serverMemory(server)
      const text = execSync(`cat /proc/${server.pid}/stat`, { encoding: 'utf8' })
      const rest = text.slice(text.lastIndexOf(')') + 2).split(' ')
      return (+rest[11] + +rest[12]) / 100
    }
    const { stdout } = await execFileP('docker', ['exec', 'realtime-dev.bloodbase-dev-realtime', 'cat', '/sys/fs/cgroup/cpu.stat'])
    const m = /usage_usec\s+(\d+)/.exec(stdout)
    return m ? +m[1] / 1e6 : 0
  } catch { return 0 }
}

async function measure(server) {
  const topic = `load_${server.name}_${Date.now()}`
  const msgs = Math.round(RATE * SECONDS)
  let expected = (N - 1) * msgs
  const bench = { joined: 0, joinedOk: 0, rejected: 0, samples: [], count: 0, sendTimes: new Float64Array(msgs), latencies: new Float64Array(expected), closed: 0, clientCounts: new Uint32Array(N) }
  const baseMem = await serverMemory(server)
  const baseCpu = await serverCpu(server)
  const clients = []
  for (let i = 0; i < N; i++) clients.push(new LoadClient(server, topic, bench, i))
  const connects = []
  if (CONN_RATE > 0) {
    const t0 = performance.now()
    for (let i = 0; i < N; i++) {
      const target = t0 + (i * 1000) / CONN_RATE
      const wait = target - performance.now()
      if (wait > 0) await sleep(wait)
      connects.push(clients[i].connect().catch(() => ({ failed: true })))
    }
  } else {
    for (let i = 0; i < N; i++) connects.push(clients[i].connect().catch(() => ({ failed: true })))
  }
  await Promise.all(connects)
  for (const c of clients) if (!c.closed) c.sendJoin()
  const joinDeadline = Date.now() + 45000
  while (bench.joined < N && Date.now() < joinDeadline) await sleep(50)
  if (bench.samples.length && process.env.MEASURE_DEBUG) console.log('rejected sample:', bench.samples[0])
  const acceptedClients = clients.filter(c => c.accepted)
  for (const c of clients) if (!c.accepted) c.close()
  bench.closed = clients.filter(c => c.closed).length
  const joinedMem = await serverMemory(server)
  if (acceptedClients.length < 2) {
    for (const c of clients) c.close()
    return { server: server.label, connections: N, joined: bench.joined, accepted: acceptedClients.length, rejected: bench.rejected, error: 'fewer than two clients joined ok', baseMemMB: baseMem, joinedMemMB: joinedMem }
  }
  const accepted = acceptedClients.length
  expected = (accepted - 1) * msgs
  const sender = acceptedClients[0]
  const start = performance.now()
  let peakMem = joinedMem
  let midPromise = null
  const midTimer = setTimeout(() => { midPromise = serverMemory(server).then(m => { if (m > peakMem) peakMem = m }) }, (SECONDS / 2) * 1000)
  for (let i = 0; i < msgs; i++) {
    const target = start + (i * 1000) / RATE
    const wait = target - performance.now()
    if (wait > 0.2) await sleep(wait)
    bench.sendTimes[i] = performance.now()
    sender.sendBroadcast(i)
  }
  const endDeadline = start + SECONDS * 1000 + 15000
  while (bench.count < expected && performance.now() < endDeadline) await sleep(50)
  clearTimeout(midTimer)
  if (midPromise) await midPromise
  const endMem = await serverMemory(server)
  const endCpu = await serverCpu(server)
  if (endMem > peakMem) peakMem = endMem
  bench.closed = clients.filter(c => c.closed).length
  let minC = msgs, maxC = 0, zero = 0
  const senderIndex = acceptedClients[0].index
  for (const cl of acceptedClients) {
    const c = bench.clientCounts[cl.index]
    if (cl.index !== senderIndex) { if (c < minC) minC = c; if (c > maxC) maxC = c; if (c === 0) zero++ }
  }
  const result = {
    server: server.label,
    connections: N,
    joined: bench.joined,
    accepted,
    rejected: bench.rejected,
    sent: msgs,
    expected,
    delivered: bench.count,
    deliveryPct: +(100 * bench.count / expected).toFixed(2),
    p50ms: +percentile(bench.latencies, bench.count, 0.50).toFixed(3),
    p99ms: +percentile(bench.latencies, bench.count, 0.99).toFixed(3),
    memBeforeMB: +baseMem.toFixed(1),
    memJoinedMB: +joinedMem.toFixed(1),
    memPeakMB: +peakMem.toFixed(1),
    memEndMB: +endMem.toFixed(1),
    closedDuringTest: bench.closed,
    perClientMin: minC,
    perClientMax: maxC,
    zeroDeliveryClients: zero,
    serverCpuSec: +(endCpu - baseCpu).toFixed(2),
    ...(process.env.MEASURE_DEBUG ? { joinedOk: bench.joinedOk, samples: bench.samples } : {}),
  }
  for (const c of clients) c.close()
  await sleep(300)
  return result
}

const servers = [
  { name: 'official', label: 'official', port: 8135, wsPath: '/socket/websocket' },
  { name: 'ours', label: 'bloodbase', port: OURS_PORT, wsPath: '/realtime/v1/socket/websocket' },
].filter(s => WHICH === 'both' || WHICH === s.name)

const results = []
for (const s of servers) {
  console.log(`measuring ${s.label}: ${N} connections, ${RATE} broadcasts/s for ${SECONDS}s...`)
  results.push(await measure(s))
}
console.log(JSON.stringify(results, null, 2))
