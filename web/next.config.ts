import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Card photo finalize (lib/card-images/process.ts) and sealed photo
  // finalize (lib/sealed-images/process.ts) decode HEIC with libheif
  // compiled to wasm; load it from node_modules at runtime instead of
  // bundling it. sharp is already on Next's built-in external list.
  serverExternalPackages: ["heic-decode", "libheif-js"],
  experimental: {
    // Server Actions default to a 1MB request body, which a card photo
    // (phone camera JPEG, PSA slab scan) blows past easily. addBuyingListItem
    // uploads the image through the "Add card" modal's server action, so it
    // needs headroom. 10mb covers a realistic phone photo with margin.
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
};

export default nextConfig;
