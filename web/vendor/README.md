# Vendored DS-Bot interface

These files come from [Fei-Craft/DS-Bot](https://github.com/Fei-Craft/DS-Bot),
commit `e91c9f1643ae0c48e9bf531034e23c7e5bdf3f20`:

- `web/app/ui/` is `app/ui/` (the desktop window)
- `web/app/src/locale-match.mjs` is `app/src/locale-match.mjs`
- `web/ds-bot/src/client/`, `web/ds-bot/src/shared/`, `web/ds-bot/src/deep-view/`
  and `web/ds-bot/assets/` are the same folders under `ds-bot/`
- `web/ds-bot/src/host/computer/catalog.js` is the one host file the window reads

Copyright 2026 Fei2411 and the DS Bot contributors. Licensed under the Apache
License, Version 2.0; the full text is in `DS-BOT-LICENSE` and the upstream
notice is in `DS-BOT-NOTICE`.

The files are changed. The project does not run DS Bot's backend or DeepSeek
Harness:

- `src/dscompat.js` answers the window's channel from fx-bot's SQLite store and
  libfx agents.
- `web/compat/` holds local stand-ins for the DeepSeek Harness interface
  packages.
- `web/vite.config.mjs` builds the window; it is not the upstream config.
- The wordmark and window title say `fx-bot`.

This project is not DS Bot, and it is not a DeepSeek product.
