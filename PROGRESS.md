# 进度记录（2026-12-27，本轮已完成）

当前扩展版本：**1.4.1**，代码位于 `extension/`。

## 追加修复（1.4.1）：163 邮箱列表含英文的邮件消失

- 原因：163/126/yeah 网页邮箱的邮件列表是固定行高的虚拟列表（行元素带 `sign="letter"`）；智能处理把较长英文主题当作长文本翻译后，在行内追加了译文 span，改变行高/布局，虚拟列表的定位计算被打乱，英文行就消失/错位了。中文主题被“原文是中文不翻译”跳过，所以只有中文行留下。
- 修复：`extension/content/content.js` 新增 `NETEASE_MAIL_HOST` 与 `isProtectedVirtualListText()`；在网易邮箱域名下，跳过整页翻译对 `[sign="letter"]` 行内文本的处理，邮件正文 iframe 不受影响。
- 已验证：本地夹具在 `mail.163.com` 域名（host resolver 映射）下，`[sign="letter"]` 行内 0 个译文、行外段落正常翻译；同样夹具在普通域名下仍正常翻译（确认没有误伤其他网站）。
- 通过 CUA 在用户真实 Edge 中验证：重新加载扩展到 1.4.1 → 刷新 163 收件箱 → 点悬浮球翻译；GitHub / Yi Hou / OpenAI 等英文行仍全部在列表中，没有消失；点第二次恢复原文，FAB 回到“翻译当前页面”，列表保持完整。
- 版本升到 1.4.1（manifest）。

## 本轮（用户 12-27 反馈）已完成并验证

1. popup 快捷设置中删除了「翻译服务」一行（设置页高级里的连接方式仍保留）。
2. 「翻译 / 恢复当前页」「补译当前页面」两行移入「快捷设置」卡片；不再使用 `edge://extensions/shortcuts`。
   - 新增 `extension/shared/shortcuts.js`（快捷键数据模型、默认值、格式化、校验、比较）。
   - 新增 `extension/shared/shortcut-recorder.js`（弹窗/设置页的按键录制器：点击按钮后直接按键）。
   - 支持 Ctrl/Alt/Win + 字母（也带 Shift）；支持双击/三击修饰键（Ctrl / Alt / Shift / Win）。
   - Esc 取消录制，Backspace/Delete 清除（存 `null`），重复绑定会被拒绝。
   - 已从 manifest 移除 `commands`，并从 service worker 移除 `chrome.commands.onCommand` 监听，避免旧快捷键双触发。
   - 默认快捷键仍为 Alt+Shift+T（切换翻译）和 Alt+Shift+R（补译）。
3. 中文跳过：目标语言是中文（`zh*`）时，文本块汉字占字母数 ≥50% 则跳过翻译；英文段落照常翻译。截图里中文邮箱界面不再被重复翻译。
4. iframe 支持：
   - manifest content_scripts 改为 `all_frames: true` + `match_origin_as_fallback: true`。
   - iframe 内只翻译，不创建悬浮球/字幕/进度上报；子帧消息不回应，顶层帧负责状态。
   - FAB 点击和快捷键改为通过 background 广播到所有帧；`resolveActiveTab` 区分扩展页面发送者（用 active tab）和内容脚本发送者（用 sender.tab）。
   - 右键划词翻译按 `info.frameId` 定向到具体帧；发送失败时会按 frameId 注入。
5. 智能处理新判定：设置 `smartWordCount`（默认 3）和 `smartWordLength`（默认 10）。
   - 规则：文本单词数 ≤ N，且每个单词字符数 < M，才判定为短文本。
   - 设置页显示两个数字输入：`smart-word-count`、`smart-word-length`；旧 `smartThreshold` 已移除。
   - 短文本处理方式仍由 `smartShortMode`（original / translate）控制。
6. 修复 `resolveActiveTab` 的一个 bug：扩展页面作为普通 tab 发消息时 `sender.tab` 是扩展页自己，原来会误用；现在检查 `sender.url` 是否 chrome-extension://。

## 已验证（本轮修改后，真实 unpacked 扩展 + 无头 Edge + 本地 mock 后端）

- 中文段落/中文为主的混合段落跳过；英文段落正常翻译。
- 智能处理：3 个短单词的文本被判短；4 个单词不算短；13 字符单词在阈值 10 下不算短，改 threshold 后判短；阈值修改生效。
- 仅译文模式隐藏原 DOM 并正常恢复。
- iframe：同源 iframe 和 srcdoc iframe 都翻译；子 iframe 没有悬浮球；恢复时所有帧清干净。
- 自定义快捷键实际按键测试：Ctrl+Alt+Y 触发翻译/恢复；双击 Ctrl 切换；三击 Ctrl 触发补译 toast。
- 弹窗 UI：无「翻译服务」行；两个快捷键按钮在快捷设置中；录制 Ctrl+Alt+Y 成功；录制双击/三击 Ctrl 成功；Backspace 清除成功；Esc 取消；重复绑定提示冲突。弹窗和设置页无运行时异常。
- `node --check` 全扩展 JS 通过；manifest JSON 通过；`node --test tests/unit/*.test.mjs` 32 个全通过（改动早期跑的，之后只改了 background 一小处 + shortcuts 校验放宽）。

## 收尾（已于重启后完成）

- 双击/三击已扩展到**任意键**：`shortcut-recorder.js` 对无 Ctrl/Alt/Meta 的普通键按 `event.code || event.key` 做连按计数；`content.js` 的 `onShortcutKeyDown` 同步支持普通键 tap 匹配；`content.js` 的 `normalizeOneShortcut` 也放宽为任意 key。
- 弹窗和设置页提示文案已更新为“Ctrl / Alt + 字母，或连按两次 / 三次任意键（输入框打字时不触发）”。
- 重新跑过测试：录制双击 J、三击 Space、Ctrl+Alt+Y 组合均成功；真实键盘事件下双击 J 可切换翻译、三击 Space 可触发补译 toast、输入框内双击 J 不触发；无运行时异常。
- 仓库的 `README.md`、`tests/e2e` 等仍是旧版（1.2.0 时代）描述，本轮没有同步更新。
- 清理状态：测试用无头 Edge 进程、临时 profile 和 `%TEMP%/blt-test3` 已删除；用户自己的 Edge 未被关闭。未在仓库内留下 API Key。
