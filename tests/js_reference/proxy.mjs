// One address in front of the local official stack: /rest/v1, /auth/v1, /storage/v1, /realtime/v1.
import http from 'node:http'
import net from 'node:net'

const TARGETS = {
  rest: { port: 8121, strip: '/rest/v1' },
  auth: { port: 8131, strip: '/auth/v1' },
  storage: { port: 8133, strip: '/storage/v1' },
  realtime: { port: 8135, strip: '/realtime/v1', host: 'realtime-dev.localhost' },
}

function route(url) {
  for (const [name, t] of Object.entries(TARGETS)) {
    if (url === t.strip || url.startsWith(t.strip + '/') || url.startsWith(t.strip + '?')) {
      let rest = url.slice(t.strip.length)
      if (name === 'realtime' && (rest === '/websocket' || rest.startsWith('/websocket?') || rest === '/socket/websocket' || rest.startsWith('/socket/websocket?'))) {
        rest = '/socket/websocket' + rest.slice(rest.indexOf('?') >= 0 ? rest.indexOf('?') : rest.length)
      }
      if (!rest.startsWith('/')) rest = '/' + rest
      return { port: t.port, path: rest, host: t.host || `127.0.0.1:${t.port}` }
    }
  }
  return null
}

function rewrite(path) {
  const i = path.indexOf('?')
  const pathname = i < 0 ? path : path.slice(0, i)
  for (const [name, t] of Object.entries(TARGETS)) {
    if (pathname === t.strip || pathname.startsWith(t.strip + '/')) {
      let rest = pathname.slice(t.strip.length) + (i < 0 ? '' : path.slice(i))
      if (name === 'realtime') {
        const q = rest.indexOf('?')
        const p = q < 0 ? rest : rest.slice(0, q)
        if (p === '/websocket' || p === '/socket/websocket') rest = '/socket/websocket' + (q < 0 ? '' : rest.slice(q))
      }
      return { port: t.port, path: rest.startsWith('/') ? rest : '/' + rest, host: t.host || `127.0.0.1:${t.port}` }
    }
  }
  return null
}

export async function startOfficialProxy() {
  const server = http.createServer((req, res) => {
    const r = rewrite(req.url)
    if (!r) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no route'); return }
    const headers = { ...req.headers, host: r.host }
    delete headers.connection
    const up = http.request({ host: '127.0.0.1', port: r.port, method: req.method, path: r.path, headers }, ur => {
      res.writeHead(ur.statusCode, ur.headers)
      ur.pipe(res)
    })
    up.on('error', e => { if (!res.headersSent) res.writeHead(502); res.end(String(e.message)) })
    req.pipe(up)
  })
  server.on('upgrade', (req, sock, head) => {
    const r = rewrite(req.url)
    if (!r) { sock.destroy(); return }
    const target = net.connect(r.port, '127.0.0.1', () => {
      const lines = [`${req.method} ${r.path} HTTP/1.1`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i], v = req.rawHeaders[i + 1]
        if (k.toLowerCase() === 'host') lines.push(`Host: ${r.host}`)
        else lines.push(`${k}: ${v}`)
      }
      target.write(lines.join('\r\n') + '\r\n\r\n')
      if (head && head.length) target.write(head)
      target.pipe(sock)
      sock.pipe(target)
    })
    target.on('error', () => sock.destroy())
    sock.on('error', () => target.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { url: `http://127.0.0.1:${port}`, port, close: () => new Promise(r => server.close(r)) }
}

// One address in front of our two servers: REST on spec_b, auth/storage/realtime on realtime_b.
export async function startOursProxy(restPort = 8191, servicesPort = 8192) {
  const pick = (url) => (url.startsWith('/rest/v1') ? { port: restPort, path: url, host: `127.0.0.1:${restPort}` } : { port: servicesPort, path: url, host: `127.0.0.1:${servicesPort}` })
  const server = http.createServer((req, res) => {
    const r = pick(req.url)
    const headers = { ...req.headers, host: r.host }
    const up = http.request({ host: '127.0.0.1', port: r.port, method: req.method, path: r.path, headers }, ur => {
      res.writeHead(ur.statusCode, ur.headers)
      ur.pipe(res)
    })
    up.on('error', e => { if (!res.headersSent) res.writeHead(502); res.end(String(e.message)) })
    req.pipe(up)
  })
  server.on('upgrade', (req, sock, head) => {
    const r = pick(req.url)
    const target = net.connect(r.port, '127.0.0.1', () => {
      const lines = [`${req.method} ${r.path} HTTP/1.1`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i], v = req.rawHeaders[i + 1]
        if (k.toLowerCase() === 'host') lines.push(`Host: ${r.host}`)
        else lines.push(`${k}: ${v}`)
      }
      target.write(lines.join('\r\n') + '\r\n\r\n')
      if (head && head.length) target.write(head)
      target.pipe(sock)
      sock.pipe(target)
    })
    target.on('error', () => sock.destroy())
    sock.on('error', () => target.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) }
}
