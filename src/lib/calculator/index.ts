/**
 * SRI指数计算引擎
 *
 * 计分原则：所有分数都在 0-1 之间做「量表内归一化」，不依赖任何虚构的常模数据。
 * - 每个题目先按其选项范围映射到 0-1，反向题取 1 - x
 * - 每个量表的得分 = 已作答题目的均值（缺题不会影响其他题，也不会被当作 0 分）
 * - 每个维度由明确的量表映射而来，缺少该量表时该维度不参与合成
 * - 综合指数 = 有数据的维度的等权平均，再线性映射到 0-100
 */

import {ALL_SCALES} from '@/lib/scales';
import {
  AssessmentResults,
  DimensionScores,
  NormativeData,
  Question,
  Response,
  Scale,
  ScaleScore,
  SRI_LEVELS,
  SRIResult
} from '@/types';

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

/**
 * 标准正态分布累积分布函数（仅保留给外部兼容使用，SRI 合成不再依赖它）
 */
export function normalCDF(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;

  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x) / Math.sqrt(2.0);

  const t = 1.0 / (1.0 + p * x);
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);

  return 0.5 * (1.0 + sign * y);
}

/**
 * 将单个题目的回答归一化到 0-1（反向题已翻转）。非法回答返回 null。
 */
export function normalizeItemScore(question: Question, value: number): number | null {
  const values = question.options.map(o => o.value);
  if (values.length === 0 || !values.includes(value)) return null;

  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return 0.5;

  const normalized = (value - min) / (max - min);
  return question.reverse ? 1 - normalized : normalized;
}

/**
 * 计算量表的原始分（反向题按 max + min - value 计分，不改变原有行为）
 */
export function calculateRawScore(responses: Response[], scaleId: string): number {
  const scale = ALL_SCALES[scaleId as keyof typeof ALL_SCALES] as Scale | undefined;
  if (!scale) {
    console.warn(`Unknown scale: ${scaleId}`);
    return 0;
  }

  let totalScore = 0;
  for (const response of responses) {
    const question = scale.questions.find(q => q.id === response.questionId);
    if (!question) continue;

    const values = question.options.map(o => o.value);
    if (!values.includes(response.value)) continue;

    let score = response.value;
    if (question.reverse) {
      const maxValue = Math.max(...values);
      const minValue = Math.min(...values);
      score = maxValue + minValue - score;
    }
    totalScore += score;
  }

  return totalScore;
}

/**
 * 计算一个量表的归一化得分（0-1），只统计已作答的题目。
 * 返回 null 表示该量表没有有效作答。
 */
export function scoreScale(responses: Response[], scale: Scale): {normalized: number; answered: number; total: number} | null {
  const values: number[] = [];
  for (const question of scale.questions) {
    const response = responses.find(r => r.questionId === question.id);
    if (!response) continue;
    const normalized = normalizeItemScore(question, response.value);
    if (normalized !== null) values.push(normalized);
  }

  if (values.length === 0) return null;
  const normalized = values.reduce((sum, v) => sum + v, 0) / values.length;
  return {normalized, answered: values.length, total: scale.questions.length};
}

/**
 * 同一构念存在简版/完整版两个量表时，选择实际作答题目更多的那个版本，
 * 避免简版题目被重复计入完整版。
 */
const SCALE_FAMILIES: string[][] = [
  ['sis_ses_sf', 'sis_ses_full'],
  ['mosher_guilt', 'mosher_guilt_full'],
  ['sos_screening', 'sos_full'],
  ['kiss9_shame'],
  ['bsas_brief'],
  ['teen_sexual_attitudes'],
  ['sexual_cognition'],
  ['sis_ses_adapted']
];

/**
 * 从回答中识别实际使用的量表版本，返回 scaleId -> 归一化得分
 */
export function scoreAdministeredScales(responses: Response[]): Map<string, {normalized: number; answered: number; total: number}> {
  const scores = new Map<string, {normalized: number; answered: number; total: number}>();

  for (const family of SCALE_FAMILIES) {
    let best: {id: string; score: {normalized: number; answered: number; total: number}} | null = null;
    for (const scaleId of family) {
      const scale = ALL_SCALES[scaleId as keyof typeof ALL_SCALES] as Scale | undefined;
      if (!scale) continue;
      const score = scoreScale(responses, scale);
      if (!score) continue;
      if (!best || score.answered > best.score.answered) {
        best = {id: scaleId, score};
      }
    }
    if (best) scores.set(best.id, best.score);
  }

  return scores;
}

