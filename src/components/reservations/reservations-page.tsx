'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  BedDouble,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RotateCcw,
  Search,
  Wifi,
} from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { createClient } from '@/lib/supabase/client';
import {
  parseReservation,
  updateReservationQuery,
  type ReservationLifecycle,
  type ReservationRecord,
} from '@/lib/reservations';
import {
  formatStayDateShort,
  formatStayTotal,
  nightsBetween,
  stayStatusLabel,
} from '@/lib/contacts/pms-stays';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PropertySelector } from '@/components/properties/property-selector';
import { ReservationGuestLink } from '@/components/reservations/reservation-guest-link';
import { useWorkspaceProperties } from '@/hooks/use-workspace-properties';
import { selectedProperty } from '@/lib/properties/property-context';

const PAGE_SIZE = 25;
const LIFECYCLES = [
  'upcoming',
  'staying_now',
  'checked_out',
  'cancelled',
  'all',
] as const;
type View = (typeof LIFECYCLES)[number];

export function ReservationsPage() {
  const { accountId } = useAuth();
  const supabase = useMemo(() => createClient(), []);
  const params = useSearchParams();
  const router = useRouter();
  const requestId = useRef(0);
  const view = validView(params.get('view'));
  const page = Math.max(1, Number(params.get('page')) || 1);
  const search = params.get('q') ?? '';
  const property = params.get('property') ?? 'all';
  const channel = params.get('channel') ?? 'all';
  const status = params.get('status') ?? 'all';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';

  const [searchDraft, setSearchDraft] = useState(search);
  const [rows, setRows] = useState<ReservationRecord[]>([]);
  const propertyContext = useWorkspaceProperties(accountId);
  const [channels, setChannels] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<ReservationRecord | null>(null);

  const setParams = useCallback(
    (changes: Record<string, string | null>) => {
      const next = updateReservationQuery(
        new URLSearchParams(params.toString()),
        changes
      );
      router.replace(`/reservations${next.size ? `?${next}` : ''}`);
    },
    [params, router]
  );

  useEffect(() => {
    if (!accountId) return;
    let active = true;
    supabase
      .rpc('get_crm_reservation_filter_options', {
        p_account_id: accountId,
      })
      .then((optionResult) => {
        if (!active) return;
        const options = optionResult.data as {
          channels?: unknown;
          statuses?: unknown;
        } | null;
        setChannels(stringList(options?.channels));
        setStatuses(stringList(options?.statuses));
      });
    return () => {
      active = false;
    };
  }, [accountId, supabase]);

  useEffect(() => {
    if (
      property === 'all' ||
      propertyContext.loading ||
      selectedProperty(propertyContext.options, property)
    ) {
      return;
    }
    const next = new URLSearchParams(params.toString());
    next.delete('property');
    next.delete('page');
    router.replace(`/reservations${next.size ? `?${next}` : ''}`, {
      scroll: false,
    });
  }, [
    params,
    property,
    propertyContext.loading,
    propertyContext.options,
    router,
  ]);

  useEffect(() => {
    if (!accountId) return;
    const id = ++requestId.current;
    const load = async () => {
      setLoading(true);
      setError(false);
      const { data, error: queryError } = await supabase.rpc(
        'list_crm_reservations',
        {
          p_account_id: accountId,
          p_lifecycle: view,
          p_search: search.trim() || null,
          p_property_id: property === 'all' ? null : property,
          p_channel: channel === 'all' ? null : channel,
          p_status: status === 'all' ? null : status,
          p_date_from: from || null,
          p_date_to: to || null,
          p_limit: PAGE_SIZE,
          p_offset: (page - 1) * PAGE_SIZE,
        }
      );
      if (id !== requestId.current) return;
      setError(Boolean(queryError));
      setRows(
        queryError
          ? []
          : ((data ?? []) as Record<string, unknown>[]).flatMap((row) => {
              const parsed = parseReservation(row);
              return parsed ? [parsed] : [];
            })
      );
      setLoading(false);
    };
    void load();
  }, [
    accountId,
    channel,
    from,
    page,
    property,
    search,
    status,
    supabase,
    to,
    view,
  ]);

  const total = rows[0]?.totalCount ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasFilters = Boolean(
    search ||
    property !== 'all' ||
    channel !== 'all' ||
    status !== 'all' ||
    from ||
    to
  );
  const connected = propertyContext.integrations.some(
    (item) => item.status === 'connected'
  );
  const syncing =
    propertyContext.options.some(
      (item) =>
        item.initialSyncStatus === 'pending' ||
        item.initialSyncStatus === 'syncing'
    ) ||
    propertyContext.integrations.some(
      (item) => item.status === 'provisioning' || item.status === 'pending'
    );
  const lastSync = propertyContext.integrations
    .map((item) => item.last_sync_at)
    .filter(Boolean)
    .sort()
    .at(-1);

  return (
    <div className="space-y-4 px-4 py-3 sm:px-6 sm:py-4">
      <header className="flex min-h-9 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-muted-foreground text-sm">
          Guest stays synchronized from your connected PMS.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <PropertySelector
            options={propertyContext.options}
            loading={propertyContext.loading}
            value={property === 'all' ? null : property}
            onValueChange={(propertyId) => setParams({ property: propertyId })}
          />
          {connected && (
            <div className="border-border/70 bg-card text-muted-foreground inline-flex w-fit items-center gap-2 rounded-full border px-3 py-1.5 text-xs shadow-sm">
              <span className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-500 opacity-40" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
              </span>
              <Wifi className="size-3.5" />
              Connected
              {lastSync ? ` · ${new Date(lastSync).toLocaleDateString()}` : ''}
            </div>
          )}
        </div>
      </header>

      <Tabs
        value={view}
        onValueChange={(value) =>
          setParams({ view: value === 'upcoming' ? null : value })
        }
      >
        <TabsList
          aria-label="Reservation view"
          className="bg-muted/70 h-auto min-h-12 w-full justify-start gap-1 overflow-x-auto rounded-xl p-1"
        >
          {LIFECYCLES.map((item) => (
            <TabsTrigger
              className="hover:bg-background/70 aria-selected:bg-primary aria-selected:text-primary-foreground dark:aria-selected:bg-primary dark:aria-selected:text-primary-foreground h-10 flex-none gap-2 rounded-lg px-4 text-sm aria-selected:font-semibold aria-selected:shadow-sm"
              key={item}
              value={item}
            >
              {view === item && <Check className="size-4" aria-hidden="true" />}
              {viewLabel(item)}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <section
        className="border-border/70 bg-card flex flex-col gap-2 rounded-2xl border p-2 shadow-sm xl:flex-row xl:items-center"
        aria-label="Reservation filters"
      >
        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            setParams({ q: searchDraft.trim() || null });
          }}
        >
          <div className="relative">
            <Search className="text-muted-foreground absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input
              className="bg-background focus-visible:border-ring h-10 rounded-xl border-transparent pr-11 pl-9 shadow-none"
              aria-label="Search reservations"
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder="Search guest, reference, property or channel"
            />
            <button
              type="submit"
              aria-label="Search reservations"
              className="text-muted-foreground hover:bg-muted hover:text-foreground absolute top-1/2 right-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-lg transition-colors"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        </form>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:flex xl:shrink-0">
          <FilterSelect
            label="Channel"
            allLabel="All channels"
            value={channel}
            values={channels.map((value) => ({ value, label: value }))}
            onChange={(value) => setParams({ channel: value })}
          />
          <FilterSelect
            label="Status"
            allLabel="All statuses"
            value={status}
            values={statuses.map((value) => ({
              value,
              label: stayStatusLabel(value),
            }))}
            onChange={(value) => setParams({ status: value })}
          />
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  className={`h-12 justify-start rounded-xl px-3 font-normal shadow-none xl:min-w-40 ${from || to ? 'border-primary/50 bg-primary-soft text-primary' : 'bg-background'}`}
                />
              }
            >
              <CalendarDays className="size-4" />
              <span className="flex min-w-0 flex-col items-start text-left">
                <span className="text-muted-foreground text-[11px]">
                  Stay dates
                </span>
                <span className="truncate text-sm font-medium">
                  {from && to
                    ? `${formatStayDateShort(from, 'en')} – ${formatStayDateShort(to, 'en')}`
                    : from
                      ? `From ${formatStayDateShort(from, 'en')}`
                      : to
                        ? `Until ${formatStayDateShort(to, 'en')}`
                        : 'Any dates'}
                </span>
              </span>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-3 p-4">
              <p className="text-sm font-medium">Stay date range</p>
              <label className="block space-y-1.5">
                <span className="text-muted-foreground text-xs">From</span>
                <Input
                  type="date"
                  value={from}
                  onChange={(event) =>
                    setParams({ from: event.target.value || null })
                  }
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-muted-foreground text-xs">To</span>
                <Input
                  type="date"
                  value={to}
                  onChange={(event) =>
                    setParams({ to: event.target.value || null })
                  }
                />
              </label>
            </PopoverContent>
          </Popover>
        </div>
        {hasFilters && (
          <Button
            aria-label="Reset filters"
            title="Reset filters"
            variant="ghost"
            className="text-muted-foreground h-10 shrink-0 rounded-xl px-3"
            onClick={() => {
              setSearchDraft('');
              router.replace(
                `/reservations${view === 'upcoming' ? '' : `?view=${view}`}`
              );
            }}
          >
            <RotateCcw className="size-4" />
            Reset
          </Button>
        )}
      </section>

      {loading ? (
        <div className="flex min-h-56 items-center justify-center">
          <Loader2
            className="text-primary size-6 animate-spin"
            aria-label="Loading reservations"
          />
        </div>
      ) : error ? (
        <Empty
          title="Reservations could not be loaded"
          body="Check that the latest database migration is applied, then try again."
        />
      ) : rows.length === 0 ? (
        <EmptyState
          connected={connected}
          syncing={syncing}
          filtered={hasFilters}
        />
      ) : (
        <>
          <div className="border-border/70 bg-card hidden overflow-hidden rounded-2xl border shadow-sm md:block">
            <ReservationTable rows={rows} onSelect={setSelected} />
          </div>
          <div className="space-y-2 md:hidden">
            {rows.map((row) => (
              <ReservationCard
                key={row.id}
                row={row}
                onSelect={() => setSelected(row)}
              />
            ))}
          </div>
          <div className="flex items-center justify-between">
            <p className="text-muted-foreground text-sm">
              {total} reservation{total === 1 ? '' : 's'}
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1}
                onClick={() => setParams({ page: String(page - 1) })}
              >
                <ChevronLeft className="size-4" />
                Previous
              </Button>
              <span className="text-sm">
                {page} / {pages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= pages}
                onClick={() => setParams({ page: String(page + 1) })}
              >
                Next
                <ChevronRight className="size-4" />
              </Button>
            </div>
          </div>
        </>
      )}
      <ReservationSheet
        row={selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
        onGuestLinked={() => {
          requestId.current += 1;
          const id = requestId.current;
          if (!accountId) return;
          void supabase
            .rpc('list_crm_reservations', {
              p_account_id: accountId,
              p_lifecycle: view,
              p_search: search.trim() || null,
              p_property_id: property === 'all' ? null : property,
              p_channel: channel === 'all' ? null : channel,
              p_status: status === 'all' ? null : status,
              p_date_from: from || null,
              p_date_to: to || null,
              p_limit: PAGE_SIZE,
              p_offset: (page - 1) * PAGE_SIZE,
            })
            .then(({ data, error: queryError }) => {
              if (id !== requestId.current) return;
              setError(Boolean(queryError));
              setRows(
                queryError
                  ? []
                  : ((data ?? []) as Record<string, unknown>[]).flatMap(
                      (entry) => {
                        const parsed = parseReservation(entry);
                        return parsed ? [parsed] : [];
                      }
                    )
              );
              if (selected) {
                const refreshed = ((data ?? []) as Record<string, unknown>[])
                  .map((entry) => parseReservation(entry))
                  .find((entry) => entry?.id === selected.id);
                if (refreshed) setSelected(refreshed);
              }
            });
        }}
      />
    </div>
  );
}

