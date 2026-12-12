/**
 * Compatibility barrel for app-owned UI primitives and domain controls.
 * Prefer importing directly from `./primitives/*`, `./stage/StageChrome`, or `./body/SteplessWheel` in new modules.
 */
export { ActionButton, ExternalLink, IconButton } from "./primitives/Button";
export { AmbientAura, type AmbientAuraTone, type AmbientAuraVariant } from "./primitives/AmbientAura";
export { DeckDisclosure, DeckEmptyState, DeckSection, DeckStatTile } from "./primitives/Deck";
export { CheckboxChip, CheckboxRow, SwitchRow, TextField, ToggleSwitch } from "./primitives/Field";
export { UiIcon, type UiIconName, type UiIconTone } from "./primitives/Icon";
export {
  AppDialog,
  LightToast,
  LoadingIndicator,
  Panel,
  ToastDiagnosticDialog,
} from "./primitives/Overlay";
export { SelectField } from "./primitives/Select";
export { HorizontalValueSlider, VerticalPitchSlider } from "./primitives/Slider";
export {
  displayCutoutInsets,
  effectiveSafeInsets,
  setDisplayCutoutInsets,
} from "./primitives/display-cutout";
export {
  LiveVoiceButton,
  ResponsePanel,
  ResponsePreview,
  WakeGuideBar,
  WaveOrnament,
} from "./stage/StageChrome";
export { SteplessWheel } from "./body/SteplessWheel";
