// OpenUI element tree -> keypad Screen.
//
// Every component in the standard OpenUI library has a mapping here. Anything the
// library gains later falls through to a generic mapping that keeps its text.

import type { Block, ButtonSpec, FieldSpec, FormSpec, Rules, Screen } from "./ir.js";
import { markdownToLines, plain } from "./markdown.js";

export interface El {
  type: "element";
  typeName: string;
  props: Record<string, any>;
  partial?: boolean;
}

export const isEl = (v: unknown): v is El =>
  !!v && typeof v === "object" && (v as any).type === "element" && typeof (v as any).typeName === "string";

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);
const str = (v: unknown): string =>
  v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";

const text = (t: string): Block => ({ k: "text", text: t });
const texts = (lines: string[]): Block[] => lines.filter((l) => l && l.trim()).map(text);

interface Ctx {
  formName?: string;
}

// ---------- numbers and charts ----------

function fmt(n: unknown): string {
  if (typeof n !== "number" || !isFinite(n)) return str(n) || "-";
  const abs = Math.abs(n);
  if (abs >= 1e9) return trim(n / 1e9) + "B";
  if (abs >= 1e6) return trim(n / 1e6) + "M";
  if (abs >= 1e4) return trim(n / 1e3) + "k";
  return trim(n);
}
function trim(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

const BAR_WIDTH = 8;
function bars(labels: unknown[], values: unknown[], suffix = ""): string[] {
  const nums = values.map((v) => (typeof v === "number" && isFinite(v) ? v : 0));
  const max = Math.max(...nums.map(Math.abs), 0);
  return labels.map((label, i) => {
    const v = nums[i] ?? 0;
    const len = max > 0 ? Math.max(v !== 0 ? 1 : 0, Math.round((Math.abs(v) / max) * BAR_WIDTH)) : 0;
    return `${str(label)} ${"=".repeat(len)} ${fmt(values[i])}${suffix}`.replace(/\s+/g, " ");
  });
}

function seriesChart(p: Record<string, any>): Block[] {
  const labels = arr(p.labels);
  const series = arr(p.series).filter(isEl);
  const out: string[] = [];
  const axis = [str(p.yLabel), str(p.xLabel)].filter(Boolean).join(" by ");
  if (axis) out.push(axis);
  for (const s of series) {
    if (series.length > 1 || !axis) out.push(str(s.props.category) + ":");
    out.push(...bars(labels, arr(s.props.values)));
  }
  return texts(out);
}

function shareChart(p: Record<string, any>): Block[] {
  const labels = arr(p.labels);
  const values = arr(p.values).map((v) => (typeof v === "number" ? v : 0));
  const total = values.reduce((a, b) => a + b, 0);
  if (!total) return texts(bars(labels, values));
  return texts(bars(labels, values.map((v) => Math.round((v / total) * 100)), "%"));
}

// ---------- inline pieces (things that read as one line) ----------

/** One-line reading of a small element or value. */
export function oneLine(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (!isEl(v)) {
    if (Array.isArray(v)) return v.map(oneLine).filter(Boolean).join(", ");
    if (typeof v === "object") return "";
    return str(v);
  }
  const p = v.props ?? {};
  switch (v.typeName) {
    case "Text":
    case "BoldText":
      return [str(p.value), str(p.subtext)].filter(Boolean).join(" ");
    case "IconText":
    case "ImageText":
    case "ImageTextLarge":
      return [str(p.title), str(p.subtitle)].filter(Boolean).join(" - ");
    case "MetricIndicatorInline":
    case "MetricIndicatorWithStrikethrough": {
      const t = p.trend && typeof p.trend === "object" ? `${p.trend.direction === "down" ? "-" : "+"}${fmt(p.trend.value)}%` : "";
      const was = p.previousValue ? `(was ${str(p.previousValue)})` : "";
      return [str(p.value), was, t, str(p.subtext)].filter(Boolean).join(" ");
    }
    case "Tag":
      return str(p.text);
    case "TagBlock":
      return arr(p.tags).map((t) => `[${oneLine(t)}]`).join(" ");
    case "Icon":
    case "Separator":
      return "";
    case "Image":
    case "ImageBlock":
      return p.alt ? `[img: ${str(p.alt)}]` : "";
    case "Button":
    case "IconButton":
      return str(p.label ?? p.name);
    case "TextContent":
      return plain(p.text);
    case "MarkDownRenderer":
      return plain(p.textMarkdown);
    case "CardHeader":
      return [str(p.title), str(p.subtitle)].filter(Boolean).join(" - ");
    case "InlineHeader":
      return [str(p.heading), str(p.description)].filter(Boolean).join(" - ");
    case "Label":
      return str(p.text);
    default:
      return flattenText(compileNode(v, {})).join(" ");
  }
}

function pair(r: any): string {
  if (!r || typeof r !== "object") return "";
  const l = oneLine(r.left), rr = oneLine(r.right);
  return l && rr ? `${l}: ${rr}` : l || rr;
}

// ---------- forms ----------

function rulesOf(v: unknown): Rules {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rules) : {};
}

