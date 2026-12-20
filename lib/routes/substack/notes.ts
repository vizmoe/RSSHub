import { config } from '@/config';
import InvalidParameterError from '@/errors/types/invalid-parameter';
import type { Route } from '@/types';
import { ViewType } from '@/types';
import cache from '@/utils/cache';
import ofetch from '@/utils/ofetch';
import {
    buildSubstackHeaders,
    buildSubstackNoteItem,
    extractSubstackArchivePosts,
    isSubstackNote,
    parseSubstackTarget,
    resolveSubstackAuthorFromPublicProfile,
    type SubstackActivityFeed,
    type SubstackArchiveResponse,
    type SubstackHeaders,
    type SubstackPublicationResponse,
    type SubstackPublicProfileResponse,
    type SubstackResolvedAuthor,
} from '@/utils/substack';

export const route: Route = {
    path: '/notes/:user',
    categories: ['blog'],
    view: ViewType.SocialMedia,
    example: '/substack/notes/norsemanmarkettiming',
    parameters: { user: 'Substack publication subdomain or user handle prefixed with `@` (e.g. `norsemanmarkettiming` or `@1234475826`)' },
    features: {
        requireConfig: [
            {
                name: 'SUBSTACK_COOKIE',
                optional: true,
                description: 'Complete Cookie header from a logged-in Substack session. Use only on a trusted self-hosted instance; protected Notes are returned only when that account already has access.',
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
            target: '/notes/:user',
        },
    ],
    name: 'Notes',
    maintainers: ['vizmoe'],
    handler,
    description:
        'Returns the Notes activity published by a Substack author. Accepts either a publication subdomain or an `@handle` profile (including Notes-only accounts). Set SUBSTACK\\_COOKIE on a trusted RSSHub instance to use an authenticated Substack session; protected activity is returned only when that account already has access.',
};

async function resolveNotesAuthor(user: string, readerHeaders: SubstackHeaders, cookie?: string): Promise<SubstackResolvedAuthor> {
    const target = parseSubstackTarget(user);
    if (!target) {
        throw new InvalidParameterError('Invalid user');
    }

    if (target.type === 'handle') {
        const publicProfile = await cache.tryGet(`substack:public-profile:v1:${target.handle}`, () =>
            ofetch<SubstackPublicProfileResponse>(`https://substack.com/api/v1/user/${encodeURIComponent(target.handle)}/public_profile`, {
                headers: readerHeaders,
            })
        );
        const author = resolveSubstackAuthorFromPublicProfile(publicProfile, target.handle);
        if (!author) {
            throw new Error(`Unable to resolve the Substack profile for @${target.handle}`);
        }
        return author;
    }

    const baseUrl = `https://${target.subdomain}.substack.com`;
    const publicationHeaders = buildSubstackHeaders(baseUrl, config.ua, cookie);

    const archive = await cache.tryGet(`substack:archive-profile:v3:${target.subdomain}`, () =>
        ofetch<SubstackArchiveResponse>(`${baseUrl}/api/v1/archive`, {
            headers: publicationHeaders,
            query: {
                sort: 'new',
                limit: 1,
            },
        })
    );
    const publicationId = extractSubstackArchivePosts(archive)[0]?.publication_id;
    if (!publicationId) {
        throw new Error(`Unable to resolve the Substack publication for ${target.subdomain}`);
    }

    const publicationResponse = await cache.tryGet(`substack:publication:v2:${publicationId}`, () =>
        ofetch<SubstackPublicationResponse>(`https://substack.com/api/v1/publication/public/${publicationId}`, {
            headers: readerHeaders,
        })
    );
    const publication = publicationResponse.pub;
    const profileId = publication?.author_id || publication?.primary_user_id;
    if (!profileId || !publication?.author_handle) {
        throw new Error(`Unable to resolve the primary Substack author for ${target.subdomain}`);
    }

    const handle = publication.author_handle;
    const name = publication.author_name || target.subdomain;

    return {
        profileId,
        handle,
        name,
        description: publication.hero_text || `${name}'s Substack Notes`,
        image: publication.author_photo_url || publication.logo_url || '',
        profile: {
            id: profileId,
            name: publication.author_name,
            handle,
            photo_url: publication.author_photo_url,
            bio: publication.hero_text,
            primaryPublication: {
                logo_url: publication.logo_url,
            },
        },
    };
}

async function handler(ctx) {
    const cookie = config.substack.cookie;
    const readerHeaders = buildSubstackHeaders('https://substack.com/', config.ua, cookie);
    const author = await resolveNotesAuthor(ctx.req.param('user'), readerHeaders, cookie);

    const activity = await cache.tryGet(`substack:notes:v2:${author.profileId}`, () =>
        ofetch<SubstackActivityFeed>(`https://substack.com/api/v1/reader/feed/profile/${author.profileId}`, {
            query: {
                types: 'note',
            },
            headers: readerHeaders,
        })
    );
    const item = (activity.items ?? []).filter((activityItem) => isSubstackNote(activityItem)).map((activityItem) => buildSubstackNoteItem(activityItem.comment, author.profile));

    return {
        title: `${author.name} on Substack Notes`,
        description: author.description,
        link: `https://substack.com/@${author.handle}/notes`,
        image: author.image,
        item,
    };
}
