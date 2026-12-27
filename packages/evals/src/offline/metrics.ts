/** Precision/recall style aggregates shared by the offline eval modules. */

export interface BinaryLabel {
  expected: boolean;
  predicted: boolean;
}

export interface ClassificationMetrics {
  actual: number;
  predicted: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  falsePositiveRate: number | null;
}

export function classificationMetrics(labels: readonly BinaryLabel[]): ClassificationMetrics {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const label of labels) {
    if (label.expected && label.predicted) tp += 1;
    else if (!label.expected && label.predicted) fp += 1;
    else if (label.expected && !label.predicted) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  const falsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : null;
  return {
    actual: tp + fn,
    predicted: tp + fp,
    tp,
    fp,
    fn,
    tn,
    precision,
    recall,
    f1,
    falsePositiveRate,
  };
}

export function roundMetric(value: number | null, digits = 4): number | null {
  if (value === null) return null;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