const optionList = (items: unknown, valueKey: string, labelKey: string) =>
  arr(items)
    .filter(isEl)
    .filter((i) => !i.props.disabled)
    .map((i) => ({
      value: str(i.props[valueKey]) || str(i.props[labelKey]),
      label: [str(i.props[labelKey]) || str(i.props[valueKey]), i.typeName === "OptionCard" ? str(i.props.subtitle) : ""]
        .filter(Boolean)
        .join(" - "),
    }))
    .filter((o) => o.label);

/** FormControl or a bare input -> a field the wizard can ask for. null when it cannot be asked on a keypad. */
export function fieldOf(node: El): FieldSpec | null {
  let label = "", hint: string | undefined;
  let input: El = node;
  if (node.typeName === "FormControl") {
    label = isEl(node.props.label) ? oneLine(node.props.label) : str(node.props.label);
    hint = str(node.props.hint) || undefined;
    if (!isEl(node.props.input)) return null;
    input = node.props.input;
  }
  const p = input.props ?? {};
  const name = str(p.name);
  if (!name) return null;
  const base = { name, label: label || str(p.label) || str(p.placeholder) || name, hint, componentType: input.typeName, rules: rulesOf(p.rules) };
  switch (input.typeName) {
    case "Input": {
      const numeric = p.type === "number" || base.rules.numeric;
      const rules = { ...base.rules };
      if (p.type === "email") rules.email = true;
      if (p.type === "url") rules.url = true;
      return { ...base, rules, kind: numeric ? "number" : "text", hint: hint ?? (str(p.placeholder) && str(p.placeholder) !== base.label ? str(p.placeholder) : undefined) };
    }
    case "TextArea":
      return { ...base, kind: "text", hint: hint ?? (str(p.placeholder) || undefined) };
    case "Select":
      return { ...base, kind: "choice", options: optionList(p.items, "value", "label") };
    case "RadioGroup":
      return { ...base, kind: "choice", options: optionList(p.items, "value", "label"), defaultValue: p.defaultValue };
    case "CheckBoxGroup":
    case "SwitchGroup":
      return { ...base, kind: "multi", multiShape: "record", options: optionList(p.items, "name", "label") };
    case "Chips":
      return p.type === "multiple"
        ? { ...base, kind: "multi", multiShape: "array", options: optionList(p.items, "value", "label") }
        : { ...base, kind: "choice", options: optionList(p.items, "value", "label") };
    case "OptionCards":
      return p.type === "multiple"
        ? { ...base, kind: "multi", multiShape: "array", options: optionList(p.items, "value", "title") }
        : { ...base, kind: "choice", options: optionList(p.items, "value", "title") };
    case "DatePicker":
      return { ...base, kind: p.mode === "range" ? "daterange" : "date" };
    case "Slider":
      return {
        ...base,
        label: label || str(p.label) || name,
        kind: "number",
        numberAsArray: true,
        rules: { ...base.rules, min: typeof p.min === "number" ? p.min : base.rules.min, max: typeof p.max === "number" ? p.max : base.rules.max },
      };
    default:
      return null;
  }
}

const INPUTS = new Set(["Input", "TextArea", "Select", "RadioGroup", "CheckBoxGroup", "SwitchGroup", "Chips", "OptionCards", "DatePicker", "Slider"]);

function buttonsOf(v: unknown): ButtonSpec[] {
  if (!isEl(v)) return [];
  if (v.typeName === "Button") return [{ label: str(v.props.label) || "OK", action: v.props.action }];
  if (v.typeName === "Buttons") return arr(v.props.buttons).flatMap(buttonsOf);
  return [];
}

