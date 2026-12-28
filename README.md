# 海盐翻译

面向 Edge 和 Chrome 的多语言翻译扩展。自动识别原文语言，可翻译网页、划词、悬停文本和视频已有字幕。

## 安装与更新

1. 从 [Releases](https://github.com/Helios-YQH/html_Translation/releases) 下载安装包并解压，也可直接使用仓库的 `extension/` 目录。
2. 在 `edge://extensions` 或 `chrome://extensions` 开启开发人员模式，点击「加载解压缩的扩展」，选择含有 `manifest.json` 的目录。
3. 在「更多设置」中保存 DeepSeek API Key。回到网页后，从弹窗或悬浮球翻译。

更新时把新版覆盖到原目录，在扩展管理页点击「重新加载」，再刷新网页。

默认快捷键为 `Alt+Shift+T` 翻译或恢复，`Alt+Shift+R` 补译。弹窗可切换双语对照、仅译文和智能处理，也可设置自动翻译规则。

## 自建后台

将 `backend/.env.example` 复制为 `backend/.env`，填写 `DEEPSEEK_API_KEY`，运行 `npm run backend`。在高级设置中选择「自建后台代理」，填写 `http://127.0.0.1:8787` 和已配置的访问令牌。

## 开发

使用 Node.js 20+。浏览器测试以本地模拟服务运行。

```sh
npm ci
npx playwright-core install chromium --no-shell
npm test
npm run test:e2e
npm run package
```

[隐私政策](docs/PRIVACY.md) · [上架材料](docs/STORE_LISTING.md)
