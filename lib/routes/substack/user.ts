import { config } from '@/config';
import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { DataItem, Route } from '@/types';
import { ViewType } from '@/types';
import logger from '@/utils/logger';
import { buildSubstackHeaders, mergeSubstackItems, parseSubstackTarget, resolveSubstackAuthorFromPublicProfile, resolveSubstackPrimarySubdomain, type SubstackHeaders, type SubstackResolvedAuthor } from '@/utils/substack';

import { fetchSubstackAuthorBySubdomain, fetchSubstackNotes, fetchSubstackPublicationFeed, fetchSubstackPublicProfile, type SubstackPublicationFeed } from './utils';

export const route: Route = {
    path: '/user/:user',
    categories: ['blog'],
    view: ViewType.SocialMedia,
    example: '/substack/user/norsemanmarkettiming',
    parameters: { user: 'Substack publication subdomain or user handle prefixed with `@` (e.g. `norsemanmarkettiming` or `@1234475826`)' },
    features: {
        requireConfig: [
            {
                name: 'SUBSTACK_COOKIE',
                optional: true,
                description: 'Complete Cookie header from a logged-in Substack session. Use only on a trusted self-hosted instance; protected posts and Notes are returned only when that account already has access.',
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
            source: ['substack.com/:user', 'substack.com/:user/notes', 'substack.com/:user/note/:noteId'],
            target: '/user/:user',
        },
    ],
    name: 'User',
    maintainers: ['vizmoe'],
    handler,
    description:
        'Combines a Substack author’s publication posts (with full post bodies) and Notes into a single feed sorted newest-first. Accepts either a publication subdomain or an `@handle` profile (including Notes-only accounts). Set SUBSTACK\\_COOKIE on a trusted RSSHub instance to use an authenticated Substack session; protected posts and Notes are returned only when that account already has access.',
};

async function fetchNotesBySubdomain(subdomain: string, readerHeaders: SubstackHeaders, cookie?: string) {
    const author = await fetchSubstackAuthorBySubdomain(subdomain, readerHeaders, cookie);
    const items = await fetchSubstackNotes(author, readerHeaders);
    return { author, items };
}

function logPartialFailure(scope: string, user: string, result: PromiseRejectedResult) {
    logger.warn(`[substack/user] Failed to fetch ${scope} for ${user}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
}

async function handler(ctx) {
    const rawUser = ctx.req.param('user');
    const target = parseSubstackTarget(rawUser);
    if (!target) {
        throw new InvalidParameterError('Invalid user');
    }

    const cookie = config.substack.cookie;
    const readerHeaders = buildSubstackHeaders('https://substack.com/', config.ua, cookie);

    let publicationFeed: SubstackPublicationFeed | undefined;
    let author: SubstackResolvedAuthor | undefined;
    let notes: DataItem[] = [];
    const failures: PromiseRejectedResult[] = [];

    if (target.type === 'handle') {
        const publicProfile = await fetchSubstackPublicProfile(target.handle, readerHeaders);
        author = resolveSubstackAuthorFromPublicProfile(publicProfile, target.handle);
        const subdomain = resolveSubstackPrimarySubdomain(publicProfile);

        if (!author && !subdomain) {
            throw new Error(`Unable to resolve the Substack profile for @${target.handle}`);
        }

        const [postsResult, notesResult] = await Promise.allSettled([
            subdomain ? fetchSubstackPublicationFeed(subdomain, cookie) : Promise.resolve(undefined),
            author ? fetchSubstackNotes(author, readerHeaders) : Promise.resolve([]),
        ]);

        if (subdomain && postsResult.status === 'rejected') {
            failures.push(postsResult);
            logPartialFailure('posts', rawUser, postsResult);
        } else if (postsResult.status === 'fulfilled') {
            publicationFeed = postsResult.value;
        }

        if (author && notesResult.status === 'rejected') {
            failures.push(notesResult);
            logPartialFailure('notes', rawUser, notesResult);
        } else if (notesResult.status === 'fulfilled') {
            notes = notesResult.value;
        }

        const item = mergeSubstackItems(publicationFeed?.item ?? [], notes);
        if (item.length === 0 && failures.length > 0) {
            throw failures[0].reason;
        }

        return {
            title: publicationFeed?.title || (author ? `${author.name} on Substack` : 'Substack'),
            description: publicationFeed?.description || author?.description || `@${target.handle} on Substack`,
            link: author ? `https://substack.com/@${author.handle}` : publicationFeed?.link || `https://substack.com/@${target.handle}`,
            image: author?.image || publicationFeed?.image || '',
            item,
        };
    }

    const [postsResult, notesResult] = await Promise.allSettled([fetchSubstackPublicationFeed(target.subdomain, cookie), fetchNotesBySubdomain(target.subdomain, readerHeaders, cookie)]);

    if (postsResult.status === 'fulfilled') {
        publicationFeed = postsResult.value;
    } else {
        failures.push(postsResult);
        logPartialFailure('posts', rawUser, postsResult);
    }

    if (notesResult.status === 'fulfilled') {
        author = notesResult.value.author;
        notes = notesResult.value.items;
    } else {
        failures.push(notesResult);
        logPartialFailure('notes', rawUser, notesResult);
    }

    const item = mergeSubstackItems(publicationFeed?.item ?? [], notes);
    if (item.length === 0 && failures.length > 0) {
        throw failures[0].reason;
    }

    return {
        title: publicationFeed?.title || (author ? `${author.name} on Substack` : 'Substack'),
        description: publicationFeed?.description || author?.description || `${target.subdomain}'s Substack`,
        link: publicationFeed?.link || (author ? `https://substack.com/@${author.handle}` : `https://${target.subdomain}.substack.com`),
        image: publicationFeed?.image || author?.image || '',
        item,
    };
}
