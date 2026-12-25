'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  mappingPreviewParts,
  mappingSlots,
  slotContext,
} from '@/lib/whatsapp/imported-template-mapping';
import {
  slotIdentity,
  type CatalogVariable,
} from '@/lib/whatsapp/semantic-template';
import type { MessageTemplate } from '@/types';
import { VariableSelection } from './semantic-variable-picker';

function PreviewText({
  text,
  component,
  buttonIndex,
  template,
  selection,
  catalog,
}: {
  text: string;
  component: 'HEADER' | 'BODY' | 'BUTTON';
  buttonIndex?: number;
  template: MessageTemplate;
  selection: Record<string, string>;
  catalog: CatalogVariable[];
}) {
  return (
    <>
      {mappingPreviewParts(
        text,
        component,
        buttonIndex,
        mappingSlots(template),
        selection,
        catalog
      ).map((part, index) =>
        part.slotId ? (
          <span
            key={`${part.slotId}-${index}`}
            className={
              part.mapped
                ? 'bg-primary/10 text-primary rounded-md px-1.5 py-0.5 text-xs font-medium'
                : 'rounded-md bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-200'
            }
          >
            {part.text}
          </span>
        ) : (
          <span key={`text-${index}`}>{part.text}</span>
        )
      )}
    </>
  );
}

export function ImportedTemplateMappingDialog({
  template,
  catalog,
  selection,
  saving,
  onSelectionChange,
  onOpenChange,
  onSave,
}: {
  template: MessageTemplate | null;
  catalog: CatalogVariable[];
  selection: Record<string, string>;
  saving: boolean;
  onSelectionChange: (selection: Record<string, string>) => void;
  onOpenChange: (open: boolean) => void;
  onSave: () => void;
}) {
  const slots = template ? mappingSlots(template) : [];
  return (
    <Dialog open={!!template} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Map template variables</DialogTitle>
          <DialogDescription>
            Match each placeholder to a CRM variable using the full approved
            message. Meta approval and message content remain unchanged.
          </DialogDescription>
        </DialogHeader>
        {template && (
          <div className="space-y-4">
            <div className="bg-muted/40 border-border/60 space-y-3 rounded-xl border p-4">
              <p className="text-muted-foreground text-[10px] font-semibold tracking-widest uppercase">
                Full message
              </p>
              {template.header_type === 'text' && template.header_content && (
                <p className="text-sm font-medium whitespace-pre-wrap">
                  <PreviewText
                    text={template.header_content}
                    component="HEADER"
                    template={template}
                    selection={selection}
                    catalog={catalog}
                  />
                </p>
              )}
              {template.header_type && template.header_type !== 'text' && (
                <p className="text-muted-foreground text-xs">
                  {template.header_type.charAt(0).toUpperCase() +
                    template.header_type.slice(1)}{' '}
                  header
                </p>
              )}
              <p className="text-foreground/85 text-sm leading-7 wrap-anywhere whitespace-pre-wrap">
                <PreviewText
                  text={template.body_text}
                  component="BODY"
                  template={template}
                  selection={selection}
                  catalog={catalog}
                />
              </p>
              {template.footer_text && (
                <p className="text-muted-foreground border-border/60 border-t pt-3 text-xs whitespace-pre-wrap">
                  {template.footer_text}
                </p>
              )}
              {(template.buttons ?? []).length > 0 && (
                <div className="border-border/60 space-y-2 border-t pt-3">
                  {(template.buttons ?? []).map((button, index) => (
                    <p key={`${button.type}-${index}`} className="text-xs">
                      <span className="text-muted-foreground">
                        {button.text}
                        {button.type === 'URL' ? ': ' : ''}
                      </span>
                      {button.type === 'URL' ? (
                        <PreviewText
                          text={button.url}
                          component="BUTTON"
                          buttonIndex={index}
                          template={template}
                          selection={selection}
                          catalog={catalog}
                        />
                      ) : null}
                    </p>
                  ))}
                </div>
              )}
            </div>
            {slots.map((slot) => (
              <div key={slotIdentity(slot)} className="space-y-2">
                <Label>
                  {slot.component}
                  {slot.button_index === undefined
                    ? ''
                    : ` ${slot.button_index + 1}`}{' '}
                  {`{{${slot.parameter_name ?? slot.position}}}`}
                </Label>
                <p className="text-muted-foreground text-xs leading-relaxed whitespace-pre-wrap">
                  {slotContext(template, slot)}
                </p>
                <VariableSelection
                  label={`Map ${slotIdentity(slot)}`}
                  catalog={catalog}
                  value={selection[slotIdentity(slot)] ?? ''}
                  onChange={(key) =>
                    onSelectionChange({
                      ...selection,
                      [slotIdentity(slot)]: key,
                    })
                  }
                />
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button
            disabled={
              saving ||
              !template ||
              slots.some((slot) => !selection[slotIdentity(slot)])
            }
            onClick={onSave}
          >
            Save mapping
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
