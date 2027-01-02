// Every built screen. To add one: create screens/<name>.js and add it here.
import overview from './overview.js';
import editor from './editor.js';
import kit from './kit-screen.js';
import sql from './sql.js';
import dbTables from './database/tables.js';
import dbFunctions from './database/functions.js';
import dbTriggers from './database/triggers.js';
import dbTypes from './database/types.js';
import dbExtensions from './database/extensions.js';
import dbIndexes from './database/indexes.js';
import dbPublications from './database/publications.js';
import dbRoles from './database/roles.js';
import dbSettings from './database/settings.js';
import dbMigrations from './database/migrations.js';
import dbSchemas from './database/schemas.js';

import policies, { storagePolicies, realtimePolicies } from './policies.js';
import users from './users.js';
import storage from './storage.js';
import { AUTH_CONFIG } from './auth-config.js';
import authProviders from './auth-providers.js';
import authAudit from './auth-audit.js';
import mailTemplates from './mail-templates.js';
import realtime from './realtime.js';
import functionsScreen, { secretsScreen } from './functions.js';
import { securityAdvisor, performanceAdvisor } from './advisors.js';
import { SETTINGS } from './settings.js';
import integrations from './integrations.js';
import databaseWebhooks from './integrations-webhooks.js';
import cron from './cron.js';
import queues from './queues.js';
import vault from './vault.js';
import oauthApps from './oauth-apps.js';
import oauthServer from './oauth-server.js';
import logs from './logs.js';
import { observability, queryPerformance } from './observability.js';
import logDrains from './log-drains.js';
import { apiDocs } from './api-docs.js';

export const SCREENS = [overview, editor, sql, policies, users, oauthApps, oauthServer, authProviders, authAudit, storage, storagePolicies, realtime, realtimePolicies, functionsScreen, secretsScreen, securityAdvisor, performanceAdvisor, ...SETTINGS, integrations, databaseWebhooks, cron, queues, vault, mailTemplates, ...AUTH_CONFIG, dbTables, dbFunctions, dbTriggers, dbTypes, dbExtensions, dbIndexes, dbPublications, dbRoles, dbSettings, dbMigrations, dbSchemas, kit, logs, logDrains, observability, queryPerformance, apiDocs];

/// The screen whose id is the longest leading part of the path.
export function screenFor(segments) {
  for (let n = segments.length; n > 0; n--) {
    const id = segments.slice(0, n).join('/');
    const screen = SCREENS.find((s) => s.id === id);
    if (screen) return { screen, rest: segments.slice(n) };
  }
  return null;
}
