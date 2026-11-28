let registerEntryUrl: string | undefined;

/**
 * URL of the standalone script that registers the app's service worker.
 *
 * The client runtime and the islands bootstrap register the worker themselves;
 * this script is for the documents that load neither, so a site whose landing
 * page ships no JavaScript of its own still gets its worker. The generated
 * server module sets it from the client build manifest. It stays unset in
 * development and in apps without a service worker, which leaves every
 * document as it was.
 *
 * @internal
 */
export function setServiceWorkerRegisterEntryUrl(url: string | undefined): void {
  registerEntryUrl = url ?? undefined;
}

/** @internal */
export function getServiceWorkerRegisterEntryUrl(): string | undefined {
  return registerEntryUrl;
}
