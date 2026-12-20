import pMap from 'p-map';

import { config } from '@/config';
import type { DataItem } from '@/types';
import cache from '@/utils/cache';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';
import parser from '@/utils/rss-parser';
import {
    buildSubstackHeaders,
    buildSubstackNoteItem,
    buildSubstackPostItem,
    extractSubstackArchivePosts,
    getSubstackPostSlug,
    isSubstackNote,
    type SubstackActivityFeed,
    type SubstackArchiveResponse,
    type SubstackHeaders,
    type SubstackPost,
    type SubstackPublicationResponse,
    type SubstackPublicProfileResponse,
    type SubstackResolvedAuthor,
} from '@/utils/substack';

export type SubstackPublicationFeed = {
    title: string;
    description: string;
    link: string;
    image: string;
    item: DataItem[];
};

export function fetchSubstackPublicProfile(handle: string, readerHeaders: SubstackHeaders) {
    return cache.tryGet(
        `substack:public-profile:v1:${handle}`,
        () =>
            ofetch<SubstackPublicProfileResponse>(`https://substack.com/api/v1/user/${encodeURIComponent(handle)}/public_profile`, {
                headers: readerHeaders,
            }),
        config.cache.contentExpire,
        false
    );
}

export async function fetchSubstackPublicationFeed(subdomain: string, cookie?: string): Promise<SubstackPublicationFeed> {
    const baseUrl = `https://${subdomain}.substack.com`;
    const headers = buildSubstackHeaders(baseUrl, config.ua, cookie);
    const response = await ofetch<string>(`${baseUrl}/feed`, { headers });
    const feed = await parser.parseString(response);

    const item = await pMap(
        feed.items,
        async (feedItem) => {
            const slug = getSubstackPostSlug(feedItem.link);
            if (!slug) {
                return buildSubstackPostItem(feedItem, undefined, subdomain);
            }

            try {
                const post = await cache.tryGet(`substack:post:v2:${subdomain}:${slug}`, () => ofetch<SubstackPost>(`${baseUrl}/api/v1/posts/${encodeURIComponent(slug)}`, { headers }));
                return buildSubstackPostItem(feedItem, post, subdomain);
            } catch (error) {
                logger.warn(`[substack] Failed to fetch post ${slug}: ${error instanceof Error ? error.message : String(error)}`);
                return buildSubstackPostItem(feedItem, undefined, subdomain);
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

export async function fetchSubstackAuthorBySubdomain(subdomain: string, readerHeaders: SubstackHeaders, cookie?: string): Promise<SubstackResolvedAuthor> {
    const baseUrl = `https://${subdomain}.substack.com`;
    const publicationHeaders = buildSubstackHeaders(baseUrl, config.ua, cookie);

    const archive = await cache.tryGet(
        `substack:archive-profile:v3:${subdomain}`,
        () =>
            ofetch<SubstackArchiveResponse>(`${baseUrl}/api/v1/archive`, {
                headers: publicationHeaders,
                query: {
                    sort: 'new',
                    limit: 1,
                },
            }),
        config.cache.contentExpire,
        false
    );
    const publicationId = extractSubstackArchivePosts(archive)[0]?.publication_id;
    if (!publicationId) {
        throw new Error(`Unable to resolve the Substack publication for ${subdomain}`);
    }

    const publicationResponse = await cache.tryGet(
        `substack:publication:v2:${publicationId}`,
        () =>
            ofetch<SubstackPublicationResponse>(`https://substack.com/api/v1/publication/public/${publicationId}`, {
                headers: readerHeaders,
            }),
        config.cache.contentExpire,
        false
    );
    const publication = publicationResponse.pub;
    const profileId = publication?.author_id || publication?.primary_user_id;
    if (!profileId || !publication?.author_handle) {
        throw new Error(`Unable to resolve the primary Substack author for ${subdomain}`);
    }

    const handle = publication.author_handle;
    const name = publication.author_name || subdomain;

    return {
        profileId,
        handle,
        name,
        description: publication.hero_text || `${name}'s Substack`,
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

export async function fetchSubstackNotes(author: SubstackResolvedAuthor, readerHeaders: SubstackHeaders): Promise<DataItem[]> {
    const activity = await ofetch<SubstackActivityFeed>(`https://substack.com/api/v1/reader/feed/profile/${author.profileId}`, {
        query: {
            types: 'note',
        },
        headers: readerHeaders,
    });

    return (activity.items ?? []).filter((activityItem) => isSubstackNote(activityItem)).map((activityItem) => buildSubstackNoteItem(activityItem.comment, author.profile));
}
