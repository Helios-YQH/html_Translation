# 海盐翻译 · 商店资料

## 扩展信息

- **名称** 海盐翻译
- **英文名称** Sea Salt Translate
- **分类** 效率工具
- **版本** 1.4.3
- **安装包** `dist/sea-salt-translate-v1.4.3.zip`

## 商店描述

> 海盐翻译可翻译网页、划词、悬停文本和视频已有字幕。它自动识别源语言，你可以选择简体中文、繁體中文、英语、日语、韩语、法语、德语、西班牙语、俄语或葡萄牙语作为目标语言。
>
> 网页译文支持双语对照、仅译文和智能处理。可设置按网站或源语言自动翻译，也可自定义翻译与补译快捷键。
>
> 使用前请填写自己的 DeepSeek API Key，或配置自建后台。待翻译文本会发送给所选服务，以生成译文。

## Single purpose description

Sea Salt Translate translates text people read on websites, including page content, selected text, and existing video captions. It detects the source language and displays the translation in the selected target language.

## Permission justification

- **`storage`** Saves preferences, translation rules, and service credentials in the browser.
- **`activeTab`** Lets the extension act on the current tab when the user opens the toolbar popup to translate or restore the page.
- **`scripting`** Loads the bundled translation script and styles on eligible tabs where they are missing.
- **`contextMenus`** Provides right-click commands to translate selected text, translate or restore the page, and open settings.
- **Host access** Access to HTTP and HTTPS pages lets the extension display translations on websites, including eligible embedded frames. Access to `https://api.deepseek.com/*` lets it request translations in direct mode.

## 提交材料

| 素材 | 文件 | 尺寸 |
|---|---|---|
| Logo | [store-logo-300.png](store-logo-300.png) | 300 × 300 |
| 小宣传图 | [store-tile-440x280.png](store-tile-440x280.png) | 440 × 280 |
| 网页翻译 | [01-webpage-1280x800.png](store-screenshots/01-webpage-1280x800.png) | 1280 × 800 |
| 字幕翻译 | [02-subtitles-1280x800.png](store-screenshots/02-subtitles-1280x800.png) | 1280 × 800 |
| 扩展设置 | [03-setup-1280x800.png](store-screenshots/03-setup-1280x800.png) | 1280 × 800 |

将 [隐私政策](privacy-policy.html) 托管到公开的 HTTPS 地址，并在商店表单中填写政策链接和支持渠道。数据披露应包含发送给翻译服务的网站内容。
