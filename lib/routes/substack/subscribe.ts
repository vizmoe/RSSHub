import { config } from '@/config';
import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { Route } from '@/types';
import { ViewType } from '@/types';
import { buildSubstackHeaders, parseSubstackTarget, resolveSubstackPrimarySubdomain } from '@/utils/substack';

import { fetchSubstackPublicationFeed, fetchSubstackPublicProfile } from './utils';

export const route: Route = {
    path: '/subscribe/:user',
    categories: ['blog'],
    view: ViewType.SocialMedia,
    example: '/substack/subscribe/mangoread',
    parameters: { user: 'Substack publication subdomain or user handle prefixed with `@` (e.g. `mangoread` or `@1234475826`)' },
    features: {
        requireConfig: [
            {
                name: 'SUBSTACK_COOKIE',
                optional: true,
                description: 'Complete Cookie header from a logged-in Substack session. Use only on a trusted self-hosted instance; protected posts are returned only when that account already has access.',
            },
        ],
        requirePuppeteer: false,
        antiCrawler: true,
        supportRadar: true,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    radar: [
        {
            source: ['substack.com/:user/posts'],
            target: '/subscribe/:user',
        },
    ],
    name: 'Subscription',
    maintainers: ['pseudoyu'],
    handler,
    description: `Fetches each post from Substack's post API so the feed contains the body available to the requester. Accepts either a publication subdomain or an \`@handle\` profile (resolved to its primary publication). Set SUBSTACK\\_COOKIE on a trusted RSSHub instance to use an authenticated Substack session; paid posts are returned only when that account already has access.`,
};

async function resolvePublicationSubdomain(user: string, cookie?: string) {
    const target = parseSubstackTarget(user);
    if (!target) {
        throw new InvalidParameterError('Invalid user');
    }

    if (target.type === 'subdomain') {
        return target.subdomain;
    }

    const readerHeaders = buildSubstackHeaders('https://substack.com/', config.ua, cookie);
    const publicProfile = await fetchSubstackPublicProfile(target.handle, readerHeaders);
    const subdomain = resolveSubstackPrimarySubdomain(publicProfile);
    if (!subdomain) {
        throw new Error(`Unable to resolve a Substack publication for @${target.handle}`);
    }

    return subdomain;
}

async function handler(ctx) {
    const cookie = config.substack.cookie;
    const subdomain = await resolvePublicationSubdomain(ctx.req.param('user'), cookie);
    return fetchSubstackPublicationFeed(subdomain, cookie);
}
