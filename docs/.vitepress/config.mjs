import { defineConfig } from 'vitepress'

const repo = 'https://github.com/been-there-done-that/bloodbase'

export default defineConfig({
  title: 'Bloodbase',
  description: 'One small program that answers the Supabase APIs on your own PostgreSQL.',
  lang: 'en',
  base: '/bloodbase/',
  cleanUrls: true,
  lastUpdated: true,
  sitemap: { hostname: 'https://been-there-done-that.github.io/bloodbase/' },
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/bloodbase/logo.svg' }],
    ['meta', { name: 'theme-color', content: '#8c1c2b' }],
    ['meta', { property: 'og:title', content: 'Bloodbase' }],
    ['meta', { property: 'og:description', content: 'One small program that answers the Supabase APIs on your own PostgreSQL.' }],
  ],
  // Text like {{ .Code }} in the mail templates is not a Vue expression.
  markdown: { config: md => {
    const code = md.renderer.rules.code_inline
    md.renderer.rules.code_inline = (tokens, i, ...rest) => { tokens[i].attrSet('v-pre', ''); return code(tokens, i, ...rest) }
  } },
  themeConfig: {
    logo: '/logo.svg',
    search: { provider: 'local' },
    socialLinks: [{ icon: 'github', link: repo }],
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: 'Improve this page' },
    nav: [
      { text: 'Get started', link: '/guides/quickstart' },
      { text: 'Benchmarks', link: '/benchmarks' },
      { text: 'Compatibility', link: '/compat' },
      { text: 'Supabase docs', link: 'https://supabase.com/docs' },
    ],
    sidebar: [
      { text: 'Start', items: [
        { text: 'Quick start', link: '/guides/quickstart' },
        { text: 'Moving from Supabase', link: '/moving-from-supabase' },
      ] },
      { text: 'Guides', collapsed: true, items: [
        { text: 'App with JavaScript', link: '/guides/app-javascript' },
        { text: 'App with Python', link: '/guides/app-python' },
        { text: 'App with Flutter', link: '/guides/app-flutter' },
        { text: 'Tables and data', link: '/guides/tables-and-data' },
        { text: 'Row security', link: '/guides/row-security' },
        { text: 'Auth', link: '/guides/auth' },
        { text: 'Auth hooks', link: '/guides/auth-hooks' },
        { text: 'OAuth 2.1 server', link: '/guides/oauth-server' },
        { text: 'Storage', link: '/guides/storage' },
        { text: 'Realtime', link: '/guides/realtime' },
        { text: 'Functions', link: '/guides/functions' },
        { text: 'Database webhooks', link: '/guides/database-webhooks' },
        { text: 'Log drains', link: '/guides/log-drains' },
        { text: 'Queues', link: '/guides/queues' },
        { text: 'Vault', link: '/guides/vault' },
        { text: 'Scheduled jobs', link: '/guides/scheduled-jobs' },
        { text: 'GraphQL', link: '/guides/graphql' },
        { text: 'REST API', link: '/guides/rest-api' },
        { text: 'Dashboard', link: '/guides/dashboard' },
        { text: 'AI tools', link: '/guides/ai-tools' },
        { text: 'Feature parity', link: '/guides/feature-parity' },
      ] },
      { text: 'Running it', collapsed: true, items: [
        { text: 'Without Docker', link: '/guides/without-docker' },
        { text: 'Production', link: '/guides/production' },
      ] },
      { text: 'Reference', items: [
        { text: 'Settings', link: '/settings' },
        { text: 'Command line', link: '/cli' },
        { text: 'Compatibility in detail', link: '/compat' },
        { text: 'Benchmarks', link: '/benchmarks' },
      ] },
      { text: 'For contributors', collapsed: true, items: [
        { text: 'Dashboard code', link: '/dashboard' },
        { text: 'Inside the program', link: '/interfaces' },
      ] },
    ],
    footer: {
      message: 'Apache License 2.0. An independent project, not affiliated with or endorsed by Supabase.',
    },
  },
})
