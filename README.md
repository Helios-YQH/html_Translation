# 双语镜 · DeepSeek 双语翻译

Edge / Chromium Manifest V3 翻译扩展。按录屏要求重做成**极简产品形态**：

- **点一下工具栏图标或页面右侧的悬浮球就翻译当前英文网页**，再点一下恢复原文；没有 popup，没有 dashboard。悬浮球可上下拖动并记住位置。
- **译文紧贴在原文下方**，直接继承原文本块的字体、字号、字重、行距、颜色和对齐方式；无边框、无卡片、无「译文」标签、无额外外边距。
- 动态内容自动补译；重复段落走缓存；支持划词翻译。
- 维基百科等 MediaWiki 站点：左侧 Contents 目录/导航可翻译；含公式的段落会自动翻译。**行内公式在译文中以原 MathML 数学公式呈现**（不是压成纯文本），**单独成行的 display 公式保持原样、不翻译、不复制**。
- 视频只翻译**本来就有字幕**的情况：原生 HTML5 `textTracks`（含 HLS 常见 WebVTT 轨）与 YouTube 已显示的字幕（实验性 DOM 适配，不主动打开字幕、不做语音识别）。
- 仅调用 DeepSeek。不做 PDF / Word，不做其他模型，不做无字幕语音识别。
- 设置页极简：API Key、目标语言、两个开关，折叠的高级设置里可切换自建后台。

## 立即使用

1. 打开 Edge 的 `edge://extensions`，开启「开发人员模式」。
2. 点「加载解压缩的扩展」，选择本项目的 `extension/` 文件夹。
3. 点浏览器工具栏上的「双语镜」图标。第一次会自动打开最小设置页：填入 DeepSeek API Key → 保存 → 回到网页再点图标。
   - 如需把图标固定在工具栏：点工具栏的拼图/扩展图标 → 在双语镜旁点眼睛/固定。
4. 再次点图标即可恢复原文；`Alt+Shift+T` 是同一个翻译/恢复命令的快捷键（可在 `edge://extensions/shortcuts` 修改）。
5. 右键工具栏图标有「双语镜：设置…」；网页右键菜单有划词翻译与翻译/恢复页面入口。

> 扩展包不包含任何 API Key。测试用的 Key 只放在本地的 `backend/.env`（已被 `.gitignore` 忽略），没有进入 `dist` zip。

### 规格与边界

- 单段文本上限 3000 字符；每次请求最多 12 段 / 3000 字符；一次页面翻译最多 800 段。
- 自动跳过代码块（`pre/code`）、表单控件、按钮、`translate="no"`、可编辑区及不可见元素。`nav`/`footer` 不再跳过，所以目录与导航链接会翻译。
- 直接位于 flex/grid 容器里的文本会被跳过，避免把译文变成横排 flex 项破坏布局（这类文本通常是顶部栏等界面信息）。
- 仅处理当前顶层文档；跨域 iframe 不处理。纯 Canvas 视频、烧录硬字幕、自定义字幕渲染器不在支持范围内。YouTube DOM 适配基于公开的 `.ytp-caption-segment` 结构，属于兼容性适配；本环境无法直连 YouTube 实测，仅用等价 DOM 夹具验证逻辑。
- 不翻译图片内文字或 `placeholder`/`title` 属性。

## 可选：简易后台（把 Key 留在服务端）

`backend/` 是零依赖 Node 18+ HTTP 服务。适合把你的 Key 放在自己电脑上或部署到服务器，不让它出现在浏览器里。

```powershell
cd backend
Copy-Item .env.example .env       # 填写 DEEPSEEK_API_KEY，可选 ACCESS_TOKEN
node server.mjs
# 默认监听 http://127.0.0.1:8787
```

设置页 → 高级设置 → 连接方式选「自建后台代理」→ 后台地址填 `http://127.0.0.1:8787`；若设置了 `ACCESS_TOKEN`，同时填写访问令牌 → 保存并测试连接。

后台能力：`GET /health`、`POST /api/translate`、CORS（允许任何 `chrome-extension://` 来源，另有 `ALLOWED_ORIGINS`）、Bearer `ACCESS_TOKEN`（可选）、按 IP 每分钟限流、输入校验、DeepSeek Key 仅从环境变量读取、日志只记录方法/路径/状态/耗时。没有账号或计费系统；公开运营前需要自行加账号、配额/计费并把 `ACCESS_TOKEN` 设为强随机值，或改用每人自带 Key 的直连模式。附 `Dockerfile`。

## 验证结果

环境：Microsoft Edge 159（headless new 模式）、真实 DeepSeek API。

