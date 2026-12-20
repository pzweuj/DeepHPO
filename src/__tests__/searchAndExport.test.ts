import { describe, expect, it } from 'vitest';
import HPOSearchEngine from '@/lib/hpoSearchEngine';
import { segmentMedicalRecord } from '@/lib/textSegmentation';
import { sanitizeCell } from '@/app/components/table';

describe('HPOSearchEngine', () => {
  it('supports exact HPO ID lookup (case-insensitive)', async () => {
    const engine = HPOSearchEngine.getInstance();
    const res = await engine.search('hp:0000002');
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe('HP:0000002');
  });

  it('recalls Chinese terms via CJK bigram index even for non-prefix substrings', async () => {
    const engine = HPOSearchEngine.getInstance();
    const res = await engine.search('发育不良', { maxResults: 20 });
    expect(res.length).toBeGreaterThan(0);
    expect(res.some(t => t.name_cn.includes('发育不良'))).toBe(true);
  });

  it('searches English terms accurately without bigram explosion', async () => {
    const engine = HPOSearchEngine.getInstance();
    const res = await engine.search('Seizure', { maxResults: 10 });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].name.toLowerCase()).toBe('seizure');
  });
});

describe('segmentMedicalRecord', () => {
  it('splits clinical clauses cleanly without single-char or time-only noise', () => {
    const words = segmentMedicalRecord(
      '患者3天前出现发作性头晕，伴有视物旋转，既往高血压病史。',
    );
    expect(words.every(w => w.length >= 2)).toBe(true);
    expect(words).not.toContain('3天前');
    expect(words).not.toContain('作性');
    expect(words.some(w => w.includes('头晕'))).toBe(true);
    expect(words.some(w => w.includes('视物旋转'))).toBe(true);
  });
});

describe('table sanitizeCell', () => {
  it('neutralizes formula injection and strips tabs/newlines', () => {
    expect(sanitizeCell('=HYPERLINK("http://evil")')).toBe("'=HYPERLINK(\"http://evil\")");
    expect(sanitizeCell('  +SUM(A1:A2)')).toBe("'  +SUM(A1:A2)");
    expect(sanitizeCell('-1+1')).toBe("'-1+1");
    expect(sanitizeCell('@SUM(1,2)')).toBe("'@SUM(1,2)");
    expect(sanitizeCell('第一行\n第二行\t第三列')).toBe('第一行 第二行 第三列');
    expect(sanitizeCell('高血压')).toBe('高血压');
  });
});
