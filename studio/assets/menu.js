// The navigation: rail entries and each section's secondary menu, in the order people know.
// `missing` is the one sentence shown until a screen registers for that path.

const page = (path, name, missing) => ({ path, name, missing });

export const SECTIONS = [
  { id: 'overview', name: 'Project Overview', key: 'h', group: 1, home: 'overview', missing: 'The project overview is not built yet.' },
  { id: 'editor', name: 'Table Editor', key: 't', group: 1, home: 'editor', missing: 'The Table Editor is not built yet.' },
  { id: 'sql', name: 'SQL Editor', key: 's', group: 1, home: 'sql', missing: 'The SQL Editor is not built yet; use psql or another SQL client to run queries.' },
  { id: 'database', name: 'Database', key: 'd', group: 2, home: 'database/schemas', menu: [
    { title: 'Database Management', items: [
      page('database/schemas', 'Schema Visualizer', 'The diagram of tables and their relations is not built yet.'),
      page('database/tables', 'Tables', 'The table list of this section is not built yet; the Table Editor lists and changes tables.'),
      page('database/functions', 'Functions', 'Listing and editing database functions is not built yet.'),
      page('database/triggers', 'Triggers', 'Listing and editing triggers is not built yet.'),
      page('database/types', 'Enumerated Types', 'Creating and editing enumerated types is not built yet.'),
      page('database/extensions', 'Extensions', 'Installing and removing extensions is not built yet.'),
      page('database/indexes', 'Indexes', 'Listing and creating indexes is not built yet.'),
      page('database/publications', 'Publications', 'Managing publications is not built yet.')
    ] },
    { title: 'Access Control', items: [
      page('database/policies', 'Policies', 'Managing row-level security policies is not built yet.'),
      page('database/roles', 'Roles', 'Managing database roles is not built yet.')
    ] },
    { title: 'Configuration', items: [page('database/settings', 'Settings', 'Database settings are set in the server environment and cannot be changed here yet.')] },
    { title: 'Platform', items: [page('database/migrations', 'Migrations', 'The migration history is not shown here yet.')] }
  ] },
  { id: 'auth', name: 'Authentication', key: 'a', group: 2, home: 'auth/users', menu: [
    { title: 'Manage', items: [
      page('auth/users', 'Users', 'Listing and adding users is not built yet; the auth.users table can be read in the Table Editor.'),
      page('auth/oauth-apps', 'OAuth Apps', 'Managing OAuth apps is not built yet.')
    ] },
    { title: 'Configuration', items: [
      page('auth/policies', 'Policies', 'Managing row-level security policies is not built yet.'),
      page('auth/providers', 'Sign In / Providers', 'Sign-in providers are not listed yet.'),
      page('auth/passkeys', 'Passkeys', 'Passkey settings are not listed yet.'),
      page('auth/oauth-server', 'OAuth Server', 'OAuth server settings are not shown yet.'),
      page('auth/sessions', 'Sessions', 'Session settings are not listed yet.'),
      page('auth/rate-limits', 'Rate Limits', 'Rate limits are not listed yet.'),
      page('auth/templates', 'Email Templates', 'Email templates are not listed yet.'),
      page('auth/mfa', 'Multi-Factor', 'Multi-factor settings are not listed yet.'),
      page('auth/url-configuration', 'URL Configuration', 'Redirect addresses are not listed yet.'),
      page('auth/attack-protection', 'Attack Protection', 'Attack protection settings are not listed yet.'),
      page('auth/hooks', 'Auth Hooks', 'Auth hook settings are not listed yet.'),
      page('auth/audit-logs', 'Audit Logs', 'Audit log entries are not listed yet.')
    ] }
  ] },
  { id: 'storage', name: 'Storage', key: 'b', group: 2, home: 'storage/files', menu: [
    { title: 'Manage', items: [page('storage/files', 'Files', 'Browsing buckets and files is not built yet; the Storage API serves them.')] },
    { title: 'Configuration', items: [page('storage/policies', 'Policies', 'Storage policies are not built yet.')] }
  ] },
  { id: 'functions', name: 'Edge Functions', key: 'f', group: 2, home: 'functions', menu: [
    { title: 'Manage', items: [
      page('functions', 'Functions', 'Bloodbase does not run edge functions.'),
      page('functions/secrets', 'Secrets', 'Bloodbase does not run edge functions, so there are no function secrets.')
    ] }
  ] },
  { id: 'realtime', name: 'Realtime', key: 'r', group: 2, home: 'realtime/inspector', menu: [
    { title: 'Tools', items: [page('realtime/inspector', 'Inspector', 'Joining channels and watching messages is not built yet.')] },
    { title: 'Configuration', items: [page('realtime/policies', 'Policies', 'Realtime channel policies are not built yet.')] }
  ] },
  { id: 'advisors', name: 'Advisors', key: 'v', group: 3, home: 'advisors/security', menu: [
    { title: 'Advisors', items: [
      page('advisors/security', 'Security Advisor', 'Automatic security checks are not built yet; tables without row-level security are marked in the Table Editor.'),
      page('advisors/performance', 'Performance Advisor', 'Automatic performance checks are not built yet.'),
      page('advisors/query-performance', 'Query Performance', 'Query statistics are not shown yet.')
    ] }
  ] },
  { id: 'observability', name: 'Observability', key: 'u', group: 3, home: 'observability', missing: 'Usage and query statistics are not collected yet.' },
  { id: 'logs', name: 'Logs', key: 'l', group: 3, home: 'logs/explorer', menu: [
    { title: 'Explore', items: [page('logs/explorer', 'Explorer', 'Logs are written to the server output; searching them here is not built yet.')] },
    { title: 'Collections', items: [
      page('logs/api', 'API Gateway', 'Gateway logs are written to the server output only.'),
      page('logs/postgres', 'Postgres', 'PostgreSQL logs are read on the database server.'),
      page('logs/rest', 'PostgREST', 'REST logs are written to the server output only.'),
      page('logs/auth', 'Auth', 'Auth logs are written to the server output only.'),
      page('logs/storage', 'Storage', 'Storage logs are written to the server output only.'),
      page('logs/realtime', 'Realtime', 'Realtime logs are written to the server output only.'),
      page('logs/functions', 'Edge Functions', 'Bloodbase does not run edge functions.'),
      page('logs/cron', 'Cron', 'Scheduled jobs are not part of Bloodbase yet.')
    ] }
  ] },
  { id: 'integrations', name: 'Integrations', key: 'i', group: 3, home: 'integrations', menu: [
    { title: '', items: [page('integrations', 'Explore all', 'There is no integration catalogue yet.')] },
    { title: 'Installed', items: [
      page('integrations/data_api', 'Data API', 'The REST API is always on; its settings come from the server environment.'),
      page('integrations/vault', 'Vault', 'Managing stored secrets is not built yet.'),
      page('integrations/cron', 'Cron', 'Scheduled jobs are not built yet.'),
      page('integrations/queues', 'Queues', 'Message queues are not built yet.'),
      page('integrations/database_webhooks', 'Database Webhooks', 'Database webhooks are not built yet.')
    ] }
  ] },
  { id: 'settings', name: 'Project Settings', title: 'Settings', key: ',', group: 4, home: 'settings/general', menu: [
    { title: 'Configuration', items: [
      page('settings/general', 'General', 'Project settings come from the server environment; there is no settings screen yet.'),
      page('settings/api-keys', 'API Keys', 'API keys are set in the server environment and are never sent to the browser.'),
      page('settings/jwt', 'JWT Keys', 'The JWT secret is set in the server environment and is never sent to the browser.'),
      page('settings/log-drains', 'Log Drains', 'Sending logs elsewhere is not built yet.')
    ] },
    { title: 'Integrations', items: [
      page('integrations/data_api', 'Data API', 'The REST API is always on; its settings come from the server environment.'),
      page('integrations/vault', 'Vault', 'Managing stored secrets is not built yet.')
    ] }
  ] }
];

export function sectionOf(id) { return SECTIONS.find((s) => s.id === id); }

export function pageAt(path) {
  for (const s of SECTIONS) {
    if (s.id === path) return { section: s, name: s.title || s.name, missing: s.missing };
    for (const group of s.menu || []) {
      for (const item of group.items) if (item.path === path && path.startsWith(s.id)) return { section: s, ...item };
    }
  }
  return null;
}

/// Every page once, for the search dialog.
export function allPages() {
  const seen = new Set();
  const out = [];
  for (const s of SECTIONS) {
    const items = s.menu ? s.menu.flatMap((g) => g.items) : [{ path: s.home, name: s.name }];
    for (const item of items) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      out.push({ path: item.path, name: s.menu && item.path.startsWith(s.id) ? `${s.name}: ${item.name}` : item.name, section: s.id });
    }
  }
  return out;
}
