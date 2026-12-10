# Start local SSE Proxy for MCP-SuperAssistant-G on http://localhost:3006/sse
Set-Location $PSScriptRoot
npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
