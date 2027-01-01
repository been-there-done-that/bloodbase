// Loads supabase-js and ws from /tmp/bb-jsref without putting node_modules in the repo.
import { createRequire } from 'node:module'
const req = createRequire('/tmp/bb-jsref/package.json')
const supa = req('@supabase/supabase-js')
export const { createClient, WebSocketFactory } = supa
export const { corsHeaders } = req('@supabase/supabase-js/cors')
export const WebSocket = req('ws')
export const pkgVersion = req('@supabase/supabase-js/package.json').version
