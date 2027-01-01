'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
} from 'react';
import { Loader2, Search, UserPlus, X } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { createClient } from '@/lib/supabase/client';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import type { ReservationRecord } from '@/lib/reservations';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';

interface GuestContext {
  externalGuestId: string | null;
  guestResolution: string | null;
  phoneConflict: boolean;
}

interface ContactOption {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
}

const SEARCH_DEBOUNCE_MS = 300;

function sanitizeContactSearch(value: string) {
  return value
    .replace(/[%_,.()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function contactLabel(contact: ContactOption) {
  return contact.name?.trim() || contact.phone || contact.email || 'Unnamed';
}

export function ReservationGuestLink({
  row,
  onLinked,
}: {
  row: ReservationRecord;
  onLinked: () => void;
}) {
  const { accountId } = useAuth();
  const supabase = useMemo(() => createClient(), []);
  const [context, setContext] = useState<GuestContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState(row.guestName ?? '');
  const [phone, setPhone] = useState(row.guestPhone ?? '');
  const [email, setEmail] = useState(row.guestEmail ?? '');
  const [search, setSearch] = useState('');
  const [options, setOptions] = useState<ContactOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [linkedContact, setLinkedContact] = useState<ContactOption | null>(
    null
  );
  const [selectedContactId, setSelectedContactId] = useState<string | null>(
    row.contactId
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'create' | 'existing'>(
    row.contactId ? 'existing' : 'create'
  );

  const needsLink =
    context?.guestResolution !== 'resolved' ||
    !row.contactId ||
    context?.phoneConflict;

  const selectedContact =
    options.find((option) => option.id === selectedContactId) ??
    (linkedContact?.id === selectedContactId ? linkedContact : null);

  useEffect(() => {
    setName(row.guestName ?? '');
    setPhone(row.guestPhone ?? '');
    setEmail(row.guestEmail ?? '');
    setSelectedContactId(row.contactId);
    setMode(row.contactId ? 'existing' : 'create');
    setSearch('');
    setOptions([]);
    setError(null);
  }, [row.contactId, row.guestEmail, row.guestName, row.guestPhone, row.id]);

  useEffect(() => {
    if (!accountId) return;
    let active = true;
    setLoading(true);
    void supabase
      .rpc('get_crm_reservation_guest_context', {
        p_account_id: accountId,
        p_reservation_id: row.id,
      })
      .then(({ data, error: queryError }) => {
        if (!active) return;
        const rowData = Array.isArray(data) ? data[0] : data;
        if (queryError || !rowData) {
          setContext(null);
        } else {
          const record = rowData as Record<string, unknown>;
          setContext({
            externalGuestId:
              typeof record.external_guest_id === 'string'
                ? record.external_guest_id
                : null,
            guestResolution:
              typeof record.guest_resolution === 'string'
                ? record.guest_resolution
                : null,
            phoneConflict: Boolean(record.phone_conflict),
          });
        }
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [accountId, row.id, supabase]);

  useEffect(() => {
    if (!accountId || !row.contactId) {
      setLinkedContact(null);
      return;
    }
    let active = true;
    void supabase
      .from('contacts')
      .select('id, name, phone, email')
      .eq('account_id', accountId)
      .eq('id', row.contactId)
      .maybeSingle()
      .then(({ data }) => {
        if (!active) return;
        setLinkedContact((data as ContactOption | null) ?? null);
      });
    return () => {
      active = false;
    };
  }, [accountId, row.contactId, supabase]);

  useEffect(() => {
    if (mode !== 'existing' || !accountId) return;

    const query = sanitizeContactSearch(search);
    if (!query) {
      setOptions([]);
      setSearching(false);
      return;
    }

    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void supabase
        .from('contacts')
        .select('id, name, phone, email')
        .eq('account_id', accountId)
        .or(
          `name.ilike.%${query}%,phone.ilike.%${query}%,email.ilike.%${query}%`
        )
        .limit(8)
        .then(({ data }) => {
          if (!active) return;
          setOptions((data ?? []) as ContactOption[]);
          setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [accountId, mode, search, supabase]);

  const handleSearchChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      setSearch(event.target.value);
    },
    []
  );

  const handleClearSearch = useCallback(() => {
    setSearch('');
    setOptions([]);
  }, []);

  const handleSelectContact = useCallback((contactId: string) => {
    setSelectedContactId(contactId);
  }, []);

  async function save() {
    if (!accountId) return;
    setSaving(true);
    setError(null);
    const sourcePhone =
      mode === 'existing' ? (selectedContact?.phone ?? phone) : phone;
    const normalized = sourcePhone.trim()
      ? parseInternationalPhone(sourcePhone.trim())
      : null;
    const international = normalized
      ? `+${normalized}`
      : sourcePhone.trim() || null;

    try {
      const response = await fetch(
        `/api/pms/reservations/${row.id}/guest-link`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contact_id: mode === 'existing' ? selectedContactId : undefined,
            create_contact: mode === 'create',
            name:
              mode === 'existing'
                ? (selectedContact?.name ?? name.trim()) || null
                : name.trim() || null,
            email:
              mode === 'existing'
                ? (selectedContact?.email ?? email.trim()) || null
                : email.trim() || null,
            phone: international,
          }),
        }
      );
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) {
        setError(payload.error ?? 'Could not link guest.');
        return;
      }
      onLinked();
    } catch {
      setError('Could not link guest.');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 text-sm">
        <Loader2 className="size-4 animate-spin" />
        Loading guest status…
      </div>
    );
  }

  if (!context?.externalGuestId) {
    return (
      <p className="text-muted-foreground text-sm">
        This reservation has no PMS guest identity to link.
      </p>
    );
  }

  const hasSearch = search.trim().length > 0;
  const showEmptyResults =
    mode === 'existing' && hasSearch && !searching && options.length === 0;

  return (
    <section className="border-border space-y-4 rounded-xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">Guest contact</h3>
        {needsLink ? (
          <Badge variant="secondary">Needs link</Badge>
        ) : (
          <Badge variant="outline">Linked</Badge>
        )}
        {context.phoneConflict && (
          <Badge variant="destructive">Phone conflict</Badge>
        )}
      </div>
      {!needsLink ? (
        <p className="text-muted-foreground text-sm">
          WhatsApp automations use the linked CRM contact. You can still re-link
          below if the wrong person is attached.
        </p>
      ) : (
        <p className="text-muted-foreground text-sm">
          Add a phone or choose a CRM contact so booking automations and
          WhatsApp can reach this guest.
        </p>
      )}

      {linkedContact && (
        <div className="bg-muted/50 rounded-lg px-3 py-2 text-sm">
          <p className="text-muted-foreground text-xs">Currently linked</p>
          <p className="font-medium">{contactLabel(linkedContact)}</p>
          {(linkedContact.phone || linkedContact.email) && (
            <p className="text-muted-foreground text-xs">
              {[linkedContact.phone, linkedContact.email]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
      )}

      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant={mode === 'existing' ? 'default' : 'outline'}
          onClick={() => setMode('existing')}
        >
          <Search className="mr-1 size-4" />
          Existing contact
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mode === 'create' ? 'default' : 'outline'}
          onClick={() => setMode('create')}
        >
          <UserPlus className="mr-1 size-4" />
          New contact
        </Button>
      </div>

      {mode === 'existing' ? (
        <div className="space-y-2">
          <Label htmlFor="guest-contact-search">Find a contact</Label>
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
            <Input
              id="guest-contact-search"
              value={search}
              onChange={handleSearchChange}
              placeholder="Name, phone, or email"
              className="pr-8 pl-8"
              autoComplete="off"
            />
            {hasSearch && (
              <button
                type="button"
                onClick={handleClearSearch}
                aria-label="Clear search"
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
          {searching && (
            <p className="text-muted-foreground flex items-center gap-2 text-xs">
              <Loader2 className="size-3.5 animate-spin" />
              Searching…
            </p>
          )}
          {showEmptyResults && (
            <p className="text-muted-foreground text-xs">No contacts found.</p>
          )}
          {options.length > 0 && (
            <ul className="max-h-40 space-y-1 overflow-y-auto">
              {options.map((option) => (
                <li key={option.id}>
                  <button
                    type="button"
                    className={cn(
                      'hover:bg-muted w-full rounded-md px-2 py-1.5 text-left text-sm',
                      selectedContactId === option.id && 'bg-muted'
                    )}
                    onClick={() => handleSelectContact(option.id)}
                  >
                    <span className="font-medium">{contactLabel(option)}</span>
                    {option.phone && option.name && (
                      <span className="text-muted-foreground ml-2">
                        {option.phone}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {selectedContact && (
            <p className="text-sm">
              Selected:{' '}
              <span className="font-medium">
                {contactLabel(selectedContact)}
              </span>
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="guest-link-name">Name</Label>
            <Input
              id="guest-link-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="guest-link-phone">Phone</Label>
            <Input
              id="guest-link-phone"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="+91…"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="guest-link-email">Email</Label>
            <Input
              id="guest-link-email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
        </div>
      )}

      {error && <p className="text-destructive text-sm">{error}</p>}

      <Button
        type="button"
        disabled={
          saving ||
          (mode === 'existing' && !selectedContactId) ||
          (mode === 'create' && !phone.trim() && !email.trim() && !name.trim())
        }
        onClick={save}
      >
        {saving && <Loader2 className="mr-2 size-4 animate-spin" />}
        {mode === 'create' ? 'Create and link' : 'Link contact'}
      </Button>
    </section>
  );
}