/**
 * 抑制/兴奋相对倾向：抑制分高、兴奋分低 => 越接近 1；势均力敌 => 0.5
 */
function inhibitionDominance(responses: Response[], scaleId: string, excitationIds: (id: string) => boolean): number | null {
  const scale = ALL_SCALES[scaleId as keyof typeof ALL_SCALES] as Scale | undefined;
  if (!scale) return null;

  const excitation: number[] = [];
  const inhibition: number[] = [];

  for (const question of scale.questions) {
    const response = responses.find(r => r.questionId === question.id);
    if (!response) continue;
    const value = normalizeItemScore(question, response.value);
    if (value === null) continue;
    (excitationIds(question.id) ? excitation : inhibition).push(value);
  }

  if (excitation.length === 0 || inhibition.length === 0) return null;

  const excitationMean = excitation.reduce((s, v) => s + v, 0) / excitation.length;
  const inhibitionMean = inhibition.reduce((s, v) => s + v, 0) / inhibition.length;

  return clamp01((inhibitionMean - excitationMean + 1) / 2);
}

/**
 * 四维度分数（各维度均为 0-1，越高代表该维度指向的压抑越强）。
 * 返回 present 标记该维度是否有数据，未作答的维度不参与 SRI 合成。
 */
export function calculateDimensionScores(responses: Response[]): {scores: DimensionScores; present: Record<keyof DimensionScores, boolean>} {
  const scales = scoreAdministeredScales(responses);

  // SOS（性恐惧/回避）：得分越高，该压抑维度越高
  let sosReversed: number | null = null;
  const sos = scales.get('sos_full') || scales.get('sos_screening');
  if (sos) sosReversed = sos.normalized;

  // 性内疚
  let sexGuilt: number | null = null;
  const guilt = scales.get('mosher_guilt') || scales.get('mosher_guilt_full');
  if (guilt) sexGuilt = guilt.normalized;

  // 性羞耻（KISS-9，青少年版本使用其性态度量表替代）
  let sexualShame: number | null = null;
  const shame = scales.get('kiss9_shame') || scales.get('teen_sexual_attitudes');
  if (shame) sexualShame = shame.normalized;

  // 抑制相对优势
  let sisOverSes: number | null = null;
  if (scales.has('sis_ses_full')) {
    sisOverSes = inhibitionDominance(responses, 'sis_ses_full', id => id.startsWith('ses_'));
  } else if (scales.has('sis_ses_sf')) {
    sisOverSes = inhibitionDominance(responses, 'sis_ses_sf', id => id.startsWith('ses_'));
  } else if (scales.has('sis_ses_adapted')) {
    // sisa_1..3 为兴奋/浪漫反应，sisa_4..8 为抑制/回避
    sisOverSes = inhibitionDominance(responses, 'sis_ses_adapted', id => ['sisa_1', 'sisa_2', 'sisa_3'].includes(id));
  }

  const present = {
    sosReversed: sosReversed !== null,
    sexGuilt: sexGuilt !== null,
    sexualShame: sexualShame !== null,
    sisOverSes: sisOverSes !== null
  };

  return {
    // 缺失维度以 0.5（中性）占位，但合成时会被 present 过滤掉
    scores: {
      sosReversed: sosReversed ?? 0.5,
      sexGuilt: sexGuilt ?? 0.5,
      sexualShame: sexualShame ?? 0.5,
      sisOverSes: sisOverSes ?? 0.5
    },
    present
  };
}

/**
 * 计算 SRI 指数（0-100）：对有数据的维度等权平均后线性映射
 */
export function calculateSRI(
  dimensionScores: DimensionScores,
  present: Record<keyof DimensionScores, boolean> = {
    sosReversed: true,
    sexGuilt: true,
    sexualShame: true,
    sisOverSes: true
  }
): SRIResult {
  const keys = (Object.keys(dimensionScores) as (keyof DimensionScores)[]).filter(key => present[key]);

  if (keys.length === 0) {
    throw new Error('Insufficient data for SRI calculation');
  }

  const composite = keys.reduce((sum, key) => sum + clamp01(dimensionScores[key]), 0) / keys.length;
  const totalScore = Math.round(clamp01(composite) * 100);

  let level: keyof typeof SRI_LEVELS = 'moderate';
  for (const [levelKey, levelData] of Object.entries(SRI_LEVELS)) {
    if (totalScore >= levelData.min && totalScore < levelData.max) {
      level = levelKey as keyof typeof SRI_LEVELS;
      break;
    }
  }

  return {
    totalScore,
    zScore: (composite - 0.5) * 2,
    percentile: totalScore,
    level,
    dimensionScores,
    scaleScores: []
  };
}

