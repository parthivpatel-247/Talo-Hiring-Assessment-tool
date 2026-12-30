/**
 * The tests' outbound-request mock. @cloudflare/vitest-plugin (vitest 4) no longer gives
 * `fetchMock` (undici's MockAgent) in `cloudflare:test`, so this is the small part of that
 * API the tests use, built on globalThis.fetch (the tests call the Worker in the same
 * isolate, so the Worker's fetch() comes here):
 *
 *   fetchMock.activate() / deactivate() / disableNetConnect() / enableNetConnect()
 *   fetchMock.get(origin).intercept({ path, method?, body?, headers? })
 *     .reply(status, data?, { headers? })  or  .reply((opts) => ({ statusCode, data, responseOptions }))
 *     .replyWithError(err)
 *     then .times(n), .persist() (default: once) and .delay(ms)
 *   fetchMock.assertNoPendingInterceptors() / pendingInterceptors()
 *
 * As with undici: interceptors are used in the order they were added, an unmatched request
 * throws while net connect is disabled, and reply callbacks are synchronous.
 */
type Matcher<T> = T | RegExp | ((v: T) => boolean);
interface InterceptOptions { path: Matcher<string>; method?: Matcher<string>; body?: Matcher<string>; headers?: Record<string, Matcher<string>> | ((h: Record<string, string>) => boolean); query?: Record<string, unknown> }
interface CallbackOpts { path: string; origin: string; method: string; body?: string; headers: Record<string, string>; maxRedirections: number }
type Reply =
  | { kind: 'static'; status: number; data: unknown; headers?: Record<string, string | string[] | undefined> }
  | { kind: 'callback'; fn: (o: CallbackOpts) => { statusCode: number; data?: unknown; responseOptions?: { headers?: Record<string, string | string[] | undefined> } } }
  | { kind: 'dataCallback'; status: number; fn: (o: CallbackOpts) => unknown; headers?: Record<string, string | string[] | undefined> }
  | { kind: 'error'; error: Error };
interface Interceptor { origin: Matcher<string>; opts: InterceptOptions; reply: Reply | null; times: number; persist: boolean; used: number; delay: number }

const match = <T>(m: Matcher<T> | undefined, v: T): boolean => {
  if (m === undefined) return true;
  if (m instanceof RegExp) return m.test(String(v));
  if (typeof m === 'function') return (m as (x: T) => boolean)(v);
  return m === v;
};
const bodyOf = (data: unknown): BodyInit | null => {
  if (data == null) return null;
  if (typeof data === 'string' || data instanceof Uint8Array || data instanceof ArrayBuffer) return data as BodyInit;
  return JSON.stringify(data);
};
const headersOf = (h?: Record<string, string | string[] | undefined>, data?: unknown): Headers => {
  const out = new Headers();
  if (data != null && typeof data === 'object' && !(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) out.set('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(h || {})) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(', ') : v);
  return out;
};

class Scope {
  constructor(private i: Interceptor) {}
  times(n: number): Scope { this.i.times = n; return this; }
  persist(): Scope { this.i.persist = true; return this; }
  delay(ms: number): Scope { this.i.delay = ms; return this; }
}
class Intercept {
  constructor(private i: Interceptor) {}
  reply(statusOrFn: number | Reply extends never ? never : any, data?: unknown, options?: { headers?: Record<string, string | string[] | undefined> }): Scope {
    if (typeof statusOrFn === 'function') this.i.reply = { kind: 'callback', fn: statusOrFn };
    else if (typeof data === 'function') this.i.reply = { kind: 'dataCallback', status: statusOrFn, fn: data as (o: CallbackOpts) => unknown, headers: options?.headers };
    else this.i.reply = { kind: 'static', status: statusOrFn, data, headers: options?.headers };
    return new Scope(this.i);
  }
  replyWithError(error: Error): Scope { this.i.reply = { kind: 'error', error }; return new Scope(this.i); }
}

class FetchMock {
  private list: Interceptor[] = [];
  private active = false;
  private netConnect: boolean | Matcher<string> = true;
  private realFetch: typeof fetch | null = null;

  activate(): void {
    if (this.active) return;
    this.active = true;
    this.realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => this.handle(input, init)) as typeof fetch;
  }
  deactivate(): void {
    if (!this.active) return;
    this.active = false;
    if (this.realFetch) globalThis.fetch = this.realFetch;
    this.list = []; // like a fresh MockAgent per test file
    this.netConnect = true;
  }
  disableNetConnect(): void { this.netConnect = false; }
  enableNetConnect(host?: Matcher<string>): void { this.netConnect = host ?? true; }
  get(origin: Matcher<string>) {
    return { intercept: (opts: InterceptOptions) => {
      const i: Interceptor = { origin, opts, reply: null, times: 1, persist: false, used: 0, delay: 0 };
      this.list.push(i);
      return new Intercept(i);
    } };
  }
  pendingInterceptors(): (InterceptOptions & { origin: string })[] {
    return this.list.filter((i) => !i.persist && i.used < i.times).map((i) => ({ ...i.opts, origin: String(i.origin) }));
  }
  assertNoPendingInterceptors(): void {
    const left = this.pendingInterceptors();
    if (left.length) throw new Error(`${left.length} interceptor(s) were not used:\n${left.map((p) => `${p.method ?? 'GET'} ${p.origin}${String(p.path)}`).join('\n')}`);
  }

  private async handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.clone().text();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const path = url.pathname + url.search;
    const hit = this.list.find((i) => (i.persist || i.used < i.times) && i.reply
      && match(i.origin, url.origin)
      && (match(i.opts.path, path) || (typeof i.opts.path === 'string' && i.opts.path === url.pathname && !url.search))
      && match(i.opts.method ?? 'GET', req.method)
      && (i.opts.body === undefined || match(i.opts.body, body ?? ''))
      && (i.opts.headers === undefined || (typeof i.opts.headers === 'function' ? i.opts.headers(headers)
        : Object.entries(i.opts.headers).every(([k, m]) => match(m, headers[k.toLowerCase()] ?? ''))))
      && (i.opts.query === undefined || Object.entries(i.opts.query).every(([k, v]) => url.searchParams.get(k) === String(v))));
    if (!hit) {
      const allowed = this.netConnect === true || (this.netConnect !== false && match(this.netConnect as Matcher<string>, url.host));
      if (allowed && this.realFetch) return this.realFetch(req);
      throw new TypeError(`fetch failed: no mock for ${req.method} ${url.origin}${path} (net connect is disabled)`);
    }
    hit.used++;
    const opts: CallbackOpts = { path, origin: url.origin, method: req.method, body, headers, maxRedirections: 0 };
    const r = hit.reply!;
    if (hit.delay) await new Promise((res) => setTimeout(res, hit.delay));
    if (r.kind === 'error') throw r.error;
    if (r.kind === 'callback') {
      const out = r.fn(opts);
      return new Response(bodyOf(out.data), { status: out.statusCode, headers: headersOf(out.responseOptions?.headers, out.data) });
    }
    const data = r.kind === 'dataCallback' ? r.fn(opts) : r.data;
    return new Response(bodyOf(data), { status: r.status, headers: headersOf(r.headers, data) });
  }
}

export const fetchMock = new FetchMock();