function ReservationTable({
  rows,
  onSelect,
}: {
  rows: ReservationRecord[];
  onSelect: (row: ReservationRecord) => void;
}) {
  return (
    <Table>
      <TableHeader className="bg-muted/35">
        <TableRow className="hover:bg-transparent">
          <TableHead className="h-11 pl-5 text-xs font-semibold">
            Guest
          </TableHead>
          <TableHead className="h-11 text-xs font-semibold">Property</TableHead>
          <TableHead className="h-11 text-xs font-semibold">
            Reference
          </TableHead>
          <TableHead className="h-11 text-xs font-semibold">Channel</TableHead>
          <TableHead className="h-11 text-xs font-semibold">Stay</TableHead>
          <TableHead className="h-11 text-xs font-semibold">Status</TableHead>
          <TableHead className="h-11 text-xs font-semibold">Guests</TableHead>
          <TableHead className="h-11 pr-5 text-right text-xs font-semibold">
            Value
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow
            key={row.id}
            tabIndex={0}
            className="group hover:bg-primary/[0.035] focus-visible:bg-primary/[0.05] cursor-pointer transition-colors focus-visible:outline-none"
            onClick={() => onSelect(row)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onSelect(row);
            }}
          >
            <TableCell className="py-3.5 pl-5">
              <p className="max-w-44 truncate font-medium">
                {row.guestName ?? 'Unlinked guest'}
              </p>
              {row.contactId && (
                <span className="text-primary/80 text-xs">CRM contact</span>
              )}
            </TableCell>
            <TableCell className="max-w-44 truncate py-3.5">
              {row.propertyName ?? 'Unnamed property'}
            </TableCell>
            <TableCell className="text-muted-foreground py-3.5 font-mono text-xs">
              {row.reservationCode ?? '—'}
            </TableCell>
            <TableCell className="py-3.5">{row.channel ?? '—'}</TableCell>
            <TableCell className="py-3.5 whitespace-nowrap">
              {stayRange(row)}
            </TableCell>
            <TableCell className="py-3.5">
              <LifecycleBadge row={row} />
            </TableCell>
            <TableCell className="py-3.5">{guestCount(row) ?? '—'}</TableCell>
            <TableCell className="py-3.5 pr-5 text-right font-medium">
              {row.totalAmount === null
                ? '—'
                : formatStayTotal(row.totalAmount, row.currency, 'en')}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function ReservationCard({
  row,
  onSelect,
}: {
  row: ReservationRecord;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="border-border bg-card w-full rounded-xl border p-4 text-left"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-semibold">
            {row.guestName ?? 'Unlinked guest'}
          </p>
          <p className="text-muted-foreground truncate text-sm">
            {row.propertyName ?? 'Unnamed property'}
          </p>
        </div>
        <LifecycleBadge row={row} />
      </div>
      <p className="text-muted-foreground mt-3 text-sm">
        {stayRange(row)}
        {row.channel ? ` · ${row.channel}` : ''}
      </p>
      {row.reservationCode && (
        <p className="text-muted-foreground mt-1 text-xs">
          {row.reservationCode}
        </p>
      )}
    </button>
  );
}

function ReservationSheet({
  row,
  onOpenChange,
  onGuestLinked,
}: {
  row: ReservationRecord | null;
  onOpenChange: (open: boolean) => void;
  onGuestLinked: () => void;
}) {
  if (!row) return null;
  const nights = nightsBetween(row.checkIn, row.checkOut);
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="overflow-y-auto data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[min(92vw,42rem)] data-[side=right]:sm:max-w-none"
      >
        <SheetHeader>
          <SheetTitle>{row.propertyName ?? 'Reservation details'}</SheetTitle>
          <SheetDescription>{stayRange(row)}</SheetDescription>
        </SheetHeader>
        <div className="space-y-6 p-4">
          <Detail
            title="Reservation"
            values={[
              ['Reference', row.reservationCode],
              ['Status', stayStatusLabel(row.status)],
              [
                'Provider status',
                row.providerStatus && row.providerStatus !== row.status
                  ? stayStatusLabel(row.providerStatus)
                  : null,
              ],
              ['Channel', row.channel],
            ]}
          />
          <Detail
            title="Stay"
            values={[
              ['Property', row.propertyName],
              ['Check-in', row.checkIn],
              ['Check-out', row.checkOut],
              ['Nights', nights === null ? null : String(nights)],
              ['Guests', guestCount(row)?.toString() ?? null],
            ]}
          />
          <Detail
            title="Guest"
            values={[
              ['Name', row.guestName],
              ['Phone', row.guestPhone],
              ['Email', row.guestEmail],
            ]}
          />
          <ReservationGuestLink row={row} onLinked={onGuestLinked} />
          {row.contactId && (
            <Link
              href={`/contacts?contact=${row.contactId}`}
              className="text-primary text-sm font-medium hover:underline"
            >
              Open CRM contact
            </Link>
          )}
          <Detail
            title="Value"
            values={[
              [
                'Total',
                row.totalAmount === null
                  ? null
                  : formatStayTotal(row.totalAmount, row.currency, 'en'),
              ],
              ['Currency', row.currency],
            ]}
          />
          <Detail
            title="Source"
            values={[
              ['PMS', row.providerName ?? providerLabel(row.provider)],
              [
                'Last synced',
                row.lastSyncedAt
                  ? new Date(row.lastSyncedAt).toLocaleString()
                  : null,
              ],
            ]}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Detail({
  title,
  values,
}: {
  title: string;
  values: [string, string | null][];
}) {
  const visible = values.filter(([, value]) => value);
  if (!visible.length) return null;
  return (
    <section>
      <h3 className="text-muted-foreground mb-3 text-xs font-semibold tracking-wider uppercase">
        {title}
      </h3>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {visible.map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="text-sm break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
function FilterSelect({
  label,
  allLabel,
  value,
  values,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: string;
  values: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => next && onChange(next)}>
      <SelectTrigger
        aria-label={`Filter by ${label.toLowerCase()}`}
        className={`h-12 w-full rounded-xl px-3 shadow-none xl:w-44 ${value !== 'all' ? 'border-primary/50 bg-primary-soft text-primary' : 'bg-background'}`}
      >
        <span className="flex min-w-0 flex-1 flex-col items-start">
          <span className="text-muted-foreground text-[11px]">{label}</span>
          <SelectValue className="w-full truncate text-sm font-medium">
            {value === 'all'
              ? allLabel
              : (values.find((item) => item.value === value)?.label ?? value)}
          </SelectValue>
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{allLabel}</SelectItem>
        {values.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
function LifecycleBadge({ row }: { row: ReservationRecord }) {
  const style =
    row.lifecycle === 'staying_now'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
      : row.lifecycle === 'cancelled'
        ? 'border-red-200 bg-red-50 text-red-700'
        : row.lifecycle === 'checked_out'
          ? 'border-border bg-muted/60 text-muted-foreground'
          : 'border-blue-200 bg-blue-50 text-blue-700';
  return (
    <Badge
      variant="outline"
      className={`${style} rounded-full px-2.5 font-medium shadow-none`}
    >
      {viewLabel(row.lifecycle)}
    </Badge>
  );
}
export function EmptyState({
  connected,
  syncing,
  filtered,
}: {
  connected: boolean;
  syncing: boolean;
  filtered: boolean;
}) {
  if (filtered)
    return (
      <Empty
        title="No reservations match these filters"
        body="Adjust or reset the filters to see more stays."
      />
    );
  if (!connected && !syncing)
    return (
      <Empty
        title="No PMS connected"
        body="Connect a property management system in Settings to bring reservation context into CRM."
      />
    );
  if (syncing)
    return (
      <Empty
        title="Syncing reservations…"
        body="Your first reservation sync is still in progress."
      />
    );
  return (
    <Empty
      title="No reservations found"
      body="The PMS is connected, but no reservations have been synchronized yet."
    />
  );
}
function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="border-border rounded-xl border border-dashed px-6 py-14 text-center">
      <BedDouble className="text-muted-foreground mx-auto mb-3 size-7" />
      <h2 className="font-semibold">{title}</h2>
      <p className="text-muted-foreground mt-1 text-sm">{body}</p>
    </div>
  );
}
function validView(value: string | null): View {
  return LIFECYCLES.includes(value as View) ? (value as View) : 'upcoming';
}
function viewLabel(value: View | ReservationLifecycle) {
  return (
    {
      upcoming: 'Upcoming',
      staying_now: 'Staying Now',
      checked_out: 'Checked Out',
      cancelled: 'Cancelled',
      all: 'All',
    } as const
  )[value];
}
function stayRange(row: ReservationRecord) {
  return (
    [
      row.checkIn ? formatStayDateShort(row.checkIn, 'en') : null,
      row.checkOut ? formatStayDateShort(row.checkOut, 'en') : null,
    ]
      .filter(Boolean)
      .join(' → ') || 'Dates unavailable'
  );
}
function guestCount(row: ReservationRecord) {
  if (row.occupancyTotal !== null) return row.occupancyTotal;
  const values = [row.adults, row.children, row.infants].filter(
    (value): value is number => value !== null
  );
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}
function providerLabel(value: string) {
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string => typeof item === 'string' && item.length > 0
      )
    : [];
}
