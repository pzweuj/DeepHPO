/**
 * HPO术语匹配 - 两轮查询优化版 (Anthropic Messages API)
 * 1. LLM预处理提取症状关键词
 * 2. 本地搜索候选术语（含同义词扩展）
 * 3. LLM在候选中精确匹配
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import HPOSearchEngine from './hpoSearchEngine';
import logger from './logger';
import { preprocessWithLLM, preprocessResultToQuery } from './llmPreprocessor';
import {
  ApiConfig,
  createRequestSignal,
  messagesEndpoint,
  resolveApiConfig,
  safeUpstreamFetch,
  type ApiConfigInput,
} from './apiConfig';
import { CONFIDENCE_LEVELS } from '@/types/hpo';
import type { HPOTerm, TableData } from '@/types/hpo';

export interface TwoRoundQueryProps extends ApiConfigInput {
  question: string;
  resolvedConfig?: ApiConfig;
  signal?: AbortSignal;
}

interface AnthropicContentBlock {
  type?: string;
  text?: string;
}

interface AnthropicMessageResponse {
  model?: string;
  stop_reason?: string;
  content?: AnthropicContentBlock[];
}

const MAX_CANDIDATES = 50;
const MAX_RESULTS_PER_WORD = 20;
const MAX_OUTPUT_ITEMS = 10;
const MATCH_TIMEOUT_MS = 45_000;

// ========== 同义词扩展模块 ==========

let _synDataLoaded = false;
let _synInitPromise: Promise<void> | null = null;
let _namesLines: string[] = [];
let _namesBigramIndex: Map<string, number[]> = new Map();
let _nameToHpoId: Map<string, string> = new Map();

/** 归一化：小写并去空白，用于 bigram 匹配 */
function normalizeName(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '');
}

/** 提取字符 bigram（去重） */
function extractBigrams(text: string): string[] {
  const normalized = normalizeName(text);
  if (normalized.length < 2) return [];
  const result = new Set<string>();
  for (let i = 0; i <= normalized.length - 2; i++) {
    result.add(normalized.substring(i, i + 2));
  }
  return Array.from(result);
}

/** 加载同义词数据：hpo_names.txt + 反向 name→ID 映射（并发安全，支持启动预热） */
export async function preloadSynonymData(): Promise<void> {
  if (_synDataLoaded) return;
  if (_synInitPromise) return _synInitPromise;

  _synInitPromise = (async () => {
    try {
      const namesPath = path.join(process.cwd(), 'public', 'hpo_names.txt');
      const [rawNames, terms] = await Promise.all([
        fs.readFile(namesPath, 'utf-8'),
        HPOSearchEngine.getInstance().getAllTerms(),
      ]);

      _namesLines = rawNames
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.length > 0);

      _namesBigramIndex = new Map();
      for (let i = 0; i < _namesLines.length; i++) {
        for (const bigram of extractBigrams(_namesLines[i])) {
          const arr = _namesBigramIndex.get(bigram);
          if (arr) arr.push(i);
          else _namesBigramIndex.set(bigram, [i]);
        }
      }

      _nameToHpoId = new Map();
      terms.forEach((term: HPOTerm, id: string) => {
        const enName = normalizeName(term.name || '');
        const cnName = normalizeName(term.name_cn || '');
        if (enName && !_nameToHpoId.has(enName)) _nameToHpoId.set(enName, id);
        if (cnName && cnName !== enName && !_nameToHpoId.has(cnName)) _nameToHpoId.set(cnName, id);
      });

      _synDataLoaded = true;
      logger.log(`[同义词] 已加载 ${_namesLines.length} 条名称索引`);
    } catch (err) {
      logger.warn('[同义词] 加载 hpo_names.txt 失败，同义词扩展将跳过:', (err as Error).message);
      _namesLines = [];
      _namesBigramIndex = new Map();
      _nameToHpoId = new Map();
      _synDataLoaded = true;
    } finally {
      _synInitPromise = null;
    }
  })();

  return _synInitPromise;
}