function formOf(node: El): FormSpec {
  const p = node.props ?? {};
  const fields = arr(p.fields).filter(isEl).map(fieldOf).filter((f): f is FieldSpec => !!f);
  const buttons = buttonsOf(p.buttons);
  return { name: str(p.name) || undefined, title: buttons[0]?.label ?? "Continue", fields, buttons: buttons.length ? buttons : [{ label: "Submit" }] };
}

// ---------- the mapping ----------

/** A titled group becomes one option that opens its own screen. */
function section(title: string, blocks: Block[]): Block[] {
  if (!title) return blocks;
  if (!blocks.length) return [text(title)];
  return [{ k: "link", label: title, screen: { title, blocks } }];
}

function children(list: unknown, ctx: Ctx): Block[] {
  return arr(list).flatMap((c) => compileNode(c, ctx));
}

function cardBlock(node: El, ctx: Ctx): Block[] {
  const p = node.props ?? {};
  const items = arr(p.items).filter(isEl);
  const out: Block[] = [];
  for (const item of items) {
    const ip = item.props ?? {};
    let title = "", body: Block[] = [];
    switch (item.typeName) {
      case "SnippetCardItem":
        title = [oneLine(ip.lhs), oneLine(ip.rhs)].filter(Boolean).join(": ");
        break;
      case "OverviewCardItem":
        title = [oneLine(ip.top), oneLine(ip.bottom)].filter(Boolean).join(": ");
        break;
      case "ContextCardItem":
        title = oneLine(ip.title);
        body = texts(markdownToLines(ip.body));
        break;
      case "VisualCardItem":
        title = [oneLine(ip.tag), oneLine(ip.body)].filter(Boolean).join(": ");
        break;
      case "CompositeCardItem": {
        title = oneLine(ip.header);
        body = arr(ip.body).flatMap((b) => compileNode(b, ctx));
        const f = ip.footer && typeof ip.footer === "object" ? ip.footer : {};
        const price = oneLine(f.price);
        if (price) body.push(text(price));
        body.push(...compileNode(f.button, ctx));
        if (!title && body[0]?.k === "text") title = (body.shift() as { text: string }).text;
        break;
      }
      default:
        title = oneLine(item);
    }
    if (p.action && title) {
      // A block-level action makes each card a button.
      if (body.length) out.push({ k: "link", label: title, screen: { title, blocks: [...body, { k: "action", label: "Choose", action: p.action }] } });
      else out.push({ k: "action", label: title, action: p.action });
    } else out.push(...section(title, body));
  }
  return out;
}

function table(node: El, ctx: Ctx): Block[] {
  const cols = arr(node.props?.columns).filter(isEl);
  if (!cols.length) return [];
  const data = cols.map((c) => arr(c.props.data));
  const labels = cols.map((c) => str(c.props.label));
  const rows = Math.max(0, ...data.map((d) => d.length));
  const out: Block[] = [];
  const cell = (c: number, r: number) => data[c][r];
  const isAction = (v: unknown) => isEl(v) && (v.typeName === "Button" || v.typeName === "IconButton" || v.typeName === "Buttons");
  const plainCols = cols.map((_, c) => !data[c].some(isAction));
  if (cols.length <= 2 && plainCols.every(Boolean)) {
    if (cols.length === 2) out.push(text(`${labels[0]} / ${labels[1]}`));
    else if (labels[0]) out.push(text(labels[0] + ":"));
    for (let r = 0; r < rows; r++) out.push(text(cols.map((_, c) => oneLine(cell(c, r)) || "-").join(": ")));
    return out;
  }
  for (let r = 0; r < rows; r++) {
    const title = oneLine(cell(0, r)) || `Row ${r + 1}`;
    const body: Block[] = [];
    for (let c = 1; c < cols.length; c++) {
      const v = cell(c, r);
      if (isAction(v)) body.push(...compileNode(v, ctx));
      else {
        const s = oneLine(v);
        if (s) body.push(text(labels[c] ? `${labels[c]}: ${s}` : s));
      }
    }
    out.push(...section(title, body));
  }
  return out;
}

