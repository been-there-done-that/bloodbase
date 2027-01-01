// Edge Functions reference checks. The local official stack has no functions runtime, so
// invocations are not comparable; the client-only helpers are compared directly.
import { corsHeaders } from './deps.mjs'

function method(m, fn, extra = {}) { return { method: m, kind: 'method', name: `${m} method`, ...extra, run: fn } }
function ex(m, name, fn, extra = {}) { return { method: m, kind: 'example', name, ...extra, run: fn } }
const NC = { nc: 'no functions runtime in the local official stack' }

export const checks = [
  method('corsHeaders', async () => corsHeaders),
  method('invoke', async ({ mk }) => mk().functions.invoke('zz-jsref-missing', { body: { ping: 1 } }), NC),
  method('setAuth', async ({ mk }) => { const c = mk(); c.functions.setAuth('zz-jsref-token'); return 'set' }),

  ex('corsHeaders', 'Basic usage', async () => ({
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    preflight: { ...corsHeaders },
  })),
  ex('invoke', 'Example 1', async ({ mk }) => mk().functions.invoke('hello-world', { body: { name: 'Ada' } }), NC),
  ex('invoke', 'Basic invocation', async ({ mk }) => mk().functions.invoke('hello', { body: { foo: 'bar' } }), NC),
  ex('invoke', 'Error handling', async ({ mk }) => {
    const r = await mk().functions.invoke('hello', { headers: { 'my-custom-header': 'my-custom-header-value' }, body: { foo: 'bar' } })
    return { data: r.data, errorName: r.error?.name ?? null, errorMessage: r.error?.message ?? null }
  }, NC),
  ex('invoke', 'Passing custom headers', async ({ mk }) =>
    mk().functions.invoke('hello', { headers: { 'my-custom-header': 'my-custom-header-value' }, body: { foo: 'bar' } }), NC),
  ex('invoke', 'Calling with DELETE HTTP verb', async ({ mk }) =>
    mk().functions.invoke('hello', { headers: { 'my-custom-header': 'my-custom-header-value' }, body: { foo: 'bar' }, method: 'DELETE' }), NC),
  ex('invoke', 'Invoking a Function in the UsEast1 region', async ({ mk }) =>
    mk().functions.invoke('hello', { body: { foo: 'bar' }, region: 'us-east-1' }), NC),
  ex('invoke', 'Calling with GET HTTP verb', async ({ mk }) =>
    mk().functions.invoke('hello', { headers: { 'my-custom-header': 'my-custom-header-value' }, method: 'GET' }), NC),
  ex('invoke', 'Standalone client invoke', async ({ mk }) =>
    mk().functions.invoke('hello-world', { body: { name: 'Ada' } }), NC),
  ex('setAuth', 'Setting the authorization header', async ({ mk }) => {
    const c = mk()
    c.functions.setAuth('zz-jsref-session-token')
    return 'set'
  }),
]
