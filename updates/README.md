# Update feeds

Shotly, ShiftDrop and SlipTide read `https://devindi.in/updates/<app>.json` about once a day.
When `version` is newer than the running copy, the app offers the update.

To release an update:
1. Publish the new installers (GitHub release on devIndi-web).
2. Set `version`, `released` and `notes`, and point each `downloads` entry at the new files.
   The `windows` entry needs `"install": true` and the installer's SHA-256 so the app can
   download, check and run it itself. Every other entry just opens in the browser.
3. Commit and push. Only change `version` after the files are live: a copy that sees the
   new version downloads straight away.

Links must start with `https://devindi.in/` or
`https://github.com/tushar-dalal/devIndi-web/releases/download/`; the apps ignore anything else.