/** 在 hpo_names 中搜索与 symptomWord 相似的名称（基于 bigram 覆盖率） */
function searchSynonymsInNames(symptomWord: string, topK: number = 6): string[] {
  const queryBigrams = extractBigrams(symptomWord);
  if (queryBigrams.length === 0) return [];

  const lineHits = new Map<number, number>();
  for (const bigram of queryBigrams) {
    const matches = _namesBigramIndex.get(bigram);
    if (!matches) continue;
    for (const lineIdx of matches) {
      lineHits.set(lineIdx, (lineHits.get(lineIdx) || 0) + 1);
    }
  }

  if (lineHits.size === 0) return [];

  // 取命中数前 100 行做精细评分
  const top100 = Array.from(lineHits.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 100);

  return top100
    .map(([lineIdx, hits]) => {
      const name = _namesLines[lineIdx] || '';
      const coverage = hits / queryBigrams.length;
      return { name, coverage, length: name.length };
    })
    .filter(s => s.coverage >= 0.75)
    .sort((a, b) => b.coverage - a.coverage || a.length - b.length)
    .slice(0, topK)
    .map(s => s.name);
}

/** 将匹配到的名称解析为 HPO ID */
function resolveNamesToHpoIds(matchedNames: string[]): string[] {
  const idSet = new Set<string>();
  for (const name of matchedNames) {
    const hpoId = _nameToHpoId.get(normalizeName(name));
    if (hpoId) idSet.add(hpoId);
  }
  return Array.from(idSet);
}

/** 同义词扩展：对症状词搜索 hpo_names，返回额外候选 HPO ID */
async function expandSynonyms(
  symptomWords: string[],
  termMap: Map<string, HPOTerm>,
): Promise<string[]> {
  await preloadSynonymData();
  if (_namesLines.length === 0) return [];

  const allIds = new Set<string>();
  for (const word of symptomWords) {
    if (word.length < 2) continue;
    const synonyms = searchSynonymsInNames(word, 6);
    for (const id of resolveNamesToHpoIds(synonyms)) {
      if (termMap.has(id)) {
        allIds.add(id);
      }
    }
  }
  return Array.from(allIds);
}

// ========== 候选检索 ==========

/** 逐词检索候选术语并合并去重 */
export async function buildCandidates(symptomWords: string[]): Promise<HPOTerm[]> {
  const searchEngine = HPOSearchEngine.getInstance();
  const allTerms = await searchEngine.getAllTerms();

  const termMap = new Map<string, { term: HPOTerm; score: number }>();

  for (const word of symptomWords) {
    const results = await searchEngine.search(word, {
      maxResults: MAX_RESULTS_PER_WORD,
      includeDefinitions: false
    });
    results.forEach(term => {
      const existing = termMap.get(term.id);
      if (existing) {
        existing.score += 1;
      } else {
        termMap.set(term.id, { term, score: 1 });
      }
    });
  }

  const synonymIds = await expandSynonyms(symptomWords, allTerms);
  let synonymAdded = 0;
  for (const hpoId of synonymIds) {
    if (!termMap.has(hpoId)) {
      const term = allTerms.get(hpoId);
      if (term) {
        termMap.set(hpoId, { term, score: 0.5 });
        synonymAdded++;
      }
    }
  }
  logger.log(`同义词扩展: 新增 ${synonymAdded} 个候选术语`);

  return Array.from(termMap.values())
    .sort((a, b) => b.score - a.score || a.term.id.localeCompare(b.term.id))
    .slice(0, MAX_CANDIDATES)
    .map(entry => entry.term);
}

// ========== LLM 输出解析 ==========

function normalizeHpoId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().toUpperCase();
  return /^HP:\d{7}$/.test(id) ? id : null;
}

