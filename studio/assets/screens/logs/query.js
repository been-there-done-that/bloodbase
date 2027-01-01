// The log query language: client helpers and the small library of starting expressions.
// Every expression is evaluated on the server over stored log entries; no SQL is sent.
import { api, post } from '../../api.js';

export const TEMPLATES = [
  ['Errors', 'status >= 400'],
  ['Slow requests', 'duration > 500ms'],
  ['REST writes', 'service = rest and (method = POST or method = PATCH or method = DELETE)'],
  ['Auth failures', 'service = auth and status >= 400'],
  ['Signed-in activity', 'role = authenticated or role = service_role'],
  ['Large answers', 'bytes > 100kb']
];

export const FIELDS = [
  ['service', 'rest, auth, storage, realtime, functions, graphql, mcp, meta, studio, health, metrics'],
  ['method', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS'],
  ['status', 'HTTP status, e.g. status >= 400'],
  ['path', 'path text; ~ means contains'],
  ['query', 'masked query text'],
  ['role', 'database or API role'],
  ['user', 'user id'],
  ['client', 'client address'],
  ['agent', 'user agent'],
  ['error', 'error code'],
  ['duration', 'microseconds; accepts us, ms, s, e.g. duration > 200ms'],
  ['bytes', 'answer size; accepts b, kb, mb'],
  ['time', 'timestamp in milliseconds; accepts ms, s']
];

export const OPERATORS = '=, !=, ~ (contains), >, >=, <, <=; and, or, not, ( ); bare words search every field';

export const runLogQuery = (query, range, limit = 200, before = 0) =>
  post('/api/logs/query', { query, range: Number(range), limit, before });

export const savedQueries = async () => (await api('/api/logs/queries')).queries || [];
export const saveLogQuery = (name, body, id = '') => post('/api/logs/queries/save', { name, body, id });
export const deleteLogQuery = (id) => post('/api/logs/queries/delete', { id });
