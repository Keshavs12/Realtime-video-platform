import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  allowedDevOrigins: ["172.20.10.5", "backlash-marshland-vocalize.ngrok-free.dev"],
  skipTrailingSlashRedirect: true,
  async redirects() {
    return [
      {
        source: "/room/:code",
        destination: "/dashboard/room/:code",
        permanent: true,
      },
    ];
  },
  // Proxy /api to the backend so the browser sees ONE site: the httpOnly refresh cookie is then
  // first-party and isn't dropped by browsers that block third-party cookies (Safari, etc.).
  // Production: set API_PROXY_TARGET=https://<your-api-host> and NEXT_PUBLIC_API_URL=/api/v1.
  async rewrites() {
    const target = (process.env.API_PROXY_TARGET || "http://localhost:5000").replace(/\/+$/, "");
    return [
      { source: "/api/:path*", destination: `${target}/api/:path*` },
      { source: "/socket.io/", destination: `${target}/socket.io/` },
    ];
  },
};

export default nextConfig;
