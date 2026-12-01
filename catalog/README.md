# CodePilot remote catalogs

| File | Purpose |
|---|---|
| `connectors.json` | Settings → 连接器 |
| `provider-templates.json` | Settings → 模型服务商模板 |
| `search-engines.json` | Settings → 网络搜索（web_search 引擎模板） |
| `mcp-markets.json` | Settings → MCP 市场（外链，打开浏览器逛目录） |
| `model-reasoning.json` | 每模型 reasoning 档位 / wire 映射 |
| `model-costs.json` | 每模型 API 价格，来源 OpenRouter `/api/v1/models`（`corepack pnpm catalog:costs`） |
| `manifest.json` | Index |

Keep in sync with `packages/core/catalog/`.
