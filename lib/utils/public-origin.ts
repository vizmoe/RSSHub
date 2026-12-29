import type { Context } from 'hono';

export function getPublicOrigin(ctx: Context): URL {
    let instanceUrl = new URL(new URL(ctx.req.url).origin);
    const forwardedProtocol = ctx.req.header?.('x-forwarded-proto')?.split(',').at(-1)?.trim().toLowerCase();
    if (forwardedProtocol === 'http' || forwardedProtocol === 'https') {
        instanceUrl.protocol = `${forwardedProtocol}:`;
    }
    const forwardedHost = ctx.req.header?.('x-forwarded-host')?.split(',').at(-1)?.trim();
    if (forwardedHost && !/[/?#@\s]/.test(forwardedHost)) {
        try {
            const forwardedUrl = new URL(`${instanceUrl.protocol}//${forwardedHost}`);
            if (!forwardedUrl.username && !forwardedUrl.password && forwardedUrl.pathname === '/' && !forwardedUrl.search && !forwardedUrl.hash) {
                instanceUrl = new URL(forwardedUrl.origin);
            }
        } catch {
            // Fall back to the request origin for malformed proxy headers.
        }
    }
    return instanceUrl;
}
