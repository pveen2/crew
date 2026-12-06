/** An effect owns its display URL even if the cached blob is evicted. */
export function displayBlob(blob: Promise<Blob>, ready: (url: string) => void, failed?: () => void): () => void {
  let active = true;
  let url: string | undefined;
  void blob.then((value) => {
    if (!active) return;
    url = URL.createObjectURL(value);
    ready(url);
  }, () => {
    if (active) failed?.();
  });
  return () => {
    active = false;
    if (url) URL.revokeObjectURL(url);
  };
}

export function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(blob);
  });
}
