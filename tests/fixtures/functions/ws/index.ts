// WebSocket function fixture for the live edge-runtime check.
export default {
  fetch(req: Request): Response | Promise<Response> {
    const upgrade = req.headers.get('upgrade') || ''
    if (upgrade.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'not a websocket' }, { status: 400 })
    }
    const url = new URL(req.url)
    const { socket, response } = Deno.upgradeWebSocket(req)
    socket.onopen = () => {
      socket.send(JSON.stringify({
        kind: 'meta',
        path: url.pathname,
        query: url.search,
        cookie: req.headers.get('cookie') || '',
        xff: req.headers.get('x-forwarded-for') || '',
        realIp: req.headers.get('x-real-ip') || '',
        proto: req.headers.get('sec-websocket-protocol') || '',
      }))
    }
    socket.onmessage = (e) => {
      if (typeof e.data === 'string') socket.send('echo:' + e.data)
      else socket.send(e.data)
    }
    return response
  },
}
