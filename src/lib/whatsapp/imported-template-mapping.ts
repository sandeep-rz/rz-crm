import type { MessageTemplate } from '@/types';
import {
  positionalSlots,
  slotIdentity,
  type CatalogVariable,
} from './semantic-template';
import { isNamedVariable } from './template-validators';

export type MappingSlot = ReturnType<typeof positionalSlots>[number];

export type MappingPreviewPart = {
  text: string;
  mapped: boolean;
  slotId?: string;
};

const tokenPattern = () => /\{\{([1-9]\d*|[a-z_][a-z0-9_]*)\}\}/g;

function slotText(
  template: Pick<
    MessageTemplate,
    'header_type' | 'header_content' | 'body_text' | 'buttons'
  >,
  slot: MappingSlot
) {
  if (slot.component === 'HEADER') return template.header_content ?? '';
  if (slot.component === 'BUTTON') {
    const button = template.buttons?.[slot.button_index ?? -1];
    return button?.type === 'URL' ? button.url : '';
  }
  return template.body_text;
}

function slotForToken(
  slots: MappingSlot[],
  component: MappingSlot['component'],
  buttonIndex: number | undefined,
  key: string
) {
  return slots.find((slot) => {
    if (slot.component !== component) return false;
    if ((slot.button_index ?? undefined) !== buttonIndex) return false;
    if (slot.parameter_name) return slot.parameter_name === key;
    return !isNamedVariable(key) && slot.position === Number(key);
  });
}

function catalogLabel(
  catalog: CatalogVariable[],
  variableKey: string | undefined
) {
  if (!variableKey) return '';
  return (
    catalog.find((variable) => variable.variableKey === variableKey)?.label ??
    ''
  );
}

export function mappingPreviewParts(
  text: string,
  component: MappingSlot['component'],
  buttonIndex: number | undefined,
  slots: MappingSlot[],
  selection: Record<string, string>,
  catalog: CatalogVariable[]
): MappingPreviewPart[] {
  const parts: MappingPreviewPart[] = [];
  let last = 0;
  for (const match of text.matchAll(tokenPattern())) {
    if (match.index > last)
      parts.push({ text: text.slice(last, match.index), mapped: false });
    const slot = slotForToken(slots, component, buttonIndex, match[1]);
    const slotId = slot ? slotIdentity(slot) : undefined;
    const label = catalogLabel(catalog, slotId ? selection[slotId] : undefined);
    parts.push({
      text: label || match[0],
      mapped: Boolean(label),
      slotId,
    });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), mapped: false });
  return parts;
}

export function slotContext(
  template: Pick<
    MessageTemplate,
    'header_type' | 'header_content' | 'body_text' | 'buttons'
  >,
  slot: MappingSlot
) {
  const text = slotText(template, slot);
  const token = `{{${slot.parameter_name ?? slot.position}}}`;
  const index = text.indexOf(token);
  if (index < 0) return token;
  const lineStart = text.lastIndexOf('\n', index) + 1;
  const nextBreak = text.indexOf('\n', index);
  const lineEnd = nextBreak === -1 ? text.length : nextBreak;
  return text.slice(lineStart, lineEnd).trim() || token;
}

export function mappingSlots(template: MessageTemplate) {
  return positionalSlots(template);
}
