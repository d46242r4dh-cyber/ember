/**
 * Ember UI kit. Feature code composes these; it does not restyle them.
 *
 * The look: dark, calm and rounded. A near-black page, charcoal cards, one
 * ember accent, big tight numerals, ring gauges for share-of-target numbers.
 *
 * Layout      Screen (page scaffold with a translucent top bar), Section (title + card),
 *             Card, Rule (thin divider), and the helper classes
 *             .stack / .stack--tight / .stack--loose / .cluster / .split / .grid-2 / .grow.
 * Actions     Button (primary = solid light pill, one per view; ember = the one
 *             "do the main thing" action), IconButton, Chip.
 * Input       TextField, NumberField / NumberInput, TextAreaField, SelectField,
 *             Segmented, Toggle + SettingRow, Stepper.
 * Data        Ring (circular gauge), Dial (ring + number + caption; row them in .dials),
 *             Figure (headline number), Tile (one metric in a card), Stats + Stat
 *             (small figures in a row), Row / Rows (label lines), ListRow (tappable
 *             line), Meter, MacroRow, Tag.
 * Navigation  DaySwitcher (previous / pick / next day).
 * Overlays    Sheet (one task, rises from the bottom), useConfirm, useToast.
 * Status      Banner, EmptyState, Spinner, Skeleton.
 * Media       Photo, usePhotoUrl.
 *
 * Type roles are classes: .t-display .t-title .t-h2 .t-h3 .t-lead .t-small
 * .t-micro, .t-label (small uppercase caption for a metric), plus .t-num
 * (tabular figures), .t-muted, .t-faint.
 *
 * Colour roles are CSS variables (see styles/tokens.css): --ember (brand, energy,
 * calories), --strain (training load), --sleep, --good / --warn / --critical
 * (status, always with words), --protein / --carbs / --fat.
 */
import './ui.css'

export { Button, IconButton, type ButtonProps, type IconButtonProps } from './Button'
export {
  Field,
  TextField,
  NumberInput,
  NumberField,
  TextAreaField,
  SelectField,
  Segmented,
  Toggle,
  SettingRow,
  Stepper,
  type SelectOption,
  type NumberInputProps,
  type NumberFieldProps,
} from './fields'
export { Sheet, useScrollLock, useFocusTrap, type SheetProps } from './Sheet'
export {
  ToastProvider,
  useToast,
  ConfirmProvider,
  useConfirm,
  FeedbackProviders,
  Spinner,
  Skeleton,
  EmptyState,
  Banner,
  type ToastOptions,
  type ConfirmOptions,
  type BannerKind,
} from './feedback'
export {
  Card,
  Rule,
  Row,
  Rows,
  ListRow,
  Section,
  Figure,
  Stats,
  Stat,
  Tile,
  Ring,
  Dial,
  Meter,
  MacroRow,
  Tag,
  Chip,
  MACRO_COLOR,
  MACRO_LABEL,
  type MacroKey,
  type FigureProps,
  type CardProps,
  type SectionProps,
  type TileProps,
  type RingProps,
  type DialProps,
  type TagTone,
} from './data'
export { DaySwitcher, type DaySwitcherProps } from './DaySwitcher'
export { Photo, usePhotoUrl } from './Photo'
export { Screen, type ScreenProps } from './layout'
