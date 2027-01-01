'use client';

import { useMemo } from 'react';
import { Check, Loader2 } from 'lucide-react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { SignupMode } from '@/lib/whatsapp/embedded-signup-context';

export type OnboardingWizardPhase =
  'idle' | 'preparing' | 'ready' | 'signup' | 'unconfirmed' | 'saving';

const STEPS = [
  { id: 1, title: 'Choose path', hint: 'Business app or new number' },
  { id: 2, title: 'Prepare', hint: 'Before Meta opens' },
  { id: 3, title: 'Sign in with Meta', hint: 'Facebook popup' },
  { id: 4, title: 'Finish setup', hint: 'Register and verify' },
  { id: 5, title: 'Import chats', hint: 'Business app only' },
  { id: 6, title: 'Ready', hint: 'Open your inbox' },
] as const;

function activeStepIndex(
  phase: OnboardingWizardPhase,
  statusMessage: string,
  mode: SignupMode
): number {
  if (statusMessage.startsWith('WhatsApp connected.')) {
    return mode === 'coexistence' ? 4 : 5;
  }
  switch (phase) {
    case 'idle':
    case 'ready':
      return 0;
    case 'preparing':
      return 1;
    case 'signup':
    case 'unconfirmed':
      return 2;
    case 'saving':
      return 3;
    default:
      return 0;
  }
}

export function WhatsAppOnboardingModal({
  open,
  onOpenChange,
  phase,
  mode,
  statusMessage,
  busy,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  phase: OnboardingWizardPhase;
  mode: SignupMode;
  statusMessage: string;
  busy: boolean;
  children: React.ReactNode;
}) {
  const active = useMemo(
    () => activeStepIndex(phase, statusMessage, mode),
    [phase, statusMessage, mode]
  );
  const connected = statusMessage.startsWith('WhatsApp connected.');
  const mobileStep = STEPS[Math.min(active, STEPS.length - 1)];

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        showCloseButton={!busy}
        className="flex max-h-[min(92dvh,820px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl lg:max-w-5xl"
      >
        <div className="grid min-h-0 flex-1 md:grid-cols-[260px_1fr]">
          <aside className="bg-muted/30 border-border hidden border-b p-6 md:block md:border-r md:border-b-0">
            <DialogHeader className="mb-6 space-y-1 text-left">
              <DialogTitle className="text-base">Connect WhatsApp</DialogTitle>
              <DialogDescription className="text-xs">
                About 3–5 minutes · Admin only
              </DialogDescription>
            </DialogHeader>
            <nav aria-label="Setup progress" className="space-y-1">
              {STEPS.map((step, index) => {
                if (step.id === 5 && mode !== 'coexistence' && !connected) {
                  return null;
                }
                const done = connected ? index <= active : index < active;
                const current = !connected && index === active;
                return (
                  <StepRow
                    key={step.id}
                    step={step}
                    done={done}
                    current={current}
                    spinning={current && phase === 'preparing'}
                  />
                );
              })}
            </nav>
          </aside>
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="border-border border-b px-6 py-4 md:hidden">
              <p className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
                Step {mobileStep.id}
                {phase === 'preparing' && (
                  <Loader2 className="ml-2 inline size-3 animate-spin" />
                )}
              </p>
              <p className="text-foreground mt-1 font-semibold">
                {mobileStep.title}
              </p>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StepRow({
  step,
  done,
  current,
  spinning,
}: {
  step: (typeof STEPS)[number];
  done: boolean;
  current: boolean;
  spinning: boolean;
}) {
  return (
    <div
      className={cn(
        'flex items-start gap-3 rounded-lg px-2 py-2 text-sm',
        current && 'bg-background ring-border ring-1'
      )}
    >
      <span
        className={cn(
          'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium',
          done && 'border-emerald-600 bg-emerald-600 text-white',
          current &&
            !done &&
            'border-emerald-600 text-emerald-700 dark:text-emerald-400',
          !done &&
            !current &&
            'border-muted-foreground/30 text-muted-foreground'
        )}
      >
        {done ? (
          <Check className="size-3.5" aria-hidden />
        ) : spinning ? (
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
        ) : (
          step.id
        )}
      </span>
      <span className="min-w-0">
        <span
          className={cn(
            'block font-medium',
            !done && !current && 'text-muted-foreground'
          )}
        >
          {step.title}
        </span>
        <span className="text-muted-foreground block text-xs">{step.hint}</span>
      </span>
    </div>
  );
}