- `npm test`：**32 个单元测试全部通过**（DeepSeek 客户端解析/错误映射、缓存键与分批、后台 CORS/鉴权/限流/错误处理/日志脱敏等）。
- `npm run test:e2e`：**31 项端到端断言全部通过**，包括：
  - 深色页整页翻译 23/23 段；段落、标题、列表的译文与原文字体/字号/字重/行高/颜色完全一致，无边框、无背景、无额外 margin；
  - 悬浮球显示在右侧、可上下拖动不误触翻译、点击即一键翻译且状态随页面变化；
  - 原文保留；`pre/code` 与 flex 顶部栏未被翻译；新增段落自动补译；
  - 恢复原文清除干净；再次翻译命中 24 条缓存、0 次额外模型请求；
  - 划词卡片翻译、复制、Esc 关闭；
  - 维基百科回归夹具：Contents 侧边目录 30 项翻译；含行内公式的 18 段全部翻译，译文里克隆了 6 个行内 MathML 公式且无占位符残留；Transformer (deep learning) 页面此前漏译的 5 段（FFN、attention、图注等）全部翻译，行内公式随译文渲染，单独的 display 公式不翻译也不复制；
  - 原生字幕轨两条 cue 的双语字幕、cue 切换、关闭字幕功能后恢复原生字幕；
  - YouTube 风格 DOM 字幕的出现/变更/消失（等价夹具）；
  - 极简设置页真实连接测试；
  - 扩展 → 本地后台 → DeepSeek 真实打通；错误令牌被拒；
  - 未配置 Key 时不发请求、不留下半截译文。
- 产物截图：`docs/screenshots/`（深色页、字幕、最小设置页）；`docs/store-screenshots/` 为 1280×800 上架用图。
- 详细测试日志见 `tests/e2e/last-run.log`。
- 后台的未知 Origin 拒绝、后台 Key 错误映射、限流等由 `npm test` 的单元测试覆盖。

## 常用命令

```powershell
npm test                 # 单元测试，不需要网络/Key
npm run test:e2e         # Edge 真实 API 端到端，需要 backend/.env 的 DEEPSEEK_API_KEY
npm run backend          # 启动简易后台
npm run package          # 生成 dist/bilingual-lens-v1.2.0.zip 与 .sha256
```

`python scripts/make_icons.py` 仅用于重新生成现有图标；图标已经生成，不需要日常运行。`scripts/make_store_screenshots.py` 把现有截图裁成 1280×800。

## 目录

```
extension/                可直接加载的完整扩展（zip 内容）
  manifest.json           MV3；无 popup；action.onClicked = 一键翻译/恢复
  background/             DeepSeek 客户端、翻译引擎、IndexedDB 缓存、余额/用量统计、菜单/角标/设置入口
  content/               页面双语注入（极简样式）、划词、原生字幕与 YouTube 字幕适配
  options/                单卡片极简设置页
  shared/                 语言、默认设置
backend/                  可选零依赖 Node 代理
tests/                    unit + e2e + 静态夹具；fixtures 中的深色页是复刻视频布局的测试页
docs/                     隐私政策（md + 可托管 html）、截图、上架文案
dist/                     生成的上架 zip
```

## 上架前还需你做的 3 件事

1. 把 `docs/privacy-policy.html` 托管到公网 HTTPS 地址，填到 `docs/PRIVACY.md` 的联系方式，并作为隐私政策 URL 提交。
2. 用你的 Partner Center 账号上传 `dist/bilingual-lens-v1.2.0.zip`。商店文案/权限理由/素材要求见 `docs/STORE_LISTING.md`。
3. 确认你拥有所用图标的商标/字体权利，以及发布者名称、支持联系方式等商店必填项。（图标只是工作用图，后续可换，不必在功能验收前折腾。）

## 设计取舍

- **没有 popup 与 dashboard，仅一个小悬浮球**：点击工具栏图标或悬浮球直接切换翻译，角标/悬浮球小圆点只显示翻译中 / 完成 / 错误。悬浮球使用 Shadow DOM、可上下拖动，位置保存在本地。
- **维基百科修复（1.1.0）**：块级判定改为白名单；MathML 的 `display:math` 不再被当成块级元素，所以含公式的段落会作为整段普通文本翻译，不再跳过。`nav`/`footer` 不再整体跳过，左侧 Contents 目录可以翻译。
- **数学公式（1.2.0）**：抽取正文时把行内 `<math>` / MathJax / KaTeX 换成 `[[MATH_n]]` 占位符；模型必须在译文中保留占位符，渲染时把原公式节点克隆回译文，使它仍是数学公式。单独成行（display block）的公式从待翻译文本中剔除并保持 DOM 原貌。`PROMPT_VERSION` 升到 `blt-v2-math`，旧缓存自动失效。
- **悬浮球（1.1.0）**：固定在页面右侧，无需打开任何面板；点击翻译/恢复，拖动 ≥4px 只移动不切换。`@media print` 自动隐藏。没有额外开关，默认开启。
- **译文样式**：`content/content.css` 中 `[data-blt-translation="1"]` 只保留 `display:block` 与继承属性，其余全部清空或继承；译文直接是原段落 DOM 的最后一个子节点。
- **不展示模型输出为 HTML**：所有译文用 `textContent` 注入；标题、列表、加粗等原文结构保持不动。
- **缓存**：SHA-256(版本 + 提示词版本 + 目标语言 + 提供方/模型 + 原文) 存在 IndexedDB，上限 6000 条，超限淘汰最旧。
- **直连与后台**：直连默认从浏览器直发 `api.deepseek.com`；后台模式走 `/api/translate`，提供方返回统一的译文数组与 usage。
