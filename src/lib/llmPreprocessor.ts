/**
 * LLM预处理器 (Anthropic Messages API)
 * 使用LLM进行智能文本预处理，提取患者实际症状
 */

import logger from './logger';
import {
  ApiConfig,
  createRequestSignal,
  messagesEndpoint,
  safeUpstreamFetch,
} from './apiConfig';

export interface LLMPreprocessResult {
  symptoms: string[];              // 提取的症状列表
  medicalHistory: string[];        // 既往病史
  diagnosis: string[];             // 诊断
  negatedSymptoms: string[];       // 否定症状
  familyHistory: string[];         // 家族史
  rawExtraction: string;           // LLM原始输出
  processingTime: number;          // 处理耗时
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

const PREPROCESS_TIMEOUT_MS = 45_000;

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * 使用LLM进行预处理
 * @param input 临床文本
 * @param config 已解析并校验过的 API 配置
 * @param signal 外部取消信号
 */
export async function preprocessWithLLM(
  input: string,
  config: ApiConfig,
  signal?: AbortSignal,
): Promise<LLMPreprocessResult> {
  const startTime = Date.now();
  const reqSignal = createRequestSignal(PREPROCESS_TIMEOUT_MS, signal);

  try {
    const endpoint = messagesEndpoint(config.apiUrl);
    logger.log(`[预处理] 请求: POST ${endpoint} | model=${config.model} | inputLen=${input.length}`);

    const response = await safeUpstreamFetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': config.token,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      signal: reqSignal.signal,
      body: JSON.stringify({
        model: config.model,
        system: `你是一位临床文本分析专家。请从病历中提取患者当前存在的症状和体征。

**严格规则**：
1. **提取患者本人当前存在的症状**，包括：
   - 主诉中的症状（如"发作性认知障碍"、"头晕"、"乏力"等）
   - 现病史中描述的所有阳性症状和体征
   - 既往病史中的疾病名称（如"脑梗死"、"肝硬化"等）
   - 拟诊断的疾病名称
   - **基于医学知识谨慎推断的症状**：
     * 仅推断与诊断/疾病高度相关、几乎必然伴随的核心症状
     * 不要推断非典型、可能不存在或因人而异的症状
     * 例如：诊断"脑梗死"可谨慎推断"肢体无力"（核心症状），但不应推断"失语""偏盲"等非必然症状

2. **不要提取**：
   - 否定症状（如"无头痛"、"否认发热"、"无恶心"）
   - 家族史（如"父亲高血压"、"哥哥肾病"）
   - 可能但不必然存在的症状（避免过度推断）

3. **输出格式**（JSON）：
{
  "symptoms": ["症状1", "症状2", ...],
  "medicalHistory": ["既往疾病1", "既往疾病2", ...],
  "diagnosis": ["诊断1", "诊断2", ...],
  "negatedSymptoms": ["否定症状1", "否定症状2", ...],
  "familyHistory": ["家族史1", "家族史2", ...]
}

**重要提示**：
- symptoms数组应包含明确提及的症状和谨慎推断的核心症状
- 推断原则：宁缺毋滥，只推断高度确信的核心症状
- medicalHistory应包含既往病史中提到的疾病
- diagnosis应包含拟诊断或入院诊断

**示例1**：
输入："患者有头晕，无头痛，父亲高血压。既往病史：糖尿病"
输出：
{
  "symptoms": ["头晕"],
  "medicalHistory": ["糖尿病"],
  "diagnosis": [],
  "negatedSymptoms": ["头痛"],
  "familyHistory": ["父亲高血压"]
}
注：糖尿病症状因人而异，不推断"三多一少"等非必然症状

**示例2**：
输入："发作性认知障碍1天余；患者于1天余前出现认知障碍，表现为记忆力下降、认字困难，伴头晕。既往病史：脑梗死、肝硬化。拟'脑梗死'收入我科。"
输出：
{
  "symptoms": ["发作性认知障碍", "记忆力下降", "认字困难", "头晕", "肢体无力"],
  "medicalHistory": ["脑梗死", "肝硬化"],
  "diagnosis": ["脑梗死"],
  "negatedSymptoms": [],
  "familyHistory": []
}
注：仅推断脑梗死核心症状"肢体无力"，不推断失语、偏盲等非必然症状`,
        messages: [{
          role: 'user',
          content: input
        }],
        max_tokens: 2048,
        temperature: 0.1,
        thinking: { type: 'disabled' }
      })
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      logger.error(`[预处理] 上游请求失败: status=${response.status}`);
      throw new Error(`LLM预处理失败: ${response.status}`);
    }

    const data = (await response.json()) as AnthropicMessageResponse;
    logger.log(`[预处理] 响应: status=${response.status}, stop_reason=${data.stop_reason ?? 'unknown'}, elapsed=${Date.now() - startTime}ms`);

    if (data.stop_reason === 'max_tokens') {
      throw new Error('LLM预处理响应被截断，请精简输入后重试');
    }

    const rawOutput = data.content?.find(c => c?.type === 'text')?.text;

    if (!rawOutput || typeof rawOutput !== 'string') {
      throw new Error('API响应中没有有效输出');
    }

    // 解析JSON输出（去除 markdown 代码块，提取有效JSON）
    let cleanOutput = rawOutput.trim();

    // 方法1：尝试提取 markdown 代码块中的内容
    const codeBlockMatch = cleanOutput.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    if (codeBlockMatch) {
      cleanOutput = codeBlockMatch[1].trim();
    }

    // 方法2：如果还有额外内容，尝试提取第一个完整的JSON对象
    const jsonObjectMatch = cleanOutput.match(/\{[\s\S]*?\n\}/);
    if (jsonObjectMatch && !cleanOutput.startsWith('{')) {
      cleanOutput = jsonObjectMatch[0];
    }

    // 方法3：更精确地匹配JSON对象（从第一个 { 到匹配的闭合 }）
    if (!cleanOutput.startsWith('{')) {
      const firstBrace = cleanOutput.indexOf('{');
      if (firstBrace !== -1) {
        let depth = 0;
        let lastBrace = -1;
        for (let i = firstBrace; i < cleanOutput.length; i++) {
          if (cleanOutput[i] === '{') depth++;
          if (cleanOutput[i] === '}') {
            depth--;
            if (depth === 0) {
              lastBrace = i;
              break;
            }
          }
        }
        if (lastBrace !== -1) {
          cleanOutput = cleanOutput.substring(firstBrace, lastBrace + 1);
        }
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanOutput);
    } catch (e) {
      // 最后尝试：使用正则提取包含 symptoms 的 JSON 对象
      const jsonRegex = /\{[\s\S]*?"symptoms"[\s\S]*?"familyHistory"[\s\S]*?\}/;
      const fallbackMatch = rawOutput.match(jsonRegex);
      if (fallbackMatch) {
        try {
          parsed = JSON.parse(fallbackMatch[0]);
        } catch {
          throw new Error(`JSON解析失败: ${e instanceof Error ? e.message : '未知错误'}`);
        }
      } else {
        throw new Error(`JSON解析失败: ${e instanceof Error ? e.message : '未知错误'}`);
      }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON解析失败: 返回结构无效');
    }

    const record = parsed as Record<string, unknown>;
    const result: LLMPreprocessResult = {
      symptoms: toStringArray(record.symptoms),
      medicalHistory: toStringArray(record.medicalHistory),
      diagnosis: toStringArray(record.diagnosis),
      negatedSymptoms: toStringArray(record.negatedSymptoms),
      familyHistory: toStringArray(record.familyHistory),
      rawExtraction: rawOutput,
      processingTime: Date.now() - startTime
    };

    logger.log(
      `[预处理] 提取完成: symptoms=${result.symptoms.length}, history=${result.medicalHistory.length}, diagnosis=${result.diagnosis.length}`,
    );

    return result;
  } catch (error) {
    logger.error('LLM预处理错误:', error);
    throw error;
  } finally {
    reqSignal.cleanup();
  }
}

