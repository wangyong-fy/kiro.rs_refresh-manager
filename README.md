# Kiro 账号管理器

独立 Node.js 小项目，主要解决krio一小时过期问题

## 启动

```powershell
npm start
```

或：

```powershell
node server.js --port 8787
```

打开：

```text
http://127.0.0.1:8787
```

## 配置

页面初始配置为空。填写“服务地址”“Admin API 密钥”等信息后，点击“保存配置”。

配置会保存到当前项目目录的 `settings.json`，该文件已被 `.gitignore` 忽略。

注意：`settings.json` 会明文保存 Admin API 密钥，请不要提交到 GitHub。

默认只监听 `127.0.0.1`，仅本机可访问。如果使用 `--host 0.0.0.0` 暴露到局域网或公网，请自行做好访问控制。

## 参考项目
https://github.com/hank9999/kiro.rs
![alt text](assets/image.png)