import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Every page is prerendered and none revalidate, so serve the build output from
// Workers static assets. Without an incremental cache the Worker renders the
// pages again on each request. Pages that use ISR would need a writable cache.
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
});