export function compileNode(v: unknown, ctx: Ctx): Block[] {
  if (Array.isArray(v)) return children(v, ctx);
  if (!isEl(v)) return typeof v === "string" || typeof v === "number" ? texts(markdownToLines(v)) : [];
  const p = v.props ?? {};
  switch (v.typeName) {
    case "Stack":
      return children(p.children, ctx);
    case "Card": {
      const kids = arr(p.children);
      const head = kids[0];
      if (isEl(head) && (head.typeName === "CardHeader" || head.typeName === "InlineHeader")) {
        const title = str(head.props.title ?? head.props.heading);
        const sub = str(head.props.subtitle ?? head.props.description);
        const rest = children(kids.slice(1), ctx);
        // A card that is only a header is a heading, not something to open.
        if (!rest.length) return texts([title, ...markdownToLines(sub)]);
        const body = [...texts(markdownToLines(sub)), ...rest];
        if (!title) return body;
        return [{ k: "link", label: title, screen: { title, blocks: body }, card: true }];
      }
      return children(kids, ctx);
    }
    case "CardHeader":
      return texts([str(p.title), ...markdownToLines(p.subtitle)]);
    case "InlineHeader":
      return texts([str(p.heading), ...markdownToLines(p.description)]);
    case "TextContent":
      return texts(markdownToLines(p.text));
    case "MarkDownRenderer":
      return texts(markdownToLines(p.textMarkdown));
    case "Callout":
    case "TextCallout": {
      if (p.visible === false) return [];
      const mark = p.variant === "error" || p.variant === "danger" || p.variant === "warning" ? "! " : "";
      const t = [str(p.title), plain(p.description)].filter(Boolean).join(": ");
      return t ? [text(mark + t)] : [];
    }
    case "CodeBlock":
      return texts(str(p.codeString).split("\n"));
    case "Image":
    case "ImageBlock":
      return texts([oneLine(v)]);
    case "ImageGallery":
      return texts(arr(p.images).map((i) => (i?.alt || i?.details ? `[img: ${str(i.alt) || str(i.details)}]` : "")));
    case "Separator":
    case "Icon":
      return [];

    case "Tabs":
    case "Accordion":
      return arr(p.items).filter(isEl).flatMap((i) => section(str(i.props.trigger) || str(i.props.value), children(i.props.content, ctx)));
    case "TabItem":
    case "AccordionItem":
      return section(str(p.trigger), children(p.content, ctx));
    case "Steps":
      return arr(p.items).filter(isEl).flatMap((s, i) => section(`${i + 1}) ${str(s.props.title)}`, texts(markdownToLines(s.props.details))));
    case "Carousel":
      return arr(p.children).flatMap((slide, i) => {
        const body = children(slide, ctx);
        const first = body[0];
        if (first?.k === "text") return section(first.text, body.slice(1));
        return section(`Item ${i + 1}`, body);
      });
    case "Modal":
      return section(str(p.title) || "Open", children(p.children, ctx));

    case "Table":
    case "EditableTable":
      if (v.typeName === "EditableTable") {
        const cols = arr(p.columns), rows = arr(p.data);
        return rows.flatMap((r, i) => {
          const vals = arr(r?.values);
          const title = str(vals[0]) || `Row ${i + 1}`;
          return section(title, texts(vals.slice(1).map((val, c) => `${str(cols[c + 1]?.header) || str(cols[c + 1]?.key)}: ${str(val)}`)));
        });
      }
      return table(v, ctx);

    case "BarChart":
    case "LineChart":
    case "AreaChart":
    case "RadarChart":
    case "HorizontalBarChart":
      return seriesChart(p);
    case "PieChart":
    case "RadialChart":
    case "SingleStackedBarChart":
      return shareChart(p);
    case "ScatterChart":
      return arr(p.datasets).filter(isEl).flatMap((d) =>
        texts([str(d.props.name) + ":", ...arr(d.props.points).filter(isEl).map((pt) => `(${fmt(pt.props.x)}, ${fmt(pt.props.y)})`)]),
      );

    case "Form": {
      const form = formOf(v);
      if (!form.fields.length) return form.buttons.map((b) => ({ k: "action", label: b.label, action: b.action, formName: form.name }));
      return [{ k: "form", label: form.title, form }];
    }
    case "FormControl": {
      const f = fieldOf(v);
      return f ? [{ k: "form", label: `Set ${f.label}`, form: { name: ctx.formName, title: f.label, fields: [f], buttons: [] } }] : [];
    }
    case "Buttons":
      return children(p.buttons, ctx);
    case "Button":
      return p.label ? [{ k: "action", label: str(p.label), action: p.action, formName: ctx.formName }] : [];
    case "IconButton":
      return p.name ? [{ k: "action", label: str(p.name), action: p.action, formName: ctx.formName }] : [];

    case "TagBlock":
    case "Tag":
      return texts([oneLine(v)]);
    case "EntityList":
      return texts([pair(p.header), ...arr(p.rows).map(pair), pair(p.footer)]);
    case "ListBlock":
      return arr(p.items).filter(isEl).flatMap((item, i) => {
        const ip = item.props ?? {};
        const title = str(ip.title), sub = str(ip.subtitle);
        if (ip.action) {
          if (!sub) return [{ k: "action", label: title, action: ip.action } as Block];
          return section(title, [text(sub), { k: "action", label: str(ip.actionLabel) || "Choose", action: ip.action }]);
        }
        const mark = "-";
        return [text(sub ? `${mark} ${title}: ${plain(sub)}` : `${mark} ${title}`)];
      });

    case "SnippetCardBlock":
    case "OverviewCardBlock":
    case "ContextCardBlock":
    case "CompositeCardBlock":
    case "VisualCardBlock":
      return cardBlock(v, ctx);

    case "Text":
    case "BoldText":
    case "IconText":
    case "ImageText":
    case "ImageTextLarge":
    case "MetricIndicatorInline":
    case "MetricIndicatorWithStrikethrough":
    case "Label":
      return texts([oneLine(v)]);

    default: {
      if (INPUTS.has(v.typeName)) {
        const f = fieldOf(v);
        return f ? [{ k: "form", label: `Set ${f.label}`, form: { name: ctx.formName, title: f.label, fields: [f], buttons: [] } }] : [];
      }
      // A component this renderer has never seen: keep its words, in prop order.
      return Object.values(p).flatMap((val) => compileNode(val, ctx));
    }
  }
}

