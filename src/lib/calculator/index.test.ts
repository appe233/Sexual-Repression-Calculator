import {describe, expect, it} from 'vitest';
import {ALL_SCALES, FULL_ASSESSMENT_SCALES, QUICK_ASSESSMENT_SCALES} from '@/lib/scales';
import {getAdaptiveFullScales, getAdaptiveScales} from '@/lib/scales/adaptive-scales';
import {
  calculateAssessmentResults,
  calculateDimensionScores,
  calculateSRI,
  normalizeItemScore,
  scoreAdministeredScales
} from '@/lib/calculator';
import {Demographics, Response, Scale} from '@/types';

function answerAll(scaleIds: string[], value: number | ((questionId: string, index: number) => number)): Response[] {
  const responses: Response[] = [];
  for (const scaleId of scaleIds) {
    const scale = ALL_SCALES[scaleId as keyof typeof ALL_SCALES] as Scale;
    for (const [index, question] of scale.questions.entries()) {
      const v = typeof value === 'function' ? value(question.id, index) : value;
      if (answers(responses, question.id)) continue;
      responses.push({questionId: question.id, value: v, timestamp: new Date(0)});
    }
  }
  return responses;
}

function answers(responses: Response[], questionId: string) {
  return responses.some(r => r.questionId === questionId);
}

const scaleOf = (id: string) => ALL_SCALES[id as keyof typeof ALL_SCALES] as Scale;

const demographics = (overrides: Partial<Demographics> = {}): Demographics => ({
  age: '3',
  gender: '1',
  relationshipStatus: '1',
  sexualActivity: '2',
  consentToParticipate: true,
  ...overrides
});

const minOf = (scale: Scale, questionId: string) => {
  const question = scale.questions.find(q => q.id === questionId)!;
  return Math.min(...question.options.map(o => o.value));
};

describe('normalizeItemScore', () => {
  it('maps the option range linearly to 0..1', () => {
    const question = scaleOf('kiss9_shame').questions[0];
    expect(normalizeItemScore(question, 1)).toBe(0);
    expect(normalizeItemScore(question, 5)).toBe(1);
    expect(normalizeItemScore(question, 3)).toBe(0.5);
  });

  it('flips reverse-keyed items', () => {
    const reverseQuestion = scaleOf('bsas_brief').questions.find(q => q.reverse)!;
    expect(normalizeItemScore(reverseQuestion, 1)).toBe(1);
    expect(normalizeItemScore(reverseQuestion, 5)).toBe(0);
  });

  it('rejects values that are not among the options', () => {
    const question = scaleOf('kiss9_shame').questions[0];
    expect(normalizeItemScore(question, 0)).toBeNull();
    expect(normalizeItemScore(question, 99)).toBeNull();
  });
});

