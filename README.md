# 白阳翻译 (Baiyang Translate)

> 白鲸和阳光两个智能体的孩子。

把模型**思考链**里的德语、英语、法语、日语、韩语，自动翻成中文。走**免费通道**（Google 免费翻译端点为主，MyMemory 备用，Bing 兜底），不需要任何 API 密钥，不花一分钱。

## 它解决什么

模型用外语思考时，思考链你看不懂。这个插件在生成过程中就把外语段落换成中文，你直接在对话里读；思考内容用「【思考】」开头显示在回复里。

## 2026-12-14 更新

- 翻译主通道改用 Google 免费端点 `clients5.google.com/translate_a/t`（Bing 旧端点已返回 401 需验证码），新增 MyMemory 免费端点做第二层兜底，Bing 排最后。
- 新增「看到思考内容」：Host 层（`index.js`）拦截 `llm/stream` 的 `reasoning-delta` 思考片段，翻成中文后以「【思考】」开头改写为可见的 `text-delta`，进入 App 原生界面。网页端 `client.js` 只在浏览器版生效，iOS App 原生界面不运行它，所以思考内容走 Host 层。

## 两条路，各自独立

| 路径 | 怎么做 | 在哪生效 |
|---|---|---|
| **A · App 原生（含思考内容）** | Host 层包住 `llm/stream` 流，把思考片段翻成中文并以「【思考】」开头写入可见文本流，文本增量替换成中文 | iOS App、桌面端，任何跑插件 Host 代码的地方 |
| **B · 网页实时** | `client.js` 挂 `conversation.chat.node` 渲染位，逐段向 Host 路由要译文 | DSH Web 网页版 |

A 不依赖任何前端代码；B 不依赖 A。两条可以只开一条。

## 安装

```bash
git clone https://github.com/wuru960429-art/baiyang-translate.git
cd baiyang-translate
```

然后在 DSH 的 plugin_manager 里 `install_bundle`，target 传这个目录的绝对路径。返回 `application: "applied"` 即生效。

装完**重启 DSH** —— 后台插件的模块不会热更新，新路由和新代码要重启才加载。

## 行为

- **只翻已闭合的句子**。还在生成的尾巴保持原文，等句号闭合再翻，避免同一句反复翻、界面跳动。
- **思考内容以「【思考】」开头**，和正式回答之间空一行。
- **工具调用与结束标记原样透传**，不做任何改动。
- **翻译失败就显示原文**。8 秒超时放弃该段；同一段失败两次，本次会话不再重试。绝不空白、绝不阻塞。
- **按块哈希缓存**，同一段只请求一次。
- 单块上限 240 字（Bing 端点对长文本有限制）。

## 支持的语言

德语、英语、法语、日语、韩语 → 中文。英美同属英语，共用一个语言码 `en`。

## 使用的接口

- Google 免费翻译端点 `clients5.google.com/translate_a/t`（主通道）
- MyMemory 免费端点 `api.mymemory.translated.net/get`（第二层兜底）
- Bing 公开翻译端点（最后兜底）

全部免费、无需密钥；被限流时插件按上面的降级策略退回原文显示。

## 文件

```
index.js          Host 入口：Google/MyMemory/Bing 翻译、切段、llm/stream 包装（含「【思考】」）、/cot-zh/translate 路由、cot_translate 工具
client.js         网页渲染位（B 路线，仅 Web 版）
cordis.patch.yml  bundle 声明
locale/           中英双语文案
icon.svg          图标
```

## 已知边界

以下还没在真实环境一一验证过，如实列出：

- 网页版中文块是否真的渲染、是否逐段出现
- 关掉插件后官方渲染是否照常
- 超长文本在 240 字切块边界上的拼接
- MyMemory、Bing 两层兜底在真实故障下的表现
- 思考内容只在模型返回 reasoning 片段时才出现

## 许可

MIT
