/**
 * 文本分词工具 - 轻量纯 JS 方案
 * 用于医疗病历文本的分词处理
 * 不依赖 native 模块，适合 Docker 部署
 */

/** 停用词列表 */
const STOP_WORDS = new Set([
  '的', '了', '和', '与', '及', '或', '等', '为', '是', '在', '有', '无', '不', '未',
  '可', '能', '已', '被', '将', '由', '对', '于', '从', '到', '向', '以', '按', '经',
  '但', '而', '且', '则', '即', '又', '也', '都', '很', '较', '更', '最', '非常',
  '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '个', '次', '例',
  '患者', '病人', '入院', '出院', '查体', '体征', '辅助', '检查', '治疗', '用药',
  '主诉', '现病史', '既往史', '既往病史', '家族史', '诊断', '初步诊断', '入院诊断',
]);

/** 常见句首修饰/引导前缀，清理后保留核心症状词 */
const LEADING_NOISE_REGEX = /^(?:患者|病人)?(?:于)?(?:\d+[余多]?(?:天|日|周|月|年|小时|分钟)(?:前|余前|前出现|后出现)?|自觉|出现|伴有|伴见|伴|表现为|诉|主诉|既往有|既往|诊断为|拟诊|拟|考虑)/;

/**
 * 对文本进行基础分词
 */
export function segmentText(text: string): string[] {
  if (!text || text.trim() === '') {
    return [];
  }

  const seen = new Set<string>();
  const words: string[] = [];

  for (const part of text.split(/[，。、；：！？\s,.;:!?()（）【】“”"'‘’]+/)) {
    const trimmed = part.trim();
    if (trimmed.length < 2 || STOP_WORDS.has(trimmed) || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    words.push(trimmed);
  }

  return words;
}

/**
 * 面向医疗病历的分词：按标点与常见连接词拆分，并剥离句首时间/引导前缀，避免产生无意义碎片
 */
export function segmentMedicalRecord(text: string): string[] {
  if (!text || text.trim() === '') {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];

  const push = (word: string) => {
    const trimmed = word.trim();
    if (trimmed.length < 2 || STOP_WORDS.has(trimmed)) return;
    // 跳过纯时间/纯数字片段（如 "3天前"、"1天余"、"2024"）
    if (/^\d+(?:[余多]?(?:天|日|周|月|年|小时|分钟)[前后]?)?$/.test(trimmed)) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  };

  for (const clause of segmentText(text)) {
    // 按常见病历连接词拆出子症状
    const subParts = clause.split(/(?:伴有|伴见|表现为|合并|继发)/);
    for (const part of subParts) {
      const cleaned = part.trim().replace(LEADING_NOISE_REGEX, '').trim();
      if (cleaned && cleaned !== part.trim()) {
        push(cleaned);
      }
      push(part);
    }
  }

  return result;
}