describe('end-to-end scoring', () => {
  const allQuick = QUICK_ASSESSMENT_SCALES;
  const allFull = FULL_ASSESSMENT_SCALES;

  it('is deterministic', () => {
    const responses = answerAll(allQuick, (_, i) => (i % 5) + 1);
    const a = calculateAssessmentResults(responses, 's');
    const b = calculateAssessmentResults(responses, 's');
    expect(a.sri.totalScore).toBe(b.sri.totalScore);
    expect(a.sri.dimensionScores).toEqual(b.sri.dimensionScores);
  });

  it('gives a low score for all-lowest answers and a high score for all-highest answers (quick)', () => {
    const low = calculateAssessmentResults(answerAll(allQuick, 1), 's');
    const high = calculateAssessmentResults(answerAll(allQuick, 5), 's');
    expect(low.sri.totalScore).toBeLessThanOrEqual(15);
    expect(high.sri.totalScore).toBeGreaterThanOrEqual(85);
  });

  it('gives a low score for all-lowest answers and a high score for all-highest answers (full)', () => {
    const low = calculateAssessmentResults(answerAll(allFull, 1), 's');
    const high = calculateAssessmentResults(answerAll(allFull, 5), 's');
    expect(low.sri.totalScore).toBeLessThanOrEqual(15);
    expect(high.sri.totalScore).toBeGreaterThanOrEqual(85);
    // full version used to saturate at 100 because short-form norms were applied
    expect(high.sri.totalScore).toBeLessThan(100);
    expect(low.sri.totalScore).toBeGreaterThan(0);
  });

  it('never uses the fabricated norms regardless of version', () => {
    const responses = answerAll(allFull, 4);
    const result = calculateAssessmentResults(responses, 's');
    expect(result.sri.totalScore).toBeGreaterThanOrEqual(0);
    expect(result.sri.totalScore).toBeLessThanOrEqual(100);
    for (const score of result.sri.scaleScores) {
      expect(score.zScore).toBeGreaterThanOrEqual(0);
      expect(score.zScore).toBeLessThanOrEqual(1);
    }
  });

  it('moves monotonically when a single answer changes', () => {
    const base = answerAll(allQuick, 3);
    const target = 'mg_1';
    const lowered = base.map(r => (r.questionId === target ? {...r, value: 1} : r));
    const raised = base.map(r => (r.questionId === target ? {...r, value: 5} : r));

    const low = calculateAssessmentResults(lowered, 's');
    const mid = calculateAssessmentResults(base, 's');
    const high = calculateAssessmentResults(raised, 's');
    expect(low.sri.dimensionScores.sexGuilt).toBeLessThan(mid.sri.dimensionScores.sexGuilt);
    expect(mid.sri.dimensionScores.sexGuilt).toBeLessThan(high.sri.dimensionScores.sexGuilt);
    expect(low.sri.totalScore).toBeLessThanOrEqual(high.sri.totalScore);
  });

  it('scores short and full versions of the same construct consistently', () => {
    const sfOnly = answerAll(['sis_ses_sf', 'kiss9_shame', 'sos_screening'], 4);
    const fullOnly = answerAll(['sis_ses_full', 'kiss9_shame', 'sos_full'], 4);

    const sf = calculateAssessmentResults(sfOnly, 's');
    const full = calculateAssessmentResults(fullOnly, 's');

    expect(sf.sri.dimensionScores.sisOverSes).toBeCloseTo(0.5, 5);
    expect(full.sri.dimensionScores.sisOverSes).toBeCloseTo(0.5, 5);
    expect(sf.sri.dimensionScores.sosReversed).toBeCloseTo(full.sri.dimensionScores.sosReversed, 5);
  });

  it('picks the full version when both overlapping short items and full items are present', () => {
    const responses = answerAll(['sis_ses_full', 'sos_full'], 4);
    const administered = scoreAdministeredScales(responses);
    expect(administered.has('sis_ses_full')).toBe(true);
    expect(administered.has('sis_ses_sf')).toBe(false);
    expect(administered.has('sos_full')).toBe(true);
    expect(administered.has('sos_screening')).toBe(false);
  });

  it('does not let missing dimensions dilute the score', () => {
    // Only SOS answered: the composite must equal the SOS dimension alone.
    const scale = scaleOf('sos_screening');
    const responses: Response[] = scale.questions.map(q => ({
      questionId: q.id,
      value: 4,
      timestamp: new Date(0)
    }));
    const result = calculateAssessmentResults(responses, 's');
    const expected = Math.round(result.sri.dimensionScores.sosReversed * 100);
    expect(result.sri.totalScore).toBe(expected);
    expect(result.sri.totalScore).toBeGreaterThan(30);
  });

  it('skips unanswered items instead of treating them as zero', () => {
    const scale = scaleOf('kiss9_shame');
    const partial: Response[] = scale.questions.slice(0, 5).map(q => ({
      questionId: q.id,
      value: 5,
      timestamp: new Date(0)
    }));
    const full: Response[] = scale.questions.map(q => ({questionId: q.id, value: 5, timestamp: new Date(0)}));

    expect(calculateDimensionScores(partial).scores.sexualShame).toBeCloseTo(
      calculateDimensionScores(full).scores.sexualShame,
      5
    );
    expect(calculateDimensionScores(partial).scores.sexualShame).toBe(1);
  });

  it('works for every adaptive scale set', () => {
    const paths = [
      getAdaptiveScales(demographics({age: '0', sexualActivity: '0'})),
      getAdaptiveFullScales(demographics({age: '0', sexualActivity: '0'})),
      getAdaptiveScales(demographics({sexualActivity: '0'})),
      getAdaptiveFullScales(demographics({sexualActivity: '0'})),
      getAdaptiveScales(demographics({sexualActivity: '1'})),
      getAdaptiveFullScales(demographics({sexualActivity: '1'})),
      getAdaptiveScales(demographics()),
      getAdaptiveFullScales(demographics())
    ];

    for (const scaleIds of paths) {
      const responses = answerAll(scaleIds, 3);
      const result = calculateAssessmentResults(responses, 's');
      expect(Number.isFinite(result.sri.totalScore)).toBe(true);
      expect(result.sri.totalScore).toBeGreaterThanOrEqual(0);
      expect(result.sri.totalScore).toBeLessThanOrEqual(100);
      expect(result.sri.scaleScores.length).toBeGreaterThan(0);

      const high = calculateAssessmentResults(answerAll(scaleIds, 5), 's');
      const low = calculateAssessmentResults(answerAll(scaleIds, 1), 's');
      expect(high.sri.totalScore).toBeGreaterThanOrEqual(low.sri.totalScore);
    }
  });

  it('throws on empty or unusable input', () => {
    expect(() => calculateAssessmentResults([], 's')).toThrow();
    expect(() =>
      calculateAssessmentResults([{questionId: 'not_a_real_item', value: 3, timestamp: new Date(0)}], 's')
    ).toThrow();
  });
});

describe('calculateSRI', () => {
  it('averages only the present dimensions', () => {
    const sri = calculateSRI(
      {sosReversed: 1, sexGuilt: 0, sexualShame: 0, sisOverSes: 0.5},
      {sosReversed: true, sexGuilt: true, sexualShame: false, sisOverSes: false}
    );
    expect(sri.totalScore).toBe(50);
    expect(sri.level).toBe('moderate');
  });

  it('maps the extremes to 0 and 100', () => {
    const dims = {sosReversed: 0, sexGuilt: 0, sexualShame: 0, sisOverSes: 0};
    expect(calculateSRI(dims).totalScore).toBe(0);
    const high = {sosReversed: 1, sexGuilt: 1, sexualShame: 1, sisOverSes: 1};
    expect(calculateSRI(high).totalScore).toBe(100);
  });

  it('keeps the min option of the first item in range for every administered scale', () => {
    for (const scaleId of Object.keys(ALL_SCALES)) {
      const scale = scaleOf(scaleId);
      const responses: Response[] = scale.questions.map(q => ({
        questionId: q.id,
        value: minOf(scale, q.id),
        timestamp: new Date(0)
      }));
      // 有的量表（如 BSAS、性认知）只用于展示分数，不构成任何维度
      const {present} = calculateDimensionScores(responses);
      if (!Object.values(present).some(Boolean)) {
        expect(() => calculateAssessmentResults(responses, 's')).toThrow();
        continue;
      }
      const result = calculateAssessmentResults(responses, 's');
      expect(result.sri.totalScore).toBeGreaterThanOrEqual(0);
      expect(result.sri.totalScore).toBeLessThanOrEqual(100);
    }
  });
});
