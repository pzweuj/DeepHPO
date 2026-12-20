/** @type {import('next').NextConfig} */
const isDev = process.env.NODE_ENV !== 'production';

// 开发模式下 Next.js 需要 HMR 的 websocket 连接
const connectSrc = isDev ? "'self' ws: wss:" : "'self'";

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  ...(!isDev
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      // Next.js App Router 依赖内联启动脚本；如需更严格可改用 nonce 方案
      "script-src 'self' 'unsafe-inline'" + (isDev ? " 'unsafe-eval'" : ''),
      `connect-src ${connectSrc}`,
      "object-src 'none'",
    ].join('; '),
  },
];

const nextConfig = {
  output: 'standalone',

  // 不在响应头中暴露框架信息
  poweredByHeader: false,

  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
