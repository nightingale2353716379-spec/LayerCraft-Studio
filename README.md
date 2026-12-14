<p align="center">
  <img src="static/img/logo.png" width="96" height="96" alt="LayerCraft Studio Logo" />
</p>

<h1 align="center">LayerCraft Studio</h1>
<p align="center">
  面向 Live2D / Spine / 4K-5K 动态壁纸的 AI 辅助精拆、PS 钢笔细拆、无损修图质检与特效序列帧工坊
</p>

---

## 为什么做 LayerCraft Studio？
市面上已有不少“单图全自动一键拆层”或“端到端直出视频”工具，但在 4K/5K 商用二次元动态壁纸与 Live2D 实战中，纯全自动工具往往止步于 **60~80 分**（边缘白边/绿溢色、人物纹理糊脸、假剥洋葱重叠纹理、缺少人工收尾闭环）。

**LayerCraft Studio 的核心定位**是补齐 **80 → 99 分的最后一公里生产闭环**：
- **人物走原像素锁死真剥洋葱 + 嵌套 PSD**：进 AE / Spine / Live2D 保持 100% 笔触与线条清晰度；
- **特效走 60fps 实时预览 + 透明序列帧导出**：蝴蝶扇翅、白羽飘落、掌心光团、丁达尔圣光一键导出 RGBA PNG 序列帧 ZIP / Alpha WebM；
- **全套 PS/SAI 级零遮挡工作台**：`PS布局` / `SAI布局` 一键切换、可自由拖拽调宽与一键收缩侧栏、5K 极速 ROI 钢笔（抠后自动无缝补洞）、魔棒、画笔、仿制图章补图、橡皮、原画刷回、局部模糊、非破坏调色、全工具 `Ctrl+Z` / `Ctrl+Y` 撤销栈。

---

## 独立运行（无需任何第三方 AI 客户端）

### Windows（一键双击）
直接双击 **`start_studio.bat`**，脚本会自动建好虚拟环境、装好依赖并打开浏览器 `http://127.0.0.1:39590/`。

### macOS / Linux
```bash
chmod +x start_studio.sh
./start_studio.sh
```

---

## AI API 兼容说明（完全支持自带 Key）
点击「设置 → API」或「⚡ 开始拆层」即可填入你自己的 Key（本地落盘自动加密存储在 `user_settings.json`，绝不上传至任何第三方服务器）：
1. **Google Gemini 原生协议**：填官方 Key 或中转站地址（自动补全 `/v1beta`），支持 `gemini-2.5-flash-image-preview` 等图像输出模型；
2. **OpenAI 兼容协议（含 OneAPI / NewAPI / OpenRouter 中转）**：自动识别 `/v1/images/edits`（兼容 `gpt-image-1`）与中转站 `/v1/chat/completions`（支持通过 OpenAI 协议调用 Gemini/NanoBanana 图像模型）；
3. **零 API Key 离线模式**：不填任何 Key 也能独立使用 PS 钢笔自动补洞细拆、魔棒、全套修图/调色、PSD 往返编辑、全套质检神器与特效序列帧导出。

---

## 常用快捷键
- `H` 抓手 · `T` 自由移动 · `P` PS 钢笔（`Alt+点锚点` 断手柄） · `W` 魔棒
- `N` 画笔 · `S` 仿制图章补图（`Alt+点击` 设源点） · `E` 橡皮 · `R` 原画刷回 · `U` 模糊 · `I` 吸管 · `C` 调色
- `[` / `]` 实时调画笔大小 · `Ctrl+Z` / `Ctrl+Y` 全工具撤销重做 · `G` 三底盲审快闪 · `Space` 速览原画
