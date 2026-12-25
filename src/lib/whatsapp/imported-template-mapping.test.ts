import { describe, expect, it } from 'vitest';
import {
  mappingPreviewParts,
  mappingSlots,
  slotContext,
} from './imported-template-mapping';
import type { CatalogVariable } from './semantic-template';
import type { MessageTemplate } from '@/types';

const catalog: CatalogVariable[] = [
  {
    variableKey: 'contact.first_name',
    label: 'Contact first name',
    previewValue: 'Sandeep',
    isActive: true,
    category: 'contact',
    sortOrder: 1,
  },
];

const template = {
  body_text:
    'Welcome {{1}} to our tribe,\n\nYou have chosen an amazing stay with\nRukiye Zara',
  header_type: 'text',
  header_content: 'Booking {{2}}',
  buttons: [{ type: 'URL', text: 'Open', url: 'https://example.com/{{3}}' }],
} as MessageTemplate;

describe('imported template mapping preview', () => {
  it('shows each placeholder inside its original sentence', () => {
    const slots = mappingSlots(template);
    expect(slotContext(template, slots[0])).toBe('Booking {{2}}');
    expect(slotContext(template, slots[1])).toBe('Welcome {{1}} to our tribe,');
    expect(slotContext(template, slots[2])).toBe('https://example.com/{{3}}');
  });

  it('live-fills mapped labels without changing unmapped placeholders', () => {
    const slots = mappingSlots(template);
    const bodySlot = slots.find((slot) => slot.component === 'BODY')!;
    const parts = mappingPreviewParts(
      template.body_text,
      'BODY',
      undefined,
      slots,
      { [`BODY::${bodySlot.position}`]: 'contact.first_name' },
      catalog
    );
    expect(parts.map((part) => part.text).join('')).toContain(
      'Welcome Contact first name to our tribe,'
    );
    expect(
      mappingPreviewParts(
        template.header_content ?? '',
        'HEADER',
        undefined,
        slots,
        {},
        catalog
      )
        .map((part) => part.text)
        .join('')
    ).toBe('Booking {{2}}');
  });
});
