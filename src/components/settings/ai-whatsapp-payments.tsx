'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Label } from '@/components/ui/label';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface Settings {
  properties: { id: string; name: string; configuration: string | null }[];
  /** Missing when WhatsApp could not be reached. */
  configurations?: { name: string; active: boolean }[];
}

// Radix Select can't use an empty-string item value.
const WEBSITE = '__website__';

/** Which properties take payment inside WhatsApp, and into which account. */
export function AiWhatsAppPaymentsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('Settings.aiConfig');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/ai/whatsapp-payments')
      .then(async (res) => (res.ok ? ((await res.json()) as Settings) : null))
      .then((data) => {
        if (active) setSettings(data);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Nothing to choose until a property is connected.
  if (!settings?.properties.length) return null;

  const save = async (id: string, configuration: string | null) => {
    setSaving(id);
    try {
      const res = await fetch('/api/ai/whatsapp-payments', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ property_id: id, configuration }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(data?.error ?? t('whatsappPaymentsSaveFailed'));
        return;
      }
      setSettings((current) =>
        current
          ? {
              ...current,
              properties: current.properties.map((row) =>
                row.id === id ? { ...row, configuration } : row
              ),
            }
          : current
      );
      toast.success(t('whatsappPaymentsSaved'));
    } catch {
      toast.error(t('whatsappPaymentsSaveFailed'));
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('whatsappPayments')}</CardTitle>
        <CardDescription>{t('whatsappPaymentsDesc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!settings.configurations && (
          <p className="text-muted-foreground text-sm">
            {t('whatsappPaymentsUnreachable')}
          </p>
        )}
        {settings.properties.map((property) => {
          const options = settings.configurations ?? [];
          const known = options.some(
            (row) => row.name === property.configuration
          );
          return (
            <div key={property.id} className="space-y-2">
              <Label htmlFor={`wa-pay-${property.id}`}>{property.name}</Label>
              <Select
                value={property.configuration ?? WEBSITE}
                onValueChange={(value) =>
                  save(property.id, !value || value === WEBSITE ? null : value)
                }
                disabled={!canEdit || saving !== null}
              >
                <SelectTrigger id={`wa-pay-${property.id}`}>
                  <SelectValue>
                    {property.configuration ?? t('whatsappPaymentsWebsite')}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={WEBSITE}>
                    {t('whatsappPaymentsWebsite')}
                  </SelectItem>
                  {property.configuration && !known && (
                    <SelectItem value={property.configuration} disabled>
                      {property.configuration}
                    </SelectItem>
                  )}
                  {options.map((row) => (
                    <SelectItem
                      key={row.name}
                      value={row.name}
                      disabled={!row.active}
                    >
                      {row.active
                        ? row.name
                        : t('whatsappPaymentsInactive', { name: row.name })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
