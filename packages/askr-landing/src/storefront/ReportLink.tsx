import { useState } from 'react';
import { REPORT_REASONS, report } from './api';

interface Props {
  slug: string;
  fetcher: typeof fetch;
}

/** "Report this page" (2.6): a reason, sent once; nothing about the visitor goes with it. */
export function ReportLink({ slug, fetcher }: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string>(REPORT_REASONS[0].value);
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  if (state === 'sent') {
    return <span>Thank you, we will look at it.</span>;
  }
  if (!open) {
    return (
      <button type="button" className="underline" onClick={() => setOpen(true)}>
        Report this page
      </button>
    );
  }
  const send = async () => {
    setState('sending');
    setState((await report(slug, reason, fetcher)) ? 'sent' : 'failed');
  };
  return (
    <span className="flex flex-wrap items-center gap-8">
      <select
        className="sf-input w-auto"
        aria-label="Why"
        value={reason}
        onChange={(event) => setReason(event.target.value)}
      >
        {REPORT_REASONS.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {entry.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="sf-btn"
        disabled={state === 'sending'}
        onClick={() => void send()}
      >
        Send
      </button>
      {state === 'failed' ? <span>Could not send. Try again.</span> : null}
    </span>
  );
}
