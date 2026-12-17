# Third-party notices

- **libzaungast 0.5.0**, Apache-2.0, copyright Mikael Beyene. https://github.com/mbe24/zaungast . Used through its public `format` and `web` entry points for LevelDB/Snappy/Chromium/V8 decoding and Teams cache discovery. Reference commit examined: `8cf4637f2c7cbaeef2f5902e90f8dd8485312db6`. `src/reader/snapshot.ts` also adapts the documented IndexedDB prefix decoding layout and CRC framing conventions to project message-related tables and reject partial WAL copies. The published library itself is unmodified.
- **msteams-local-mcp**, MIT, copyright 2026 Kamorion / KamorionLabs. https://github.com/KamorionLabs/msteams-local-mcp . Consulted for the Teams account/database and `messageMap` schema; no Python/MCP runtime is included. Reference commit examined: `9103ba5b9c957c26ce9168b96f7e78094edf74e2`.
- **entities 6.0.1**, BSD-2-Clause, copyright Felix Böhm. Used for standards-based HTML entity decoding.
- **Node.js 24.x**, MIT and additional bundled component licenses. The Windows distribution bundles the Node.js runtime used at build time along with its complete license text.

License texts are included under `licenses/` and in the corresponding runtime package directories.
