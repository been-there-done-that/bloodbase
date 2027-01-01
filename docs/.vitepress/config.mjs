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
