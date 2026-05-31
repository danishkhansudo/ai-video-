/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,

  // Increase the serverless function timeout for video processing
  // (only honoured on Vercel Pro / Enterprise)
  experimental: {
    serverComponentsExternalPackages: ['fluent-ffmpeg', 'firebase-admin'],
  },

  // Ensure fluent-ffmpeg is not bundled for the browser
  webpack: (config, { isServer }) => {
    if (!isServer) {
      // Replace server-only modules with empty stubs on the client side
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        child_process: false,
        net: false,
        tls: false,
      };
    }
    return config;
  },
};

module.exports = nextConfig;
