// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImportedTemplateMappingDialog } from './imported-template-mapping-dialog';
import type { CatalogVariable } from '@/lib/whatsapp/semantic-template';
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
  id: 'tpl',
  name: 'booking_confirm',
  body_text:
    'Welcome {{1}} to our tribe,\n\nYou have chosen an amazing stay with Rukiye Zara',
  footer_text: 'See you soon',
  buttons: [
    { type: 'URL', text: 'Book more', url: 'https://example.com/{{2}}' },
  ],
} as MessageTemplate;

let root: Root, host: HTMLDivElement;

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
});

it('shows the full approved message and each placeholder in context', async () => {
  await act(() =>
    root.render(
      <ImportedTemplateMappingDialog
        template={template}
        catalog={catalog}
        selection={{}}
        saving={false}
        onSelectionChange={vi.fn()}
        onOpenChange={vi.fn()}
        onSave={vi.fn()}
      />
    )
  );
  const dialog = document.querySelector('[data-slot="dialog-content"]');
  expect(dialog?.textContent).toContain('Full message');
  expect(dialog?.textContent).toContain('Welcome {{1}} to our tribe,');
  expect(dialog?.textContent).toContain(
    'You have chosen an amazing stay with Rukiye Zara'
  );
  expect(dialog?.textContent).toContain('See you soon');
  expect(dialog?.textContent).toContain('https://example.com/{{2}}');
  expect(dialog?.textContent).toContain('BODY {{1}}');
  expect(dialog?.textContent).toContain('BUTTON 1 {{2}}');
});

it('live-fills the preview after a catalog variable is chosen', async () => {
  function Harness() {
    const [selection, setSelection] = React.useState<Record<string, string>>(
      {}
    );
    return (
      <ImportedTemplateMappingDialog
        template={template}
        catalog={catalog}
        selection={selection}
        saving={false}
        onSelectionChange={setSelection}
        onOpenChange={vi.fn()}
        onSave={vi.fn()}
      />
    );
  }
  await act(() => root.render(<Harness />));
  await act(() =>
    [...document.querySelectorAll('button')]
      .find((button) => button.getAttribute('aria-label') === 'Map BODY::1')
      ?.click()
  );
  await act(() =>
    [...document.querySelectorAll('button')]
      .find((button) => button.textContent === 'Contact first name')
      ?.click()
  );
  const dialog = document.querySelector('[data-slot="dialog-content"]');
  expect(dialog?.textContent).toContain(
    'Welcome Contact first name to our tribe,'
  );
});