/**
 * 将预处理结果转换为查询字符串
 * 仅保留完整症状词与人工定义的核心词根拆分，避免滑窗产生噪声词
 */
export function preprocessResultToQuery(result: LLMPreprocessResult): string {
  const allItems = [
    ...result.symptoms,
    ...result.medicalHistory,
    ...result.diagnosis
  ];

  const expandedItems: string[] = [];
  const seen = new Set<string>();

  const add = (item: string) => {
    const trimmed = item.trim();
    if (!trimmed || trimmed.length < 2 || seen.has(trimmed)) return;
    seen.add(trimmed);
    expandedItems.push(trimmed);
  };

  for (const item of allItems) {
    add(item);
    for (const kw of extractSubKeywords(item)) {
      add(kw);
    }
  }

  return expandedItems.join('、');
}

/**
 * 从复杂症状描述中提取子关键词（仅保留经过整理的词根映射）
 */
function extractSubKeywords(text: string): string[] {
  const keywords: string[] = [];

  const symptomPatterns: Array<[RegExp, string[]]> = [
    // 心血管症状
    [/胸闷痛|胸闷|胸痛/, ['胸闷', '胸痛']],
    [/心前区.*疼痛|心前区.*痛/, ['心前区疼痛', '胸痛']],
    [/压榨性.*疼痛|压榨性.*痛/, ['压榨性疼痛', '胸痛']],
    [/活动后.*胸闷|活动后.*胸痛|劳力性.*胸痛/, ['劳力性胸痛', '胸痛', '胸闷']],
    [/气促|呼吸困难/, ['气促', '呼吸困难']],

    // 神经系统症状
    [/认知障碍|记忆力下降/, ['认知障碍', '记忆力下降']],
    [/肢体无力|偏瘫/, ['肢体无力', '偏瘫']],

    // 诊断拆分
    [/动脉粥样硬化性心脏病|冠心病/, ['冠心病', '动脉粥样硬化']],
    [/高血压病\d*级/, ['高血压']],
  ];

  for (const [pattern, replacements] of symptomPatterns) {
    if (pattern.test(text)) {
      keywords.push(...replacements);
    }
  }

  return Array.from(new Set(keywords));
}
