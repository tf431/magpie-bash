// magpie 的 Bun 宿主加载本模块，由它启动页面服务。
// 服务跑在宿主进程里，magpie 停掉插件时一起停。
import { startService } from "./lib/server.mjs";

let started = null;

export default {
  id: "magpie-bash",
  server: async (input, options) => {
    if (!started) {
      const value = Number(options?.port);
      const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
      started = startService({
        port,
        configDir: input?.directory,
        log: (level, message) => {
          try {
            input?.client?.app?.log?.({ body: { service: "magpie-bash", level, message } });
          } catch {
            // 日志写不进去不影响服务。
          }
        },
      }).catch((error) => {
        started = null;
        throw error;
      });
    }
    await started;
    return {};
  },
};
