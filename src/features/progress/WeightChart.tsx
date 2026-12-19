import { useMemo, useState } from 'react'
import { addDays, formatMonthDay, startOfDayMs, toISODate } from '@/lib/dates'
import type { TrendPoint } from '@/lib/nutrition/trend'
import type { ISODate, UnitSystem } from '@/lib/types'
import { formatNumber, kgToLb, weightUnit } from '@/lib/units'
import { Figure, Segmented } from '@/ui'
import { TimeChart, type TimeSeries } from '@/ui/charts'
import { filterRange, formatSigned, projectionHorizonDays, projectionLine, RANGE_OPTIONS, type ChartRange } from './logic'

/** The x axis never spans less than this many days. */
const MIN_SPAN_DAYS = 14

export interface WeightChartProps {
  /** Daily trend from the first weigh-in to today. */
  trend: readonly TrendPoint[]
  /** Measured pace, signed kg per week, once it is confident; null until then, and no dashed line is drawn. */
  weeklyRateKg: number | null
  /** Goal weight, or the weight being kept; undefined when none is set. */
  goalKg: number | undefined
  /** False when the goal is to keep a weight: the projection then has nothing to stop at. */
  stopAtGoal: boolean
  units: UnitSystem
  today: ISODate
}

/** Weigh-ins as dots, the trend as a line, the goal as a reference line and the measured pace carried forward as a dashed line. */
export function WeightChart({ trend, weeklyRateKg, goalKg, stopAtGoal, units, today }: WeightChartProps) {
  const [range, setRange] = useState<ChartRange>('3m')
  const unit = weightUnit(units)

  const view = useMemo(() => {
    const shown = filterRange(trend, range, today)
    const toUnit = (kg: number) => (units === 'imperial' ? kgToLb(kg) : kg)
    const first = shown[0]
    const last = shown[shown.length - 1]
    const projection = last
      ? projectionLine({
          today,
          fromKg: last.trendKg,
          weeklyRateKg,
          targetKg: stopAtGoal ? goalKg : undefined,
          horizonDays: projectionHorizonDays(range, shown.length),
        })
      : []
    const series: TimeSeries[] = [
      { id: 'weigh-ins', label: 'Weigh-ins', kind: 'dots', color: 'var(--ink-3)', points: shown.filter((p) => p.kg !== null).map((p) => ({ x: startOfDayMs(p.date), y: p.kg === null ? null : toUnit(p.kg) })) },
      { id: 'trend', label: 'Trend', kind: 'line', points: shown.map((p) => ({ x: startOfDayMs(p.date), y: toUnit(p.trendKg) })) },
    ]
    // A projection of one point is no line; two or more are drawn.
    if (projection.length > 1) {
      series.push({ id: 'projection', label: 'On this pace', kind: 'dashed', color: 'var(--ink-2)', points: projection.map((p) => ({ x: startOfDayMs(p.date), y: toUnit(p.kg) })) })
    }
    // At least two weeks across, so the first few weigh-ins get a day axis instead of an hour axis.
    const lastSeries = series[series.length - 1]?.points
    const endX = lastSeries?.[lastSeries.length - 1]?.x ?? startOfDayMs(today)
    const startX = Math.min(first ? startOfDayMs(first.date) : endX, startOfDayMs(addDays(toISODate(endX), -MIN_SPAN_DAYS)))
    return {
      series,
      xDomain: [startX, endX] as const,
      projected: projection.length > 1,
      first,
      last,
      changeKg: first && last ? last.trendKg - first.trendKg : 0,
      refLines: goalKg === undefined ? [] : [{ y: toUnit(goalKg), label: stopAtGoal ? 'Goal' : 'Keeping' }],
    }
  }, [trend, range, today, units, weeklyRateKg, goalKg, stopAtGoal])

  const { first, last } = view
  const rangeName = RANGE_OPTIONS.find((o) => o.value === range)?.label.toLowerCase() ?? ''

  return (
    <div className="progress-block">
      {first && last ? (
        <Figure
          size="md"
          label={`Trend change since ${formatMonthDay(first.date)}`}
          value={formatSigned(units === 'imperial' ? kgToLb(view.changeKg) : view.changeKg, 1)}
          unit={unit}
          note={`${formatNumber(units === 'imperial' ? kgToLb(first.trendKg) : first.trendKg, 1)} to ${formatNumber(units === 'imperial' ? kgToLb(last.trendKg) : last.trendKg, 1)} ${unit}`}
        />
      ) : null}
      {/* Keyed on having data: the chart measures its width only when it mounts with something to draw. */}
      <TimeChart
        key={view.first ? 'data' : 'empty'}
        ariaLabel={`Body weight in ${unit === 'kg' ? 'kilograms' : 'pounds'}, ${range === 'all' ? 'all weigh-ins' : `last ${rangeName}`}, with the trend, the goal and where this pace leads`}
        series={view.series}
        xDomain={view.xDomain}
        refLines={view.refLines}
        formatY={(y) => formatNumber(y, 1)}
        xLabel="Day"
        height={220}
        emptyText="No weigh-ins in this range. Try a longer one."
      />
      <Segmented label="Range of the weight chart" value={range} options={RANGE_OPTIONS} onChange={setRange} />
      <p className="progress-note">The line smooths out daily swings from water and food, so it shows the real direction.{view.projected ? ' The dashed part is where your current pace leads.' : ''}</p>
    </div>
  )
}
