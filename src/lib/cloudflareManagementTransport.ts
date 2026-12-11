export class MediaProviderRequestError extends Error {
  constructor(message: string, readonly outcome: 'failed' | 'indeterminate', readonly status?: number) {
    super(message);
    this.name = 'MediaProviderRequestError';
  }
}

export interface CloudflareResponse<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ message?: string }>;
}

export interface CloudflareManagementTransportConfig {
  apiToken: string;
  serviceName: string;
  fetch?: typeof fetch;
  /** Abort a call that has not finished in this many milliseconds. Defaults to 15 seconds. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export interface CloudflareRequestMessages {
  failureMessage?: (status: number) => string;
}

/**
 * Authenticated calls to the Cloudflare management API. Every call, reading
 * the whole response body included, is bounded by `timeoutMs`; a call that runs out of time throws an
 * `indeterminate` MediaProviderRequestError, because the provider may still
 * have acted on it.
 */
export class CloudflareManagementTransport {
  private readonly request: typeof fetch;

  constructor(private readonly config: CloudflareManagementTransportConfig) {
    const request = config.fetch || fetch;
    this.request = (input, init) => request(input, init);
  }

  async json<T>(url: URL, init: RequestInit = {}, messages: CloudflareRequestMessages = {}): Promise<CloudflareResponse<T>> {
    const { response, body } = await this.authenticatedRequest(url, init);
    const payload = parseJson<CloudflareResponse<T>>(body);
    if (!response.ok || payload.success === false) throw this.responseError(response, payload, messages);
    return payload;
  }

  /** The successful response, its body already read within the timeout. */
  async raw(url: URL, init: RequestInit = {}, messages: CloudflareRequestMessages = {}): Promise<Response> {
    const { response, body } = await this.authenticatedRequest(url, init);
    if (!response.ok) throw this.responseError(response, parseJson<CloudflareResponse<unknown>>(body), messages);
    return new Response(body.byteLength ? body : null, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  private async authenticatedRequest(url: URL, init: RequestInit) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.config.apiToken}`);
    const signal = AbortSignal.timeout(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const response = await this.request(url, { ...init, headers, signal });
      return { response, body: await response.arrayBuffer() };
    } catch {
      if (signal.aborted) throw new MediaProviderRequestError(`${this.config.serviceName} did not answer in time`, 'indeterminate');
      throw new MediaProviderRequestError(`${this.config.serviceName} is unavailable`, 'indeterminate');
    }
  }

  private responseError(response: Response, payload: CloudflareResponse<unknown>, messages: CloudflareRequestMessages) {
    return new MediaProviderRequestError(
      payload.errors?.[0]?.message || messages.failureMessage?.(response.status) || `${this.config.serviceName} request failed (${response.status})`,
      response.status >= 500 ? 'indeterminate' : 'failed',
      response.status,
    );
  }
}

/** A provider body as JSON, or an empty object when it is not JSON. */
function parseJson<T extends object>(body: ArrayBuffer): T {
  try {
    return (JSON.parse(new TextDecoder().decode(body)) ?? {}) as T;
  } catch {
    return {} as T;
  }
}
