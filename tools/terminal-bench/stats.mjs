/* eslint-disable @typescript-eslint/explicit-function-return-type */
export function summary(values) {
  if (!values.length) return null
  const sorted = values.slice().sort((a, b) => a - b)
  const quantile = (q) => Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(3))
  return {
    n: values.length,
    p50: quantile(0.5),
    p95: quantile(0.95),
    p99: quantile(0.99),
    max: quantile(1)
  }
}
