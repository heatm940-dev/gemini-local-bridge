# MiniSearch 7.2.0

- Upstream: https://github.com/lucaong/minisearch
- npm package: https://registry.npmjs.org/minisearch/-/minisearch-7.2.0.tgz
- Verified registry integrity: `sha512-dqT2XBYUOZOiC5t2HRnwADjhNS2cecp9u+TJRiJ1Qp/f5qjkeT5APcGPjHw+bz89Ms8Jp+cG4AlE+QZ/QnDglg==`
- License: MIT; see the unmodified `LICENSE.txt` beside this file.
- Only `dist/es/index.js` is used, copied byte-for-byte as `minisearch.mjs` for explicit ESM loading. No upstream source changes.
- No install scripts, runtime dependencies, global installation, model API or background service.
- Our project/permission/file-state adapter is in `backend/file-index.mjs`; MiniSearch supplies the search engine.
