# magpie-bash

在 [magpie](https://usemagpie.ai) 里写 bash 脚本、点击执行并实时查看输出的页面插件。

- 多行脚本输入框（支持 `⌘/Ctrl + Enter` 执行）
- 执行 / 停止 / 清空按钮
- 输出框实时显示 stdout、stderr 和退出码、耗时
- 默认 5 分钟超时、1 MiB 输出上限；页面断开或点停止时结束整个进程组
- 只监听 `127.0.0.1`，API 需要每次启动随机生成的口令；Host、Origin、CSP 都有校验

## 安装

```sh
magpie plugin add /path/to/magpie-bash
```

安装后，在 magpie 侧栏的插件页面里打开 **Bash 脚本**（Bash Runner）。

## 使用

1. 在 magpie 侧栏打开 **Bash 脚本**。
2. 在文本框里输入 bash 脚本，例如：

   ```bash
   echo "hello, magpie"
   pwd
   ls -la
   ```

3. 点击 **执行**（或按 `⌘/Ctrl + Enter`）。
4. 输出框会实时显示执行结果；状态栏显示退出码和耗时。
5. 执行中可以点 **停止**（或按 `Esc`）结束脚本。

脚本通过 `bash -l <临时文件>` 执行，工作目录默认是用户主目录（`$HOME`），会加载登录 shell 的配置（因此通常能用到 `~/.bash_profile` 里的 `PATH`）。

## magpie web / 远程门户

在 magpie web（包括经过门户反向代理的远程实例）里，插件页面不会跳转到本地服务地址，而是留在 magpie 的页面里，通过 magpie bridge 的 `asset` 通道访问插件自己的本地服务。这样即使门户的登录 cookie 是 `SameSite=Lax`、沙盒 iframe 跳转会丢 cookie，插件页面也能正常加载和执行。

桌面端没有 web 服务地址时，页面会自动跳到 `http://127.0.0.1:<port>/` 的本地服务页面。

## 配置

插件选项 `port`（默认 `3498`）是本地服务的监听端口。如果端口被占用，可以在 magpie 的插件选项里改掉。

## 独立运行（开发/调试）

```sh
node serve.mjs --port 3498
# 或
bun serve.mjs --port 3498
```

然后打开终端输出的地址。

## 接口

本地服务只监听 `127.0.0.1`：

- `GET /api/ping` — 健康检查
- `POST /api/run` — 执行脚本，请求头需要 `x-magpie-bash-key`，请求体为 `{ "script": "...", "timeoutMs": 300000 }`，响应为 NDJSON 流：

  ```json
  {"type":"stdout","data":"hello\n"}
  {"type":"stderr","data":"..."}
  {"type":"exit","code":0,"signal":null,"durationMs":12,"timedOut":false,"stopped":false,"truncated":false}
  ```

`x-magpie-bash-key` 由服务每次启动随机生成，只注入到导航请求返回的 `ui/index.html` 的 meta 标签里。

## 安全说明

这个插件会执行你输入的任意 bash 脚本，请只运行你信任的脚本。本地服务做了以下限制：

- 只绑定 `127.0.0.1`
- 校验 `Host`，防止 DNS 重新绑定
- 校验 `Origin`（允许 `null`，即 magpie 的沙盒页面，以及自身来源）
- `/api/run` 必须带随机口令请求头
- 请求体、脚本、输出大小都有上限
- 超时、页面关闭、点停止都会杀掉整个进程组

## License

MIT
