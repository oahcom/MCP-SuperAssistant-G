# Start local Gemini Bridge on http://127.0.0.1:3399 (ws://127.0.0.1:3399/ws)
Set-Location $PSScriptRoot
node ./scripts/gemini-bridge/server.mjs