// ---------- shaping for a small screen ----------

function flattenText(blocks: Block[]): string[] {
  return blocks.flatMap((b) =>
    b.k === "text" ? [b.text] : b.k === "link" ? [b.label + ":", ...flattenText(b.screen.blocks)] : [b.label],
  );
}

const onlyText = (blocks: Block[]) => blocks.every((b) => b.k === "text");
const textLen = (blocks: Block[]) => blocks.reduce((n, b) => n + (b.k === "text" ? b.text.length + 1 : b.label.length + 3), 0);

/**
 * Decide what deserves its own screen. Sections that fit on the current screen are
 * opened in place; a screen holding a single section becomes that section.
 */
export function shape(screen: Screen, budget: number, settle = true): Screen {
  let blocks = screen.blocks.map((b) => (b.k === "link" ? { ...b, screen: shape(b.screen, budget, settle) } : b));
  // The first card is the answer itself, so it is shown at once, not hidden behind a digit.
  // This holds while the response is still arriving too: the first card stays the first.
  const lead = blocks.find((b): b is Extract<Block, { k: "link" }> => b.k === "link" && b.card === true);
  if (lead) blocks = blocks.flatMap((b) => (b === lead ? [...(lead.label && lead.label !== screen.title ? [text(lead.label)] : []), ...lead.screen.blocks] : [b]));
  // While the response is still arriving, sections keep their own screens so the
  // menu does not rearrange itself between two keypresses.
  if (!settle) return { ...screen, blocks };

  const links = blocks.filter((b): b is Extract<Block, { k: "link" }> => b.k === "link");
  if (links.length === 1 && blocks.filter((b) => b.k !== "text").length === 1) {
    // One section plus loose text: nothing to choose between, so open it.
    const link = links[0];
    blocks = blocks.flatMap((b) => (b === link ? [...(link.label && !screen.title ? [text(link.label)] : []), ...link.screen.blocks] : [b]));
  } else if (links.length > 1 && links.every((l) => onlyText(l.screen.blocks))) {
    const inlined = blocks.flatMap((b) =>
      b.k === "link" ? [text(b.screen.blocks.length ? `${b.label}: ${b.screen.blocks.map((t) => (t as any).text).join(" ")}` : b.label)] : [b],
    );
    if (textLen(inlined) + (screen.title?.length ?? 0) <= budget) blocks = inlined;
  }
  // Drop a leading line that repeats the title.
  if (screen.title && blocks[0]?.k === "text" && blocks[0].text === screen.title) blocks = blocks.slice(1);
  return { ...screen, blocks };
}

export function compile(root: unknown, budget: number, settle = true): Screen {
  return shape({ blocks: compileNode(root, {}) }, budget, settle);
}
