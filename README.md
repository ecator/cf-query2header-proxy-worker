# Query2Header MCP Proxy

一个把query参数转换成header的代理转发服务，主要用于不支持自定义Header的MCP客户端，比如Gemini的自定义应用。

## 发布

本服务需要发布到Cloudflare的Worker上。

第一次需要在[Cloudflare](https://dash.cloudflare.com/)的`Workers KV`创建一个`KV namespace`，名字无所谓，比如`QUERY_TO_HEADER_MAP`，记录下ID就行，然后再新建一个`.env`文件填入：

```
KV_NAMESPACE_ID=<创建KV namespace获取的ID>
```

这个`KV namespace`就是用于保存各个请求域名到目标域名的映射关系，所以需要给Worker添加自定义域名，第一次可以新建一个`kv.json`文件：

```json
[
	{
		"key": "domain1.example.com",
		"value": "target1.example.com"
	},
	{
		"key": "domain1.example.com",
		"value": "target1.example.com"
	}
]
```

通过下面的命令可以批量写入云端KV：

```powershell
cf kv keys bulk-put --namespace-id "<创建KV namespace获取的ID>" --body $(cat -raw kv.json)
```

如果是通过`pnpm dev`本地运行是不会读取云端KV的，需要通过下面的命令批量写入本地KV：

> 实际文件会保存到`.cloudflare/state/v3/kv`

```powershell
cf kv keys bulk-put --namespace-id "<创建KV namespace获取的ID>" --body $(cat -raw kv.json) --local
```

如果要发布需要运行`pnpm deploy`，通过MCP客户端设置的URL如下：

> 注意URL编码

```
https://domain1.example.com/mcp?x-api-key=xxxxxx
```

这个服务就会做如下转发：

- target：`https://target1.example.com/mcp`
  - 会透传path
  - 跟请求protocol一样，由于Worker强制https，所以实际就是https
- header：
  - `x-api-key`: `xxxxxx`
  - 除了`host`之外的其他header也会透传

## 本地调试

如果是测试MCP转发可以运行下面的命令启动调试客户端：

```sh
npx @modelcontextprotocol/inspector
```

运行`pnpm dev`启动后在inspector客户端添加服务器即可，URL类似下面：

> 本地需要登录`localhost`的KV映射规则。

```
http://localhost:5173/mcp?x-api-key=xxxx
```
