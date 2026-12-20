/** 共享的 HPO 类型定义 */

export interface HPOTerm {
  id: string;
  name: string;
  definition: string;
  name_cn: string;
  definition_cn: string;
}

export interface TableData {
  hpo: string;
  name: string;
  chineseName: string;
  definition: string;
  definitionCn: string;
  confidence: string;
  remark: string;
}

export const CONFIDENCE_LEVELS = ['高', '中', '低'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];