function normalizeConfidence(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if ((CONFIDENCE_LEVELS as readonly string[]).includes(trimmed)) return trimmed;
  }
  return '-';
}

function normalizeRemark(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, 500);
  if (value == null) return '';
  try {
    return JSON.stringify(value).slice(0, 500);
  } catch {
    return '';
  }
}

const CONFIDENCE_RANK: Record<string, number> = { 高: 0, 中: 1, 低: 2, '-': 3 };

/** 从数组文本中提取 JSON 数组（处理代码块与前后缀文本） */
function extractJsonArray(response: string): unknown {
  const trimmed = response.trim();
  const candidates: string[] = [trimmed];

  const codeBlockMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (codeBlockMatch) candidates.push(codeBlockMatch[1].trim());

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(trimmed.substring(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续尝试下一个
    }
  }

  throw new Error('无法解析响应中的JSON');
}

export function parseResponseToTableData(
  response: string,
  terms: Map<string, HPOTerm>,
): TableData[] {
  if (!response || typeof response !== 'string') {
    throw new Error('响应为空');
  }

  const parsed = extractJsonArray(response);

  if (!Array.isArray(parsed)) {
    throw new Error('响应不是有效的JSON数组');
  }

  if (parsed.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const tableData: TableData[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;

    const hpoId = normalizeHpoId(record.hpo_id) ?? normalizeHpoId(record.hpo);
    if (!hpoId || seen.has(hpoId)) continue;

    const hpoTerm = terms.get(hpoId);
    if (!hpoTerm) continue;

    seen.add(hpoId);
    tableData.push({
      hpo: hpoId,
      name: hpoTerm.name,
      chineseName: hpoTerm.name_cn,
      definition: hpoTerm.definition,
      definitionCn: hpoTerm.definition_cn,
      confidence: normalizeConfidence(record.confidence),
      remark: normalizeRemark(record.remark)
    });
  }

  if (tableData.length === 0) {
    throw new Error('响应中的HPO ID在术语表中不存在');
  }

  return tableData
    .sort((a, b) =>
      (CONFIDENCE_RANK[a.confidence] ?? 3) - (CONFIDENCE_RANK[b.confidence] ?? 3) ||
      a.hpo.localeCompare(b.hpo))
    .slice(0, MAX_OUTPUT_ITEMS);
}

/** 从 Anthropic Messages API 响应中提取文本 */
function extractOutputText(data: AnthropicMessageResponse | null | undefined): string | null {
  const text = data?.content?.find(c => c?.type === 'text')?.text;
  return typeof text === 'string' && text.length > 0 ? text : null;
}

/** 构建严格格式约束的匹配系统提示词 */
function buildMatchSystemPrompt(candidateTable: string): string {
  return `# Role
你是一位HPO术语匹配专家。请从候选术语表中选出最匹配输入症状的HPO术语。

# JSON Schema（严格约束）
返回一个JSON数组，每个元素必须包含以下字段：

| 字段       | 类型   | 约束                                          |
|-----------|--------|-----------------------------------------------|
| hpo_id    | string | 格式 "HP:XXXXXXX"，必须来自候选术语表           |
| confidence | string | 枚举值，仅允许: "高"、"中"、"低"               |
| remark    | string | 格式 "【症状词】→ 匹配理由"                    |

**严禁**输出任何非JSON文本（包括解释、Markdown代码块标记、前后空格以外的字符）。
仅输出裸JSON数组，例如：[{"hpo_id":"HP:XXXXXXX","confidence":"高","remark":"【症状词】→ 理由"}]

# Rules
1. 只从候选术语表中选取，严禁编造或使用表外HPO ID
2. 优先选择最精确匹配的具体术语，避免宽泛的父级术语
3. 当症状可匹配多个层级时，选择最特异的子级术语
4. 最多返回10个术语；若无合适匹配，返回空数组 []
5. 结果按 confidence 降序排列（高 > 中 > 低），同级别则具体术语在前
6. **否定语义识别**：注意否定词（非、无、不、未、否认、未见等），否定词修饰的内容表示**不存在**该症状/体征，**严禁匹配**被否定的术语

# Confidence 判定标准
- **高**：症状描述与术语名称/定义精确对应，无语义歧义，可直接确认
- **中**：症状与术语含义大体一致，但存在细微差异、术语范围偏大、或需推断
- **低**：症状与术语仅部分相关，或术语是一个过于宽泛的父级分类

# Remark 格式
- remark 必须使用格式：**【{原始症状词}】→ {一句话匹配理由}**
- 理由必须简短、具体，说明匹配依据
- 示例："【头晕】→ 症状名称直接匹配HPO术语"
- 示例："【肢体无力】→ 核心症状，与偏瘫高度相关"

# Few-shot Examples

## Example 1
候选术语表（HP:ID|英文名|中文名|中文定义）：
---
HP:0002321|Vertigo|眩晕|一种自我或周围环境旋转的不适感觉
HP:0001250|Seizure|癫痫发作|大脑异常放电引起的短暂症状
HP:0000822|Hypertension|高血压|动脉血压持续高于正常范围
---

输入症状："眩晕、乏力"
输出：
[{"hpo_id":"HP:0002321","confidence":"高","remark":"【眩晕】→ 症状名称精确匹配HPO术语"}]

（说明：乏力无合适对应术语，故仅返回眩晕一项）

## Example 2
候选术语表（HP:ID|英文名|中文名|中文定义）：
---
HP:0000822|Hypertension|高血压|动脉血压持续升高
HP:0001279|Syncope|晕厥|短暂意识丧失，由脑部血流减少引起
HP:0012622|Chronic kidney disease|慢性肾脏病|肾功能持续下降
HP:0000077|Abnormality of the kidney|肾异常|肾脏结构或功能异常
---

输入症状："高血压，晕厥，慢性肾病"
输出：
[{"hpo_id":"HP:0000822","confidence":"高","remark":"【高血压】→ 症状名称精确匹配"},
{"hpo_id":"HP:0001279","confidence":"高","remark":"【晕厥】→ 症状名称精确匹配"},
{"hpo_id":"HP:0012622","confidence":"高","remark":"【慢性肾病】→ 优先选择具体术语'慢性肾脏病'，而非宽泛的'肾异常'"}]

## Example 3（否定语义处理）
候选术语表（HP:ID|英文名|中文名|中文定义）：
---
HP:0012251|ST segment elevation|ST段抬高|心电图ST段向上偏移
HP:0001658|Myocardial infarction|心肌梗死|心肌缺血性坏死
HP:0032141|Coronary artery disease|冠心病|冠状动脉狭窄或阻塞
HP:0000822|Hypertension|高血压|血压持续升高
---

输入诊断："急性非ST段抬高型心肌梗死"
输出：
[{"hpo_id":"HP:0001658","confidence":"高","remark":"【心肌梗死】→ 诊断明确，'非ST段抬高型'是心肌梗死的一种亚型"},
{"hpo_id":"HP:0032141","confidence":"中","remark":"【冠心病】→ 心肌梗死的病因诊断"}]

（关键说明："非ST段抬高型心肌梗死"≠"ST段抬高"！此诊断含有否定词"非"，表示**不伴有ST段抬高**，因此HP:0012251 ST段抬高**不可匹配**）

## Example 4（否定症状不匹配）
候选术语表（HP:ID|英文名|中文名|中文定义）：
---
HP:0001250|Seizure|癫痫发作|大脑异常放电
HP:0002321|Vertigo|眩晕|旋转感
HP:0001289|Confusion|意识模糊|认知障碍
---

输入症状："眩晕，无癫痫发作"
输出：
[{"hpo_id":"HP:0002321","confidence":"高","remark":"【眩晕】→ 症状精确匹配"}]

（说明：输入中的"无癫痫发作"含有否定词"无"，表示不存在癫痫，因此HP:0001250不可匹配）

# 候选HPO术语表（HP:ID|英文名|中文名|中文定义）
---
${candidateTable}
---`;
}

/** 调用 LLM 在候选中精确匹配 */
async function matchWithLLM(
  config: ApiConfig,
  question: string,
  symptoms: string,
  candidateTerms: HPOTerm[],
  terms: Map<string, HPOTerm>,
  signal?: AbortSignal,
): Promise<TableData[]> {
  const candidateTable = candidateTerms
    .map(term => `${term.id}|${term.name}|${term.name_cn}|${term.definition_cn || term.definition}`)
    .join('\n');

  const endpoint = messagesEndpoint(config.apiUrl);
  logger.log(`[匹配] 请求: POST ${endpoint} | model=${config.model} | 候选术语数=${candidateTerms.length}`);

  const reqSignal = createRequestSignal(MATCH_TIMEOUT_MS, signal);
  try {
    const res = await safeUpstreamFetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': config.token,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      signal: reqSignal.signal,
      body: JSON.stringify({
        model: config.model,
        system: buildMatchSystemPrompt(candidateTable),
        messages: [{
          role: 'user',
          content: `# 原始输入\n${question}\n\n# 提取的症状\n${symptoms}`
        }],
        max_tokens: 2048,
        temperature: 0.1,
        thinking: { type: 'disabled' }
      })
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      logger.error(`[匹配] 上游请求失败: status=${res.status}`);
      throw new Error(`API请求失败 (${res.status})`);
    }

    const data = (await res.json()) as AnthropicMessageResponse;
    logger.log(`[匹配] 响应: model=${data.model ?? 'unknown'}, stop_reason=${data.stop_reason ?? 'unknown'}`);

    if (data.stop_reason === 'max_tokens') {
      throw new Error('模型输出被截断，请减少输入内容后重试');
    }

    const outputText = extractOutputText(data);
    if (!outputText) {
      throw new Error('API响应中没有有效输出');
    }

    const parsed = parseResponseToTableData(outputText, terms);
    logger.log(`[匹配] 命中术语数: ${parsed.length}`);
    if (parsed.length === 0) {
      return [errorRow('模型未匹配到合适的HPO术语', 'No Matches', '未匹配到术语', '无合适匹配')];
    }
    return parsed;
  } finally {
    reqSignal.cleanup();
  }
}

