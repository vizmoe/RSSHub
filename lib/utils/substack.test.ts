import { describe, expect, it } from 'vitest';

import {
    buildSubstackHeaders,
    buildSubstackNoteItem,
    buildSubstackPostItem,
    extractSubstackArchivePosts,
    getSubstackPostSlug,
    mergeSubstackItems,
    parseSubstackTarget,
    renderSubstackNote,
    resolveSubstackAuthorFromPublicProfile,
    resolveSubstackPrimarySubdomain,
} from './substack';

describe('Substack utilities', () => {
    it('extracts a post slug from a canonical URL', () => {
        expect(getSubstackPostSlug('https://example.substack.com/p/a-paid-post')).toBe('a-paid-post');
        expect(getSubstackPostSlug('https://example.substack.com/archive')).toBeUndefined();
    });

    it('uses the post API body and metadata instead of the feed preview', () => {
        const item = buildSubstackPostItem(
            {
                title: 'Feed title',
                link: 'https://example.substack.com/p/full-post',
                'content:encoded': '<p>Feed preview</p>',
                creator: 'Feed author',
            },
            {
                id: 42,
                title: 'Full post',
                slug: 'full-post',
                canonical_url: 'https://example.substack.com/p/full-post',
                body_html: '<p>Subscriber-visible body</p>',
                post_date: '2026-07-17T12:00:00.000Z',
                publishedBylines: [{ name: 'Author' }],
                postTags: [{ name: 'Markets' }],
                cover_image: 'https://example.com/cover.jpg',
            },
            'example'
        );

        expect(item).toMatchObject({
            title: 'Full post',
            description: '<p>Subscriber-visible body</p>',
            link: 'https://example.substack.com/p/full-post',
            guid: 'https://example.substack.com/p/full-post',
            author: 'Author',
            category: ['Markets'],
            image: 'https://example.com/cover.jpg',
        });
        expect(item.pubDate).toEqual(Temporal.Instant.from('2026-07-17T12:00:00.000Z'));
    });

    it('keeps the feed body when post detail is unavailable', () => {
        const item = buildSubstackPostItem(
            {
                title: 'Feed title',
                link: 'https://example.substack.com/p/fallback',
                'content:encoded': '<p>Feed body</p>',
                guid: 'post-42',
            },
            undefined,
            'example'
        );

        expect(item).toMatchObject({
            title: 'Feed title',
            description: '<p>Feed body</p>',
            link: 'https://example.substack.com/p/fallback',
            guid: 'https://example.substack.com/p/fallback',
        });
    });

    it('renders rich Notes content and attachments safely', () => {
        const note = {
            id: 123,
            body: 'A complete note',
            date: '2026-07-16T19:41:28.774Z',
            name: 'Writer',
            handle: 'writer',
            body_json: {
                type: 'doc',
                content: [
                    {
                        type: 'paragraph',
                        content: [
                            { type: 'text', text: 'Bold & ', marks: [{ type: 'bold' }] },
                            { type: 'text', text: 'linked', marks: [{ type: 'link', attrs: { href: 'https://example.com/read' } }] },
                        ],
                    },
                ],
            },
            attachments: [
                { type: 'image' as const, imageUrl: 'https://example.com/chart.png', imageWidth: 1200, imageHeight: 800 },
                {
                    type: 'link' as const,
                    linkMetadata: {
                        url: 'https://example.com/source',
                        title: 'Source',
                        description: 'Details & context',
                    },
                },
            ],
        };

        const description = renderSubstackNote(note);
        expect(description).toContain('<strong>Bold &amp; </strong>');
        expect(description).toContain('<a href="https://example.com/read">linked</a>');
        expect(description).toContain('<img src="https://example.com/chart.png" width="1200" height="800">');
        expect(description).toContain('<figcaption>Details &amp; context</figcaption>');

        const item = buildSubstackNoteItem(note, { name: 'Writer', handle: 'writer' });
        expect(item).toMatchObject({
            title: 'A complete note',
            link: 'https://substack.com/@writer/note/c-123',
            guid: 'https://substack.com/@writer/note/c-123',
            author: [
                {
                    name: 'Writer',
                    url: 'https://substack.com/@writer',
                },
            ],
        });
        expect(item.pubDate).toEqual(Temporal.Instant.from('2026-07-16T19:41:28.774Z'));
    });

    it('escapes a plain-text Note fallback', () => {
        expect(renderSubstackNote({ body: '<script>alert(1)</script>\nsecond line' })).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;<br>second line</p>');
    });

    it('handles attachment-only Notes and rejects unsafe attachment URLs', () => {
        const note = {
            id: 456,
            attachments: [
                { type: 'image' as const, imageUrl: 'https://example.com/chart.heic' },
                { type: 'link' as const, linkMetadata: { url: 'javascript:alert(1)', title: 'Unsafe' } },
            ],
        };

        const item = buildSubstackNoteItem(note, { name: 'Writer', handle: 'writer' });
        expect(item.title).toBe('Note by Writer');
        expect(item.description).toBe('<p><img src="https://example.com/chart.heic"></p>');
    });

    it('parses publication subdomains and @handle targets while rejecting invalid input', () => {
        expect(parseSubstackTarget('mangoread')).toEqual({ type: 'subdomain', subdomain: 'mangoread' });
        expect(parseSubstackTarget('BenJaminUsagi267')).toEqual({ type: 'subdomain', subdomain: 'benjaminusagi267' });
        expect(parseSubstackTarget('@1234475826')).toEqual({ type: 'handle', handle: '1234475826' });
        expect(parseSubstackTarget('@CaseYNewton')).toEqual({ type: 'handle', handle: 'caseynewton' });
        expect(parseSubstackTarget('@writer_name-1')).toEqual({ type: 'handle', handle: 'writer_name-1' });
        expect(parseSubstackTarget('@a')).toEqual({ type: 'handle', handle: 'a' });

        expect(parseSubstackTarget('@')).toBeUndefined();
        expect(parseSubstackTarget('@../evil')).toBeUndefined();
        expect(parseSubstackTarget('@foo/bar')).toBeUndefined();
        expect(parseSubstackTarget('@foo..bar')).toBeUndefined();
        expect(parseSubstackTarget('@.foo')).toBeUndefined();
        expect(parseSubstackTarget('bad host')).toBeUndefined();
    });

    it('attaches Substack auth cookie headers only when configured', () => {
        expect(buildSubstackHeaders('https://substack.com/', 'RSSHub/1.0', 'substack.sid=secret')).toEqual({
            Referer: 'https://substack.com/',
            'User-Agent': 'RSSHub/1.0',
            Cookie: 'substack.sid=secret',
        });

        expect(buildSubstackHeaders('https://example.substack.com', 'RSSHub/1.0')).toEqual({
            Referer: 'https://example.substack.com',
            'User-Agent': 'RSSHub/1.0',
        });
    });

    it('extracts archive posts from both cursor-paginated objects and legacy arrays', () => {
        expect(extractSubstackArchivePosts({ posts: [{ publication_id: 7_865_551 }], nextCursor: 'abc' })).toEqual([{ publication_id: 7_865_551 }]);
        expect(extractSubstackArchivePosts([{ publication_id: 5_455_933 }])).toEqual([{ publication_id: 5_455_933 }]);
        expect(extractSubstackArchivePosts({ posts: [] })).toEqual([]);
        expect(extractSubstackArchivePosts(undefined)).toEqual([]);
    });

    it('resolves a primary publication subdomain from public_profile safely', () => {
        expect(
            resolveSubstackPrimarySubdomain({
                id: 427_379_360,
                handle: '1234475826',
                primaryPublication: { subdomain: 'benjaminusagi267' },
            })
        ).toBe('benjaminusagi267');

        expect(
            resolveSubstackPrimarySubdomain({
                id: 1,
                handle: 'writer',
                publicationUsers: [
                    { is_primary: false, public: true, role: 'contributor', publication: { subdomain: 'other' } },
                    { is_primary: true, public: true, role: 'admin', publication: { subdomain: 'primarypub' } },
                ],
            })
        ).toBe('primarypub');

        expect(
            resolveSubstackPrimarySubdomain({
                id: 2,
                handle: 'adminonly',
                publicationUsers: [{ is_primary: false, public: true, role: 'admin', publication: { subdomain: 'adminpub' } }],
            })
        ).toBe('adminpub');

        expect(
            resolveSubstackPrimarySubdomain({
                id: 3,
                handle: 'unsafe',
                primaryPublication: { subdomain: 'evil.com/path' },
                publicationUsers: [{ is_primary: true, public: false, role: 'admin', publication: { subdomain: 'hiddenpub' } }],
            })
        ).toBeUndefined();
    });

    it('resolves Notes author metadata directly from public_profile including Notes-only accounts', () => {
        const author = resolveSubstackAuthorFromPublicProfile(
            {
                id: 427_379_360,
                name: '本杰明乌萨奇',
                handle: '1234475826',
                photo_url: 'https://example.com/avatar.jpg',
                bio: '',
                primaryPublication: {
                    subdomain: 'benjaminusagi267',
                    logo_url: 'https://example.com/logo.png',
                },
                publicationUsers: [
                    {
                        is_primary: true,
                        public: true,
                        role: 'admin',
                        publication: {
                            subdomain: 'benjaminusagi267',
                            hero_text: 'My personal Substack',
                            logo_url: 'https://example.com/logo.png',
                        },
                    },
                ],
            },
            '1234475826'
        );

        expect(author).toEqual({
            profileId: 427_379_360,
            handle: '1234475826',
            name: '本杰明乌萨奇',
            description: 'My personal Substack',
            image: 'https://example.com/avatar.jpg',
            profile: {
                id: 427_379_360,
                name: '本杰明乌萨奇',
                handle: '1234475826',
                photo_url: 'https://example.com/avatar.jpg',
                primaryPublication: {
                    logo_url: 'https://example.com/logo.png',
                },
            },
        });

        const notesOnly = resolveSubstackAuthorFromPublicProfile(
            {
                id: 99,
                name: 'Notes Author',
                handle: 'notesauthor',
                bio: 'Only posts notes',
            },
            'notesauthor'
        );
        expect(notesOnly?.profileId).toBe(99);
        expect(notesOnly?.description).toBe('Only posts notes');

        expect(resolveSubstackAuthorFromPublicProfile({ id: 100, profile_disabled: true }, 'disabled')).toBeUndefined();
        expect(resolveSubstackAuthorFromPublicProfile({}, 'missing')).toBeUndefined();
    });

    it('merges posts and notes newest-first, deduplicates by guid/link, and keeps undated items last', () => {
        const posts = [
            { title: 'Older Post', link: 'https://example.substack.com/p/older', guid: 'https://example.substack.com/p/older', pubDate: Temporal.Instant.from('2026-12-10T10:00:00.000Z') },
            { title: 'Shared Full Post', link: 'https://example.substack.com/p/shared', guid: 'shared-guid', description: '<p>Full text</p>', pubDate: Temporal.Instant.from('2026-12-15T10:00:00.000Z') },
            { title: 'Undated Post', link: 'https://example.substack.com/p/undated', guid: 'https://example.substack.com/p/undated' },
        ];
        const notes = [
            { title: 'Newest Note', link: 'https://substack.com/@writer/note/c-2', guid: 'https://substack.com/@writer/note/c-2', pubDate: Temporal.Instant.from('2026-12-18T10:00:00.000Z') },
            { title: 'Duplicate Guid Note', link: 'https://substack.com/@writer/note/c-dup', guid: 'shared-guid', description: '<p>Duplicate</p>', pubDate: Temporal.Instant.from('2026-12-19T10:00:00.000Z') },
            { title: 'Middle Note', link: 'https://substack.com/@writer/note/c-1', guid: 'https://substack.com/@writer/note/c-1', pubDate: '2026-12-12T10:00:00.000Z' },
        ];

        const merged = mergeSubstackItems(posts, notes);
        expect(merged.map((item) => item.title)).toEqual(['Newest Note', 'Shared Full Post', 'Middle Note', 'Older Post', 'Undated Post']);
        expect(merged.find((item) => item.guid === 'shared-guid')?.description).toBe('<p>Full text</p>');
    });
});
