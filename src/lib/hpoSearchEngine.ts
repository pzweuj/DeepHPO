/**
 * HPO搜索引擎 - 服务端专用
 * 使用前缀索引 + 中文 bigram 倒排索引 + 关键词索引，避免全量遍历
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import logger from './logger';
import type { HPOTerm } from '@/types/hpo';

interface SearchIndex {
  byId: Map<string, HPOTerm>;
  byNamePrefix: Map<string, Set<string>>; // 英文前缀索引
  byNameCnPrefix: Map<string, Set<string>>; // 中文前缀索引
  byCnBigram: Map<string, Set<string>>; // 中文字符 bigram 索引
  byKeyword: Map<string, Set<string>>; // 名称关键词索引
}

const CJK_RUN_REGEX = /[\u4e00-\u9fff]{2,}/g;

class HPOSearchEngine {
  private static instance: HPOSearchEngine;
  private terms: Map<string, HPOTerm>;
  private index: SearchIndex;
  private initialized: boolean = false;
  private initPromise: Promise<void> | null = null;

  private constructor() {
    this.terms = new Map();
    this.index = {
      byId: new Map(),
      byNamePrefix: new Map(),
      byNameCnPrefix: new Map(),
      byCnBigram: new Map(),
      byKeyword: new Map(),
    };
  }

  static getInstance(): HPOSearchEngine {
    if (!HPOSearchEngine.instance) {
      HPOSearchEngine.instance = new HPOSearchEngine();
    }
    return HPOSearchEngine.instance;
  }

  /**
   * 初始化搜索引擎，构建索引（并发安全：并发调用共享同一个 Promise）
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const jsonPath = path.join(process.cwd(), 'public', 'hpo_terms_cn.json');
        const raw = await fs.readFile(jsonPath, 'utf-8');
        const data = JSON.parse(raw) as Record<string, HPOTerm>;

        logger.log('Building HPO search index...');
        const startTime = Date.now();

        for (const [id, term] of Object.entries(data)) {
          this.terms.set(id, term);
          this.index.byId.set(id.toLowerCase(), term);

          // 名称前缀索引
          this.addPrefixIndex(term.name, id, this.index.byNamePrefix);
          this.addPrefixIndex(term.name_cn, id, this.index.byNameCnPrefix);

          // 中文名称 bigram 索引（支持任意位置中文子串召回，避免英文高频双字母噪声）
          this.addCnBigramIndex(term.name_cn, id);

          // 仅对名称建立关键词索引；定义文本不建索引以节省内存
          this.addKeywordIndex(term.name, id);
          this.addKeywordIndex(term.name_cn, id);
        }

        this.initialized = true;
        logger.log(
          `HPO index built in ${Date.now() - startTime}ms, ${this.terms.size} terms, ${this.index.byCnBigram.size} CN bigrams`,
        );
      } catch (error) {
        logger.error('Failed to initialize HPO search engine:', error);
        this.initPromise = null; // 允许后续请求重试
        throw error;
      }
    })();

    return this.initPromise;
  }

  /**
   * 获取全部术语 Map（供其他模块复用，避免重复解析 JSON）
   */
  async getAllTerms(): Promise<Map<string, HPOTerm>> {
    if (!this.initialized) {
      await this.initialize();
    }
    return this.terms;
  }

  /**
   * 添加前缀索引
   */
  private addPrefixIndex(text: string, id: string, prefixMap: Map<string, Set<string>>): void {
    if (!text) return;

    const normalized = text.toLowerCase().trim();
    const words = normalized.split(/\s+/);

    for (const word of words) {
      const maxLen = Math.min(word.length, 10);
      for (let i = 2; i <= maxLen; i++) {
        const prefix = word.substring(0, i);
        let bucket = prefixMap.get(prefix);
        if (!bucket) {
          bucket = new Set();
          prefixMap.set(prefix, bucket);
        }
        bucket.add(id);
      }
    }
  }

  /**
   * 提取连续中文片段中的字符 bigram（去重）
   */
  private extractCnBigrams(text: string): string[] {
    if (!text) return [];
    const bigrams = new Set<string>();
    const runs = text.match(CJK_RUN_REGEX);
    if (!runs) return [];

    for (const run of runs) {
      for (let i = 0; i <= run.length - 2; i++) {
        bigrams.add(run.substring(i, i + 2));
      }
    }
    return Array.from(bigrams);
  }

  /**
   * 添加中文字符 bigram 索引
   */
  private addCnBigramIndex(text: string, id: string): void {
    for (const bigram of this.extractCnBigrams(text)) {
      let bucket = this.index.byCnBigram.get(bigram);
      if (!bucket) {
        bucket = new Set();
        this.index.byCnBigram.set(bigram, bucket);
      }
      bucket.add(id);
    }
  }

  /**
   * 添加关键词索引（仅用于名称）
   */
  private addKeywordIndex(text: string, id: string): void {
    if (!text) return;

    const normalized = text.toLowerCase();
    const words = normalized.split(/[\s,;:.，。；：]+/).filter(w => w.length > 1);

    for (const word of words) {
      let bucket = this.index.byKeyword.get(word);
      if (!bucket) {
        bucket = new Set();
        this.index.byKeyword.set(word, bucket);
      }
      bucket.add(id);
    }
  }

  /**
   * 搜索HPO术语
   */
  async search(query: string, options: {
    maxResults?: number;
    includeDefinitions?: boolean;
  } = {}): Promise<HPOTerm[]> {
    if (!this.initialized) {
      await this.initialize();
    }

    const { maxResults = 50, includeDefinitions = false } = options;

    if (!query || query.trim() === '') {
      return [];
    }

    const normalizedQuery = query.toLowerCase().trim();
    const resultIds = new Set<string>();
    const scores = new Map<string, number>();

    // 1. HPO ID精确匹配（最高优先级）
    if (normalizedQuery.startsWith('hp:')) {
      const term = this.index.byId.get(normalizedQuery);
      if (term) {
        return [term];
      }
    }

    const queryWords = normalizedQuery.split(/[\s、,;:.，。；：]+/).filter(w => w.length > 1);

    // 2. 前缀匹配
    for (const word of queryWords) {
      if (word.length >= 2) {
        const prefix = word.substring(0, Math.min(word.length, 10));

        const enMatches = this.index.byNamePrefix.get(prefix);
        if (enMatches) {
          for (const id of enMatches) {
            resultIds.add(id);
            scores.set(id, (scores.get(id) || 0) + 5);
          }
        }

        const cnMatches = this.index.byNameCnPrefix.get(prefix);
        if (cnMatches) {
          for (const id of cnMatches) {
            resultIds.add(id);
            scores.set(id, (scores.get(id) || 0) + 5);
          }
        }
      }
    }

    // 3. 关键词匹配
    for (const word of queryWords) {
      const matches = this.index.byKeyword.get(word);
      if (matches) {
        for (const id of matches) {
          resultIds.add(id);
          scores.set(id, (scores.get(id) || 0) + 2);
        }
      }
    }

    // 4. 中文 bigram 子串召回（支持任意位置中文子串匹配）
    const bigramHitCount = new Map<string, number>();
    for (const word of queryWords) {
      const bigrams = this.extractCnBigrams(word);
      for (const bigram of bigrams) {
        const matches = this.index.byCnBigram.get(bigram);
        if (!matches) continue;
        for (const id of matches) {
          bigramHitCount.set(id, (bigramHitCount.get(id) || 0) + 1);
        }
      }
    }
    bigramHitCount.forEach((count, id) => {
      resultIds.add(id);
      // 命中越多越相关，但限制单条上限避免长文本噪声主导排序
      scores.set(id, (scores.get(id) || 0) + Math.min(count, 5));
    });

    // 5. 长查询全文搜索（仅在结果不足时，且必须显式允许；使用 for...of 正常 break）
    if (resultIds.size < maxResults && normalizedQuery.length > 15 && includeDefinitions) {
      for (const [id, term] of this.terms) {
        if (resultIds.size >= maxResults * 2) break;

        const defMatch = term.definition?.toLowerCase().includes(normalizedQuery) ||
                         term.definition_cn?.toLowerCase().includes(normalizedQuery);

        if (defMatch) {
          resultIds.add(id);
          scores.set(id, (scores.get(id) || 0) + 1);
        }
      }
    }

    // 6. 精确名称匹配加分
    for (const id of resultIds) {
      const term = this.terms.get(id);
      if (term) {
        const en = (term.name || '').toLowerCase();
        const cn = (term.name_cn || '').toLowerCase();
        if (en === normalizedQuery || cn === normalizedQuery) {
          scores.set(id, (scores.get(id) || 0) + 10);
        }
      }
    }

    // 7. 排序并返回结果
    return Array.from(resultIds)
      .map(id => ({
        id,
        term: this.terms.get(id)!,
        score: scores.get(id) || 0
      }))
      .filter(r => Boolean(r.term))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, maxResults)
      .map(r => r.term);
  }
}

export default HPOSearchEngine;
export type { HPOTerm };
