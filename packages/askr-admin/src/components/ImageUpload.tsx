import { useState } from 'react';
import { errorMessage } from '../lib/errors';

interface Props {
  /** Upload a photo; its public URL. */
  upload: (bytes: Uint8Array) => Promise<string>;
  /** A URL to add to the product's images. */
  onUploaded: (url: string) => void;
}

/**
 * Upload a photo for a product (5.6): the server re-encodes it (WebP, at most 2048 px, no
 * location or camera data) and keeps it within the plan's media storage.
 */
export function ImageUpload({ upload, onUploaded }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="flex flex-col gap-4">
      <label className="btn w-fit">
        {busy ? 'Uploading...' : 'Upload a photo'}
        <input
          className="sr-only"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file === undefined) {
              return;
            }
            setBusy(true);
            setError('');
            void file
              .arrayBuffer()
              .then((buffer) => upload(new Uint8Array(buffer)))
              .then(onUploaded, (failure: unknown) => setError(errorMessage(failure)))
              .finally(() => setBusy(false));
          }}
        />
      </label>
      {error === '' ? null : <span className="text-13 text-error">{error}</span>}
    </div>
  );
}
