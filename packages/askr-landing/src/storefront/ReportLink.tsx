import { useState } from 'react';
import { REPORT_REASONS, type ReportReason, report } from './api';
import type { StorefrontStrings } from './strings';

interface Props {
  slug: string;
  fetcher: typeof fetch;
  strings: StorefrontStrings;
}

/** "Report this page" (2.6): a reason, sent once; nothing about the visitor goes with it. */
export function ReportLink({ slug, fetcher, strings }: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<ReportReason>(REPORT_REASONS[0]);
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  if (state === 'sent') {
    return <span>{strings.thanks}</span>;
  }
  if (!open) {
    return (
      <button type="button" className="underline" onClick={() => setOpen(true)}>
        {strings.report}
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
        aria-label={strings.why}
        value={reason}
        onChange={(event) =>
          setReason(
            REPORT_REASONS.find((entry) => entry === event.target.value) ?? REPORT_REASONS[0],
          )
        }
      >
        {REPORT_REASONS.map((entry) => (
          <option key={entry} value={entry}>
            {strings[entry]}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="sf-btn"
        disabled={state === 'sending'}
        onClick={() => void send()}
      >
        {strings.send}
      </button>
      {state === 'failed' ? <span role="status">{strings.sendFailed}</span> : null}
    </span>
  );
}
