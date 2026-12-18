/**
 * Ember UI kit. Feature code composes these; it does not restyle them.
 *
 * Layout      Screen (page scaffold), Section (titled block under a thick rule),
 *             Rule, and the helper classes .stack / .cluster / .split / .grid-2.
 * Actions     Button (primary = solid ink, one per view), IconButton, Chip.
 * Input       TextField, NumberField / NumberInput, TextAreaField, SelectField,
 *             Segmented, Toggle + SettingRow, Stepper.
 * Data        Figure (headline number), Stats + Stat (small figures in a row),
 *             Row / Rows (label lines), ListRow (tappable line), Meter, MacroRow, Tag.
 * Navigation  DaySwitcher (previous / pick / next day).
 * Overlays    Sheet (one task, rises from the bottom), useConfirm, useToast.
 * Status      Banner, EmptyState, Spinner, Skeleton.
 * Media       Photo, usePhotoUrl.
 *
 * Type roles are classes: .t-display .t-title .t-h2 .t-h3 .t-label .t-lead
 * .t-small .t-micro, plus .t-num (tabular figures), .t-muted, .t-faint.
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
export { Rule, Row, Rows, ListRow, Section, Figure, Stats, Stat, Meter, MacroRow, Tag, Chip, MACRO_COLOR, MACRO_LABEL, type MacroKey, type FigureProps } from './data'
export { DaySwitcher, type DaySwitcherProps } from './DaySwitcher'
export { Photo, usePhotoUrl } from './Photo'
export { Screen, type ScreenProps } from './layout'
