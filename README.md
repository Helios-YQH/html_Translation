# 双语镜 · DeepSeek 双语翻译

双语镜是适用于 Edge 和 Chromium 的 Manifest V3 扩展。它在网页中就地显示译文，也支持划词、悬停和已有字幕的视频翻译。

## 安装与使用

1. 打开 `edge://extensions` 或 `chrome://extensions`，开启「开发人员模式」。
2. 点击「加载解压缩的扩展」，选择项目的 `extension/` 目录。从 ZIP 安装时，先解压，再选择含有 `manifest.json` 的目录。
3. 点击工具栏上的双语镜图标，进入「更多设置」，填写并保存 DeepSeek API Key。也可以在高级设置中连接自建后台。
4. 在工具栏弹窗点「翻译当前页面」，或直接点网页右侧的悬浮球。再次点击可恢复原文。悬浮球可以上下拖动，位置会记住。
5. 默认用 `Alt+Shift+T` 切换翻译，用 `Alt+Shift+R` 补译。两个快捷键都可以在弹窗或设置页录制。还可以从网页右键菜单翻译选中的文字。

## 网页与字幕

- 网页支持双语对照、仅译文和智能处理。双语模式将译文放在原文下方并继承其排版。智能模式可根据词数和词长保留短文本原文，或仅显示短文本译文。
- 已开启翻译的页面会自动处理新增段落和原地更新的正文。展开只切换可见性的菜单后，可以用补译快捷键扫描。弹窗可按网站或源语言配置自动翻译。
- 支持普通网页及浏览器允许注入的 iframe。代码块、表单、按钮、可编辑区域和标记为不翻译的内容会被跳过。在网易邮箱中，固定行高的邮件列表保持原样。
- 维基百科等页面的目录和含公式的段落可以翻译。原公式保留在原文中，译文以 `[公式]` 标记对应位置。
- 网页翻译每个文档最多保留 800 段译文，单段最多 3000 字符。相同翻译请求可命中本地 IndexedDB 缓存。
- 字幕支持已有的 HTML5 字幕轨，包括常见的 WebVTT 字幕。YouTube 适配仅处理已显示的字幕，兼容性受其页面结构影响。PDF、图片文字和无字幕语音识别暂未支持。

## 自建后台

`backend/` 是零依赖的 Node.js 18+ HTTP 服务。把 `backend/.env.example` 复制为 `backend/.env`，填写 `DEEPSEEK_API_KEY`，然后在项目根目录运行 `npm run backend`。默认监听 `http://127.0.0.1:8787`。

在扩展设置页打开「高级设置」，将连接方式改为「自建后台代理」，填写后台地址。如果配置了 `ACCESS_TOKEN`，同时填写访问令牌，然后保存并测试连接。后台提供 `GET /health`、`POST /api/translate`、输入校验和按 IP 限流。

待翻译文本会发往设置中选择的服务。扩展将设置、缓存和直连模式的凭据保存在浏览器本地。安装包不包含 API Key。详见 [隐私政策](docs/PRIVACY.md)。

## 开发与验证

浏览器测试使用 Node.js 20+ 和 Playwright 安装的 Chromium。默认运行真实的扩展和本地后台，以固定响应模拟 DeepSeek，无需 API Key。

```sh
npm ci
npx playwright-core install chromium --no-shell
npm test
npm run test:e2e
npm run package
```

- `npm test` 验证翻译客户端、缓存逻辑及后台接口。
- `npm run test:e2e` 验证网页翻译与恢复、动态正文、缓存、划词、公式、字幕及后台连接。设置 `BLT_SCREENSHOTS=1` 可把截图保存到 `test-results/screenshots/`。
- `npm run test:live` 使用 `backend/.env` 或环境变量中的 `DEEPSEEK_API_KEY` 验证真实 API 的直连和代理路径，会消耗额度。
- `npm run package` 根据 manifest 版本在 `dist/` 生成 ZIP 和 SHA-256 校验文件。上架说明见 [Edge 加载项资料](docs/STORE_LISTING.md)。

```text
extension/    扩展源代码，包含工具栏弹窗、设置、页面脚本和后台工作线程
backend/      可选的 DeepSeek 代理
tests/        单元测试、浏览器测试和本地夹具
scripts/      安装包、图标和商店截图生成脚本
docs/         隐私政策和商店资料
```
