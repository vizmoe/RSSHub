import pMap from 'p-map';

import { config } from '@/config';
import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { Route } from '@/types';
import { ViewType } from '@/types';
import cache from '@/utils/cache';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';
import parser from '@/utils/rss-parser';
import { buildSubstackHeaders, buildSubstackPostItem, getSubstackPostSlug, parseSubstackTarget, resolveSubstackPrimarySubdomain, type SubstackPost, type SubstackPublicProfileResponse } from '@/utils/substack';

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
            source: ['substack.com/:user', 'substack.com/:user/posts'],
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
    const publicProfile = await cache.tryGet(`substack:public-profile:v1:${target.handle}`, () =>
        ofetch<SubstackPublicProfileResponse>(`https://substack.com/api/v1/user/${encodeURIComponent(target.handle)}/public_profile`, {
            headers: readerHeaders,
        })
    );
    const subdomain = resolveSubstackPrimarySubdomain(publicProfile);
    if (!subdomain) {
        throw new Error(`Unable to resolve a Substack publication for @${target.handle}`);
    }

    return subdomain;
}

async function handler(ctx) {
    const cookie = config.substack.cookie;
    const subdomain = await resolvePublicationSubdomain(ctx.req.param('user'), cookie);

    const baseUrl = `https://${subdomain}.substack.com`;
    const headers = buildSubstackHeaders(baseUrl, config.ua, cookie);
    const response = await ofetch<string>(`${baseUrl}/feed`, { headers });
    const feed = await parser.parseString(response);

    const item = await pMap(
        feed.items,
        async (item) => {
            const slug = getSubstackPostSlug(item.link);
            if (!slug) {
                return buildSubstackPostItem(item, undefined, subdomain);
            }

            try {
                const post = await cache.tryGet(`substack:post:v2:${subdomain}:${slug}`, () => ofetch<SubstackPost>(`${baseUrl}/api/v1/posts/${encodeURIComponent(slug)}`, { headers }));
                return buildSubstackPostItem(item, post, subdomain);
            } catch (error) {
                logger.warn(`[substack/subscribe] Failed to fetch post ${slug}: ${error instanceof Error ? error.message : String(error)}`);
                return buildSubstackPostItem(item, undefined, subdomain);
            }
        },
        { concurrency: 5 }
    );

    return {
        title: feed.title ?? 'Substack',
        description: feed.description ?? `${subdomain}'s Substack`,
        link: feed.link ?? baseUrl,
        image: feed.image?.url ?? '',
        item,
    };
}
