# MCP Apps SDK

`ext-apps-2.0.4.js.gz` contains the App client from the official [@modelcontextprotocol/ext-apps 2.0.4 package](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps/v/2.0.4). The upstream package includes `dist/src/app-with-deps.js`. The bundled license is in `ext-apps.LICENSE`.

To rebuild, download the pinned package with `npm pack @modelcontextprotocol/ext-apps@2.0.4` and unpack it. Use a JavaScript entry point that re-exports `App` from `./package/dist/src/app-with-deps.js`. Build it with esbuild 0.28.2 using `--bundle --format=iife --global-name=SupervisorSDK --minify --legal-comments=inline`, then gzip the resulting file with level 9 and a zero timestamp. These tools are for refreshing the vendored file. The plugin uses Node's built-in decompressor at runtime.

Expected SHA-256 of the checked-in gzip

```text
619456f5739c51f6ededb71bd36d1c913bf92d2dc6d48b5e18d01f2b40240ca3  ext-apps-2.0.4.js.gz
```
