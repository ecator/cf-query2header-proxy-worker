# AGENTS.md

## 项目背景

`query2header-proxy` 是一个部署在 Cloudflare Workers 上的轻量级 HTTP 反向代理服务，主要用于不支持自定义 HTTP Header 的 MCP 客户端（例如 Gemini 自定义应用）。

核心转发行为：

1. 直接拦截 `/.well-known/oauth-protected-resource*` 路径并返回 `404`（不查 KV、不转发上游），避免 MCP 客户端触发 OAuth Protected Resource 自动发现。
2. 根据请求 URL 的 Host 从 Workers KV（绑定名 `KV`）查找目标域名（带非默认端口时优先匹配 `host`，未命中则回退匹配 `hostname`，例如本地调试时的 `localhost:5173` → `localhost`）。
3. 将转发目标的协议（schema）与原始请求保持一致（`http:` 或 `https:`），保留原始路径（`pathname`），并移除原始 URL 中的 query string。
4. 将所有 URL query 参数（经标准 URL 解码）转换为上游请求的 HTTP Header：
   - 保留原始请求的其余 Header（如 `Content-Type`、`Accept`、`Authorization`、`Mcp-Session-Id` 等），移除 `Host` Header（并忽略 query 中的 `host`）；
   - 若请求 URL 中直接包含 `user:pass@`（userinfo），在不存在原始 `Authorization` Header 时会按 RFC 7617（UTF-8 Base64）转换为 `Authorization: Basic ...` 透传，避免上游 `fetch` 因 URL 内嵌凭据被拒绝或剥离；
   - 若 query 参数与原始 Header（含 URL 凭据转换的 `Authorization`）同名，则以 query 参数覆盖；同名 query 参数多次出现时按顺序追加；
   - 原样透传 HTTP Method、请求体及上游流式响应（兼容 MCP Streamable HTTP / SSE）。
5. 错误处理：`/.well-known/oauth-protected-resource*` 或未配置目标 Host 返回 `404`，请求 URL 凭据编码非法或 query 参数无法构成合法 HTTP Header 返回 `400`，KV 目标配置非法或上游请求失败返回 `502`。

## 目录结构

- `src/index.ts`：Worker 入口及核心代理逻辑（`lookupTargetHost`、`buildTargetUrl`、`encodeBasicAuth`、`buildForwardedHeaders`、`handleProxyRequest`）。
- `test/index.test.ts`：单元测试（依赖注入）与 Worker 集成测试（`cloudflare:workers` / `cloudflare:test`）。
- `cloudflare.config.ts`：Cloudflare Workers 配置，读取 `.env` 中的 `KV_NAMESPACE_ID` 并声明 `KV` 绑定。
- `kv.json`：本地或云端批量导入 KV 映射的示例/数据文件。

## 常用命令

包管理器使用 `pnpm`（Node.js 版本要求：`^22.19.0 || ^24.11.0 || >=26.0.0`），运行前需在 `.env` 中配置 `KV_NAMESPACE_ID`：

```bash
# 安装依赖
pnpm install

# 启动本地开发服务（cf dev）
pnpm dev

# 构建项目（cf build）
pnpm build

# 生成 Worker 类型并执行全量检查（格式化 + Lint + 类型检查）
pnpm check

# 生成 Worker 类型并仅做类型检查
pnpm typecheck

# 代码格式化（vp fmt，默认 Tab 缩进）
pnpm format

# 运行单元测试（vp test）
pnpm test

# 部署到 Cloudflare Workers
pnpm deploy
```

## 开发约定

- **改完代码必须跑** `pnpm format && pnpm check && pnpm test`，三者都通过再交付。
- 缩进使用 Tab；Lint 规则较严格（`@cloudflare/oxlint-config`），注意：
  - 数组类型写 `Array<T>`，不要写 `T[]`；
  - 禁止 `any`、`instanceof` 和不安全的类型断言；
  - 条件对象展开不要用空对象 `{}`（`no-conditional-empty-object-spread`）；
  - 不捕获外部变量的辅助函数放到外层作用域（`unicorn/consistent-function-scoping`）；
  - 日志只允许 `console.log/warn/error`；
  - 类型导入使用顶层 `import type`。
- 业务逻辑中不要直接依赖 `env` / 全局 `fetch`，通过参数注入，保持可测试；注入全局 `fetch` 时包装为箭头函数 `(req) => globalThis.fetch(req)` 以避免 `Illegal invocation`。
- 测试使用 `vite-plus/test`（`describe` / `it` / `expect` / `vi`），Worker 集成测试通过 `cloudflare:workers`（`env`、`exports`）和 `cloudflare:test`（`reset`）获取运行环境与重置状态；单元测试不得访问真实网络。
- 修改 `cloudflare.config.ts` 中的绑定后，需重新执行 `pnpm check` 以刷新 `.cloudflare/types`。
- 依赖 Node 生态库时注意 Workers 兼容性；在 vitest 的 Workers 环境中导入失败时，到 `vitest.config.ts` 的 `deps.optimizer.ssr.include` 中添加该包。
- `pnpm-workspace.yaml` 中的 `catalog:` 统一管理 `vite` / `vitest` / `vite-plus` 版本，勿在 `package.json` 中写死其他版本。
