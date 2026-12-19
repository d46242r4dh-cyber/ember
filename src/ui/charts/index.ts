/**
 * Ember charts: hand-rolled SVG, phone first, same tokens as the UI kit.
 *
 * TimeChart      one or more series over time or an ordered index (weight with a trend
 *                and goal, heart rate across a day, 30-day trends, estimated 1RM).
 * BarChart       vertical bars over days or weeks, optionally against a target line.
 * SegmentBar     one whole split into parts, with a legend of names, amounts and shares.
 * StageTimeline  spans on stepped rows along a time axis (a night's sleep stages).
 * Sparkline      a tiny inline trend with no axes, hidden from screen readers.
 *
 * Every chart measures its container, reads out values on hover, tap or
 * touch-drag (and arrow keys), and carries a "Show as table" twin. Put a chart
 * inside a Card; name the metric and its unit in the card (a .t-label caption
 * or a Figure), because charts print bare numbers.
 *
 * Colour: pass tokens, one meaning each: var(--ink) neutral, var(--ember) energy and
 * heart rate, var(--strain), var(--sleep), the macro colours, and the --sleep-N /
 * --zone-N ramps for ordered parts. Status colours are not series colours.
 *
 * scale.ts holds the pure helpers (scales, ticks, nearest point, paths) for
 * anything that needs to share the charts' maths.
 */
import './charts.css'

export { TimeChart, type TimeChartProps, type TimeSeries, type RefLine, type Band } from './TimeChart'
export { BarChart, type BarChartProps, type BarDatum } from './BarChart'
export { SegmentBar, type SegmentBarProps, type Segment } from './SegmentBar'
export { StageTimeline, type StageTimelineProps, type StageSpan } from './StageTimeline'
export { Sparkline, type SparklineProps } from './Sparkline'
export type { Point, YDomain } from './scale'
