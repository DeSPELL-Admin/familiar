import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // A self-contained server (.next/standalone) for a Docker image, like the Ethereum web app.
  output: "standalone",
  // No floating dev badge over the wallet box in screenshots.
  devIndicators: false,
};

export default nextConfig;
