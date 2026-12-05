let registerEntryUrl: string | undefined;
let buildVersion: string | undefined;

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
export function setServiceWorkerRegisterEntryUrl(url: string | undefined, version?: string): void {
  registerEntryUrl = url ?? undefined;
  buildVersion = version;
}

/**
 * The build id documents carry for the registration code to compare against
 * the installed worker's: a page from a newer build installs that build's
 * worker when it loads, instead of waiting for the browser to look for one.
 * Unset for apps without a worker and for a worker that is being removed.
 *
 * @internal
 */
export function getServiceWorkerVersion(): string | undefined {
  return buildVersion;
}

/** `<meta name>` of the build id above. */
export const SERVICE_WORKER_VERSION_META = "pracht-service-worker";

/** @internal */
export function getServiceWorkerRegisterEntryUrl(): string | undefined {
  return registerEntryUrl;
}
