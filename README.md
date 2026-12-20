<p align="center">
  <img src="src/app/favicon.ico" alt="deephpo" width="100" />
</p>

<h1 align="center">DeepHPO</h1>

## 项目简介
DeepHPO是一个基于大语言模型的临床表型 HPO术语提取的Web应用，旨在为用户提供便捷的HPO术语查询服务。

[在线使用](https://deephpo.biotools.space/)！在线版本部署于 Hugging Face，所用模型**不定时更换**。所有输入均可能记录在 Log 中公开，**无隐私保护**，建议私有部署。


**支持 Anthropic Messages API 格式的端点。可通过主页设置按钮配置自己的 API 服务。**

**HPO术语由大语言模型翻译，请仔细甄别**

## 工作原理

采用「LLM 预处理 + 本地检索 + LLM 精确匹配」的三阶段流程，无需将整张术语表塞入上下文：

1. **预处理**：LLM 从病历文本中提取患者当前存在的症状、既往病史与诊断，剔除否定症状与家族史，并可基于医学知识谨慎推断高度相关的核心症状。
2. **本地检索**：自建 HPO 搜索引擎（前缀索引 + 中文 bigram 索引 + 关键词索引）对每个症状词检索候选术语，并通过 `hpo_names.txt` 的字符 bigram 索引做同义词扩展，合并去重后取前 50 条候选；服务启动时自动预热索引。
3. **精确匹配**：将候选术语表（`HP:ID | 英文名 | 中文名 | 中文定义`）注入 LLM 上下文，由 LLM 在候选中选出最匹配的术语，按「高/中/低」给出置信度，并识别否定语义避免误匹配。

全流程以 SSE 流式返回阶段进度，前端实时展示。相较早期「整表注入」方案，上下文体积大幅缩减，仅传入候选术语。

你可以在[这里下载](https://github.com/pzweuj/DeepHPO/blob/main/public/hpo_terms_cn.json)由大语言模型翻译的词表。

## 主要功能
1. 输入患者临床信息，由大语言模型提取并匹配 HPO 术语（LLM 模式）
2. 本地表型搜索模式：直接基于本地索引检索，无需调用 LLM
3. 支持 Anthropic Messages API 格式的各种端点
4. 输入文本中匹配词高亮，悬停可查看对应的 HPO ID
5. 结果分页展示，支持列显隐与导出为 TSV
6. 网页设置按钮动态配置 API（保存在浏览器 localStorage，覆盖环境变量）

## 技术栈
- **框架**：Next.js 16 + React 19 + TypeScript (Node.js >= 22)
- **UI**：Tailwind CSS + TanStack Table
- **AI**：兼容 Anthropic Messages API 格式的各种大模型（自部署默认 `deepseek-v4-pro`）

## 快速开始

克隆项目

```bash
git clone https://github.com/pzweuj/DeepHPO.git
```


### 配置环境变量

**重要**: 必须创建环境变量文件才能使用LLM功能！

复制模板文件（推荐使用 `.env.local`，已被 gitignore）：

```bash
cp .env.local.self .env.local
```

编辑 `.env.local`，填入你的API配置：

```env
API_KEY=你的API密钥
API_URL=https://api.deepseek.com/anthropic
MODEL=deepseek-v4-pro

# 日志控制 (true=启用日志, false=禁用日志)
ENABLE_LOG=false

# 单次查询最大字符数（默认 4000）
MAX_QUERY_LENGTH=4000

# 每 IP 每分钟最大请求数（0=关闭，默认 20）
RATE_LIMIT_PER_MINUTE=20

# 允许自定义 API URL 指向私网地址（默认 false，防止 SSRF）
ALLOW_PRIVATE_API_URL=false
```

#### 支持的API

- 任何兼容 **Anthropic Messages API** 格式的端点

**动态配置**: 你也可以在网页设置按钮中动态输入API配置（保存在浏览器 localStorage，会覆盖环境变量）。

> 安全约定：一旦填写了自定义 `API URL`，就必须同时填写该端点的 `API Key`，服务端**不会**把环境变量里的密钥发给自定义地址；自定义地址指向内网/回环地址会被拒绝。


### 部署

```bash
npm install
npm run build
npm run start
```

如需诊断 API 配置：

```bash
npm run check-env
```

类型检查与单元测试：

```bash
npm run typecheck
npm run lint
npm test
```

### Docker 部署

项目自带 Dockerfile（基于本地代码构建，默认监听 7860 端口，适用于 Hugging Face Spaces）：

```bash
docker build -t deephpo .
docker run -p 7860:7860 --env-file .env.local deephpo
```

镜像以非 root 用户运行，并内置 `/api/config` 健康检查。

### 接口说明

`POST /api/query`（`Content-Type: application/json`）

```json
{ "type": "matcher", "q": "患者1天前出现头晕、视物旋转……" }
```

- `type`：`matcher`（LLM 两轮匹配，返回 SSE 流）或 `searcher`（纯本地检索，返回 JSON）
- `q`：临床文本，长度受 `MAX_QUERY_LENGTH` 限制
- 自定义模型端点可通过请求体 `apiUrl` / `apiKey` / `model`（或同名 `x-api-*` 请求头）传入

> 出于隐私考虑，接口只接受 POST，病历文本不会出现在 URL、访问日志或浏览器历史中；同时避免被跨站 GET 触发而消耗服务端额度。

## 安全与隐私

- **密钥**：服务端密钥只从环境变量读取，不会下发给浏览器；开启自定义端点时必须自带密钥。
- **SSRF 防护**：自定义 `API URL` 仅允许 http/https，拒绝指向 localhost、内网、链路本地与保留地址，并禁用上游 HTTP 重定向（确需指向内网服务时显式设置 `ALLOW_PRIVATE_API_URL=true`）。
- **限流**：`RATE_LIMIT_PER_MINUTE` 控制每 IP 每分钟请求数，防止服务端额度被刷。
- **日志**：`ENABLE_LOG=false` 时不输出任何日志（含错误日志）；开启时自动对密钥/认证头/URL 凭据脱敏且不记录原始病历文本与完整模型响应。
- **前端存储**：网页设置保存在浏览器 `localStorage`，共用设备请及时清除。

线上版本会记录输入内容，**无隐私保护**，涉及真实病历请务必私有部署。

## 引用与许可

应用数据库来源于[HPO obo文件](http://purl.obolibrary.org/obo/hp.obo)（版本 2026-06-06）。

了解更多请访问：[http://www.human-phenotype-ontology.org](http://www.human-phenotype-ontology.org)

Cite: [doi: 10.1093/nar/gkad1005](https://pmc.ncbi.nlm.nih.gov/articles/PMC10767975/)
