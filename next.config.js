const createNextIntlPlugin = require('next-intl/plugin')
const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts')

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,

  // Security headers are set in src/proxy.ts (nonce-based CSP)
  // Static asset headers below cover paths that bypass proxy
  async headers() {
    return [
      {
        source: '/:path(brand|favicon|manifest\\.json|robots\\.txt|sw\\.js)/:rest*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'same-origin' },
        ],
      },
    ]
  },

  // Former standalone pages; the list pages hold these forms as dialogs
  async redirects() {
    return [
      { source: '/admin/users/:path+', destination: '/admin/users', permanent: false },
      { source: '/admin/projects/new', destination: '/admin/projects', permanent: false },
    ]
  },
}

module.exports = withNextIntl(nextConfig)
