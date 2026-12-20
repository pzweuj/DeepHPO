/**
 * HPO术语搜索 - 服务端专用
 * 使用索引优化的搜索引擎，避免全量遍历
 * 支持两种模式：
 * 1. 单词/短语直接搜索
 * 2. 医疗病历文本分词后批量搜索
 */

import HPOSearchEngine from './hpoSearchEngine';
import { segmentMedicalRecord } from './textSegmentation';
import logger from './logger';
import type { HPOTerm, TableData } from '@/types/hpo';

const MAX_RESULTS = 50;
const MAX_RESULTS_PER_WORD = 20;

/**
 * 判断是否为医疗病历文本（较长的文本，包含多个词语）
 */
function isMedicalRecordText(query: string): boolean {
  const trimmed = query.trim();
  const hasPunctuation = /[，。；！？、,;]/.test(trimmed);
  const isLongText = trimmed.length > 15;

  return hasPunctuation || isLongText;
}

function toTableData(term: HPOTerm): TableData {
  return {
    hpo: term.id,
    name: term.name,
    chineseName: term.name_cn,
    definition: term.definition,
    definitionCn: term.definition_cn,
    confidence: '-',
    remark: '直接匹配'
  };
}

/**
 * 搜索HPO术语 - 支持单词搜索和病历文本分词搜索
 */
export async function searchHPOTerms(query: string): Promise<TableData[]> {
  try {
    const searchEngine = HPOSearchEngine.getInstance();

    const needSegmentation = isMedicalRecordText(query);

    if (!needSegmentation) {
      // 单词/短语模式：直接搜索
      const results = await searchEngine.search(query, {
        maxResults: MAX_RESULTS,
        includeDefinitions: query.length > 15
      });

      const tableData = results.map(toTableData);

      if (tableData.length === 0 && query.trim() !== '') {
        return [{
          hpo: 'HP:0000001',
          name: 'No Results',
          chineseName: '未找到结果',
          definition: 'NOTFOUND',
          definitionCn: '未找到匹配的HPO术语，请尝试其他关键词',
          confidence: '-',
          remark: '查询失败'
        }];
      }

      return tableData;
    }

    // 医疗病历模式：先分词，再对每个词进行搜索
    const words = segmentMedicalRecord(query);
    const termMap = new Map<string, { term: HPOTerm; matchedWords: string[]; score: number }>();

    for (const word of words) {
      const results = await searchEngine.search(word, {
        maxResults: MAX_RESULTS_PER_WORD,
        includeDefinitions: false
      });

      results.forEach(term => {
        const existing = termMap.get(term.id);
        if (existing) {
          existing.matchedWords.push(word);
          existing.score += 1;
        } else {
          termMap.set(term.id, {
            term,
            matchedWords: [word],
            score: 1
          });
        }
      });
    }

    const tableData: TableData[] = Array.from(termMap.values())
      .sort((a, b) => b.score - a.score || a.term.id.localeCompare(b.term.id))
      .slice(0, MAX_RESULTS)
      .map(({ term, matchedWords }) => ({
        ...toTableData(term),
        confidence: `${matchedWords.length}`,
        remark: `匹配词: ${matchedWords.join(', ')}`
      }));

    if (tableData.length === 0) {
      return [{
        hpo: 'HP:0000001',
        name: 'No Results',
        chineseName: '未找到结果',
        definition: 'NOTFOUND',
        definitionCn: `分词结果: ${words.join(', ')}。未找到匹配的HPO术语`,
        confidence: '-',
        remark: '查询失败'
      }];
    }

    return tableData;
  } catch (error) {
    logger.error('Search error:', error);
    return [{
      hpo: 'HP:0000001',
      name: 'Error',
      chineseName: '搜索错误',
      definition: 'ERROR',
      definitionCn: '搜索过程中发生错误',
      confidence: '-',
      remark: '系统错误'
    }];
  }
}

export default searchHPOTerms;