/**
 * 兼容旧调用：原来的常模是模拟数据，现已不再参与任何计算
 */
export function getDefaultNorms(): NormativeData {
  return {
    sampleSize: 0,
    means: {},
    standardDeviations: {},
    updatedAt: new Date()
  };
}

/**
 * 主要的 SRI 计算函数
 */
export function calculateAssessmentResults(
  responses: Response[],
  sessionId: string,
  _norms?: NormativeData
): AssessmentResults {
  if (!responses || responses.length === 0) {
    throw new Error('No responses provided for calculation');
  }

  const scaleScores: ScaleScore[] = [];
  const administered = scoreAdministeredScales(responses);

  for (const [scaleId, score] of administered) {
    scaleScores.push({
      scaleId,
      rawScore: calculateRawScore(responses, scaleId),
      zScore: score.normalized,
      percentile: Math.round(score.normalized * 100)
    });
  }

  if (scaleScores.length === 0) {
    throw new Error('Insufficient data for SRI calculation');
  }

  const {scores: dimensionScores, present} = calculateDimensionScores(responses);
  const sri = calculateSRI(dimensionScores, present);
  sri.scaleScores = scaleScores;

  const interpretation = generateInterpretation(sri, present);
  const recommendations = generateRecommendations(sri, present);

  return {
    sessionId,
    sri,
    interpretation,
    recommendations,
    calculatedAt: new Date()
  };
}

const DIMENSION_LABELS: Record<keyof DimensionScores, string> = {
  sosReversed: '对性刺激的回避倾向',
  sexGuilt: '性相关内疚感',
  sexualShame: '性羞耻体验',
  sisOverSes: '性抑制相对优势'
};

const HIGH_DIMENSION_THRESHOLD = 0.65;

function generateInterpretation(sri: SRIResult, present: Record<keyof DimensionScores, boolean>): string[] {
  const level = SRI_LEVELS[sri.level];
  const interpretation = [
    `您的性压抑指数为 ${sri.totalScore} 分，处于「${level.label}」水平。`,
    `这表明您在性相关的心理体验方面${getInterpretationByLevel(sri.level)}。`
  ];

  const highDimensions = (Object.keys(DIMENSION_LABELS) as (keyof DimensionScores)[])
    .filter(key => present[key] && sri.dimensionScores[key] >= HIGH_DIMENSION_THRESHOLD)
    .map(key => DIMENSION_LABELS[key]);

  if (highDimensions.length > 0) {
    interpretation.push(`在以下维度上得分较高：${highDimensions.join('、')}。`);
  }

  return interpretation;
}

function getInterpretationByLevel(level: keyof typeof SRI_LEVELS): string {
  const descriptions = {
    'very-low': '表现出较少的性压抑，对性相关内容和体验相对开放和接受',
    'low': '在性心理方面相对健康，压抑程度较低',
    'moderate': '处于正常范围内，既不过分压抑也不过分开放',
    'high': '存在一定程度的性压抑，可能影响性体验和亲密关系',
    'very-high': '存在较明显的性压抑，建议寻求专业心理咨询师的帮助'
  };

  return descriptions[level];
}

function generateRecommendations(sri: SRIResult, present: Record<keyof DimensionScores, boolean>): string[] {
  const recommendations: string[] = [];
  const high = (key: keyof DimensionScores) => present[key] && sri.dimensionScores[key] >= HIGH_DIMENSION_THRESHOLD;

  if (sri.level === 'very-high' || sri.level === 'high') {
    recommendations.push('考虑与专业的性治疗师或心理咨询师交流，探讨性心理健康话题。');
    recommendations.push('尝试阅读一些关于性健康和性心理的科学读物，增进对性的科学认知。');
  }

  if (high('sexGuilt')) {
    recommendations.push('探索性内疚感的来源，可能与文化背景、家庭教育或宗教信念相关。');
  }

  if (high('sexualShame')) {
    recommendations.push('练习自我接纳和身体正念，建立与自己身体的积极关系。');
  }

  if (high('sisOverSes')) {
    recommendations.push('学习放松技巧和正念练习，减少性焦虑和过度控制。');
  }

  recommendations.push('与信任的伴侣或朋友开放地讨论性话题，减少孤立感。');
  recommendations.push('记住这不是诊断工具，结果仅供自我了解和反思使用。');

  return recommendations;
}
