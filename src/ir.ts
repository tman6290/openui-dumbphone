// The intermediate form between an OpenUI element tree and a keypad screen.
// A Screen is a run of blocks. Text flows; everything else becomes a numbered option.

export interface Rules {
  required?: boolean;
  email?: boolean;
  url?: boolean;
  numeric?: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export type FieldKind = "text" | "number" | "choice" | "multi" | "date" | "daterange";

export interface FieldSpec {
  name: string;
  label: string;
  hint?: string;
  kind: FieldKind;
  /** OpenUI component the field came from (Input, Select, ...), reported back with the value. */
  componentType: string;
  options?: { value: string; label: string }[];
  /** How a multi-choice value is stored: CheckBoxGroup keeps a record, Chips keeps an array. */
  multiShape?: "record" | "array";
  /** Slider stores number[]. */
  numberAsArray?: boolean;
  rules: Rules;
  defaultValue?: unknown;
}

export interface ButtonSpec {
  label: string;
  action?: unknown;
}

export interface FormSpec {
  name?: string;
  title: string;
  fields: FieldSpec[];
  buttons: ButtonSpec[];
}

export type Block =
  | { k: "text"; text: string }
  | { k: "link"; label: string; screen: Screen; /** A Card. The first one on a screen is shown in place: it is the answer. */ card?: boolean }
  | { k: "action"; label: string; action?: unknown; formName?: string }
  | { k: "form"; label: string; form: FormSpec };

export interface Screen {
  title?: string;
  blocks: Block[];
}