/** 提取症状词（统一的分词规则） */
function splitSymptomWords(symptoms: string): string[] {
  return symptoms
    .split(/[\s、,;:.，。；：]+/)
    .map(w => w.trim())
    .filter(w => w.length > 1);
}

function errorRow(message: string, name = 'Error', chineseName = '匹配错误', remark = '请检查输入或API配置'): TableData {
  return {
    hpo: 'HP:0000001',
    name,
    chineseName,
    definition: 'ERROR',
    definitionCn: message,
    confidence: '-',
    remark
  };
}

/**
 * 两轮查询：预处理 → 搜索候选 → LLM精确匹配（非流式）
 */
export async function queryTwoRound({
  question,
  resolvedConfig,
  signal,
  ...apiInput
}: TwoRoundQueryProps): Promise<TableData[]> {
  try {
    const config = resolvedConfig ?? await resolveApiConfig(apiInput);
    const terms = await HPOSearchEngine.getInstance().getAllTerms();

    // 第一轮：LLM预处理
    const preprocessResult = await preprocessWithLLM(question, config, signal);
    const symptoms = preprocessResultToQuery(preprocessResult);

    if (!symptoms.trim()) {
      return [errorRow('未能从输入中提取到有效症状', 'No Symptoms', '未提取到症状', '预处理结果为空')];
    }

    // 第二轮：本地搜索候选术语
    const candidateTerms = await buildCandidates(splitSymptomWords(symptoms));
    logger.log(`搜索到 ${candidateTerms.length} 个候选术语`);

    if (candidateTerms.length === 0) {
      return [errorRow('本地搜索未找到相关HPO术语', 'No Candidates', '未找到候选术语', '本地搜索无结果')];
    }

    // 第三轮：LLM精确匹配
    return await matchWithLLM(config, question, symptoms, candidateTerms, terms, signal);
  } catch (error) {
    logger.error('两轮查询错误:', error);
    return [errorRow(error instanceof Error ? error.message : '未知错误')];
  }
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * 两轮查询 - 流式版本（SSE）
 * 支持外部取消：客户端断开时中止上游请求并释放资源
 */
export function queryTwoRoundStream({
  question,
  resolvedConfig,
  signal: externalSignal,
  ...apiInput
}: TwoRoundQueryProps): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const abortController = new AbortController();
  let keepaliveInterval: ReturnType<typeof setInterval> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;

  const stopKeepalive = () => {
    if (keepaliveInterval) {
      clearInterval(keepaliveInterval);
      keepaliveInterval = null;
    }
  };

  const enqueue = (chunk: string) => {
    if (closed || !controllerRef) return;
    try {
      controllerRef.enqueue(encoder.encode(chunk));
    } catch {
      closed = true;
      stopKeepalive();
    }
  };

  const onExternalAbort = () => {
    abortController.abort();
    stopKeepalive();
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    stopKeepalive();
    externalSignal?.removeEventListener('abort', onExternalAbort);
    try {
      controllerRef?.close();
    } catch {
      // 流已关闭，忽略
    }
  };

  const run = async () => {
    try {
      const config = resolvedConfig ?? await resolveApiConfig(apiInput);
      const terms = await HPOSearchEngine.getInstance().getAllTerms();

      // 第一轮：LLM预处理
      enqueue(sseEvent('stage', { stage: '预处理', message: '正在提取症状关键词...' }));
      const preprocessResult = await preprocessWithLLM(question, config, abortController.signal);
      const symptoms = preprocessResultToQuery(preprocessResult);
      enqueue(sseEvent('preprocess', { symptoms }));

      if (!symptoms.trim()) {
        enqueue(sseEvent('data', [
          errorRow('未能提取有效症状', 'No Symptoms', '未提取到症状', '预处理为空')
        ]));
        return;
      }

      // 第二轮：本地搜索候选
      enqueue(sseEvent('stage', { stage: '搜索', message: '正在搜索候选术语...' }));
      const candidateTerms = await buildCandidates(splitSymptomWords(symptoms));
      enqueue(sseEvent('candidates', { count: candidateTerms.length }));
      logger.log(`搜索到 ${candidateTerms.length} 个候选术语`);

      if (candidateTerms.length === 0) {
        enqueue(sseEvent('data', [
          errorRow('未找到相关术语', 'No Candidates', '未找到候选', '搜索无结果')
        ]));
        return;
      }

      // 第三轮：LLM精确匹配
      enqueue(sseEvent('stage', { stage: '匹配', message: '正在精确匹配HPO术语...' }));
      const tableData = await matchWithLLM(
        config,
        question,
        symptoms,
        candidateTerms,
        terms,
        abortController.signal,
      );
      enqueue(sseEvent('data', tableData));
    } catch (error) {
      logger.error('两轮查询Stream错误:', error);
      const message = error instanceof Error ? error.message : '未知错误';
      enqueue(sseEvent('error', [errorRow(message)]));
    } finally {
      finish();
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;

      keepaliveInterval = setInterval(() => {
        enqueue('event: keepalive\ndata: {}\n\n');
      }, 15_000);

      if (externalSignal) {
        if (externalSignal.aborted) {
          onExternalAbort();
          finish();
          return;
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }

      void run();
    },
    cancel() {
      closed = true;
      stopKeepalive();
      externalSignal?.removeEventListener('abort', onExternalAbort);
      abortController.abort();
    }
  });
}
