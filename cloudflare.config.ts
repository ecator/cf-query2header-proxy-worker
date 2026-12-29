import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import "dotenv/config";

const KV_NAMESPACE_ID = process.env.KV_NAMESPACE_ID;
if (!KV_NAMESPACE_ID) {
	throw new Error("必须在 .env 文件中设置环境变量 KV_NAMESPACE_ID");
}

export default defineConfig({
	worker: {
		name: "query2header-proxy",
		compatibilityDate: "2026-12-17",
		entrypoint,
		observability: {
			redactQueryString: false,
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		env: {
			KV: bindings.kv({ id: KV_NAMESPACE_ID }),
		},
	},
});
