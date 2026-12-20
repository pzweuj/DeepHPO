import { describe, expect, it } from 'vitest';
import { parseResponseToTableData } from '@/lib/llmTwoRound';
import { preprocessResultToQuery } from '@/lib/llmPreprocessor';
import type { HPOTerm } from '@/types/hpo';

const mockTerms = new Map<string, HPOTerm>([
  [
    'HP:0002321',
    {
      id: 'HP:0002321',
      name: 'Vertigo',
      name_cn: '眩晕',
      definition: 'A sensation of spinning.',
      definition_cn: '旋转感',
    },
  ],
  [
    'HP:0000822',
    {
      id: 'HP:0000822',
      name: 'Hypertension',
      name_cn: '高血压',
      definition: 'High blood pressure.',
      definition_cn: '动脉血压持续升高',
    },
  ],
  [
    'HP:0001250',
    {
      id: 'HP:0001250',
      name: 'Seizure',
      name_cn: '癫痫发作',
      definition: 'Abnormal electrical discharge.',
      definition_cn: '异常放电',
    },
  ],
]);

describe('parseResponseToTableData', () => {
  it('validates, deduplicates, normalizes fields, and sorts by confidence', () => {
    const raw = `\`\`\`json
[
  {"hpo_id": "HP:0000822", "confidence": "中", "remark": "【高血压】→ 既往史"},
  {"hpo_id": "HP:0002321", "confidence": "高", "remark": "【眩晕】→ 直接匹配"},
  {"hpo_id": "hp:0002321", "confidence": "低", "remark": "重复项"},
  {"hpo_id": "HP:9999999", "confidence": "高", "remark": "不存在"},
  {"hpo_id": "INVALID", "confidence": "高", "remark": "格式错误"},
  {"hpo_id": "HP:0001250", "confidence": "超高", "remark": "${'长'.repeat(600)}"}
]
\`\`\``;

    const rows = parseResponseToTableData(raw, mockTerms);
    expect(rows).toHaveLength(3);
    expect(rows.map(r => r.hpo)).toEqual(['HP:0002321', 'HP:0000822', 'HP:0001250']);
    expect(rows[0].confidence).toBe('高');
    expect(rows[1].confidence).toBe('中');
    expect(rows[2].confidence).toBe('-');
    expect(rows[2].remark.length).toBe(500);
  });

  it('returns empty array when LLM explicitly outputs []', () => {
    expect(parseResponseToTableData('[]', mockTerms)).toEqual([]);
  });

  it('throws when all HPO IDs are invalid or unknown', () => {
    expect(() =>
      parseResponseToTableData('[{"hpo_id":"HP:9999999","confidence":"高","remark":"x"}]', mockTerms),
    ).toThrow('不存在');
  });
});

describe('preprocessResultToQuery', () => {
  it('deduplicates and expands curated sub-keywords without sliding-window noise', () => {
    const query = preprocessResultToQuery({
      symptoms: ['活动后胸闷痛', '活动后胸闷痛', '头晕'],
      medicalHistory: ['高血压病3级'],
      diagnosis: ['冠心病'],
      negatedSymptoms: ['头痛'],
      familyHistory: ['父亲糖尿病'],
      rawExtraction: '',
      processingTime: 10,
    });

    const parts = query.split('、');
    expect(parts).toContain('活动后胸闷痛');
    expect(parts).toContain('胸闷');
    expect(parts).toContain('胸痛');
    expect(parts).toContain('高血压');
    expect(parts).toContain('冠心病');
    expect(parts).not.toContain('头痛');
    expect(parts).not.toContain('父亲糖尿病');
    expect(new Set(parts).size).toBe(parts.length);
  });
});
