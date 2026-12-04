import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // A self-contained server (.next/standalone) for the Docker image in web/Dockerfile.
  output: "standalone",
  transpilePackages: ["@familiar/shared"],
};

export default nextConfig;
